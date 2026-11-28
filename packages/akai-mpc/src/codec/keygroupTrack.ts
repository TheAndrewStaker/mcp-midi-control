/**
 * A keygroup track (a pitched, multisampled instrument) for MPC OS 3.
 *
 * Owns: turning a description of keygroups (note range, layers, samples) into
 * the track node a `.xty` file or a project holds. Wrapping it as a file is
 * `trackFile.ts`.
 *
 * How it is built. The node starts as a new keygroup track exactly as MPC OS
 * 3.10.1 itself saves one (`data/keygroupTrackTemplate3101.ts`: Akai's factory
 * default keygroup, loaded and saved on the unit, emptied). Two sets of fields
 * are then written over it, and nothing else:
 *
 *   1. What the caller describes:
 *        track / program   name, numKeygroups, pitch-bend range, mono,
 *                          polyphony, the amp release, the sample pool
 *        keygroup          lowNote, highNote, zone play, polyphony, mono, amp
 *                          release, a drawn seed
 *        layer             sample name and file, velocity range, root note,
 *                          level, the slice end, no loop crossfade, a drawn seed
 *
 *   2. `SAMPLE_PLAYER`, below. Akai's default keygroup is a synth-style patch
 *      (four-voice unison, two filters, an LFO on pitch, harmoniser shifts).
 *      Played through it a sample would not sound as recorded, so those are
 *      switched off, by name, to the values Akai's own sampled keygroups use.
 *
 * Device facts these rest on:
 *   - A layer's `rootNote` is the MIDI note + 1.
 *   - What a layer and the sample pool hold is in `trackLayer.ts`.
 *   - Loaded on an MPC One G2 (3.10.1) and saved back with Save > Track, a
 *     track from here comes back with every sound field as written. The unit
 *     changed only the loop crossfade on sampled layers (0 to -1, now written
 *     that way), the sample file names' case, its detected tempo and the pool
 *     order.
 *   - The amp release is written to every keygroup AND to the program's synth
 *     section: the program's is the envelope the unit actually plays.
 *   - Only the keygroups in use are stored, each with all 8 layers.
 *   - A layer plays its sample, not its oscillator, while `oscillatorMode` is
 *     false, which is how the unit saves it.
 *   - The sample pool lists each sample once, in first-use order, with the
 *     unit's "nothing detected" metadata.
 *   - The unit draws `randomPlaySeed` and `sliceIncrementRngSeed`; they are
 *     drawn here from the program name, so the same input gives the same file.
 *
 * Not exposed yet, and left as the unit's default: the mixer, the pad map
 * (identity), pad colours, Akai's 13 default Q-Links, mod links (amount 0).
 */
import { KEYGROUP_TRACK_TEMPLATE_3101 } from './data/keygroupTrackTemplate3101.js';
import { clonePyJson, nodeAt, parsePyJson, putTyped, type PyJson, type PyObject } from './pyJson.js';
import { PyRandom } from './pyRandom.js';
import { asTrackFile } from './trackFile.js';
import { putLayerSample, SamplePool, SEED_LIMIT, sixDecimals, TRACK_LAYERS, whole, type LayerSample, type TrackSample } from './trackLayer.js';

export type { TrackSample } from './trackLayer.js';

export const KEYGROUP_MAX = 128;
export const KEYGROUP_LAYERS = TRACK_LAYERS;
/** What the unit stores on a keygroup layer that holds a sample (see `trackLayer.ts`). */
const KEYGROUP_LOOP_CROSSFADE = -1;

/** How a keygroup picks among its layers. */
export const ZONE_PLAY = { cycle: 0, velocity: 1, random: 2 } as const;
export type ZonePlay = keyof typeof ZONE_PLAY;

export interface KeygroupLayer extends LayerSample {
  /** The MIDI note the sample was recorded at (0..127). */
  root: number;
}

export interface Keygroup {
  /** Lowest and highest MIDI note this keygroup answers (0..127). */
  low: number;
  high: number;
  /** Default `velocity`. */
  zonePlay?: ZonePlay;
  /** 1..8 layers. */
  layers: readonly KeygroupLayer[];
}

export interface KeygroupProgram {
  name: string;
  keygroups: readonly Keygroup[];
  /** One note at a time. Default false. */
  mono?: boolean;
  /** Voices for the program. Default 12, what Akai's stock keygroups use (93 of 160; basses and leads use 1 to 4). */
  polyphony?: number;
  /** Amp release as the unit's 0..1 knob value (`envKnob(seconds)` converts). Default 0.05. */
  release?: number;
  /** Program volume, 0..1 (0.707946 is the unit's 0 dB). Default: the unit's own new-track value. */
  volume?: number;
  /** How much velocity changes loudness, 0..1. Default: the unit's own value, 1, as stock keygroups have it. */
  velocitySensitivity?: number;
  /** Pitch-bend range in semitones, both directions. Default 2. */
  pitchBend?: number;
  /** Seeds the drawn seeds. Default: the name. */
  seed?: string;
}

const ENV_MIN_S = 0.001;
const ENV_MAX_S = 30;

/**
 * An envelope time in seconds as the unit's 0..1 knob value. Log scale, 1 ms
 * to 30 s, measured on an MPC One G2: knob 0.695424 shows a release of 1.30 s
 * and the knob's maximum reads 30 s.
 */
export function envKnob(seconds: number): number {
  const s = Math.min(Math.max(seconds, ENV_MIN_S), ENV_MAX_S);
  return Math.log(s / ENV_MIN_S) / Math.log(ENV_MAX_S / ENV_MIN_S);
}

/** The inverse of `envKnob`. */
export function envSeconds(knob: number): number {
  return ENV_MIN_S * (ENV_MAX_S / ENV_MIN_S) ** knob;
}

/** `n` equal velocity bands over 1..127, softest first. */
export function velocityBands(n: number): [number, number][] {
  const edges = Array.from({ length: n + 1 }, (_x, k) => pyRound((127 * k) / n));
  return Array.from({ length: n }, (_x, k) => [Math.max(1, edges[k] + 1), edges[k + 1]]);
}

/** Round half to even, as the reference writer rounds. */
function pyRound(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/**
 * What makes the unit's default keygroup a plain sample player.
 *
 * Source: four sampled keygroups Akai built (a piano and three electric
 * pianos, saved by MPC OS 3.7). Every value here is one all four agree on,
 * except the three marked "neutral", where they differ per instrument (that
 * is sound design) and the value is the one that leaves the sample alone.
 * Paths are relative to the node named by the key.
 */
const KNOB_STEP = 1 / 127;
const SAMPLE_PLAYER = {
  /** `program.keygroup`: the settings the unit plays. */
  keygroup: {
    'unisonProcessor.voices': 0,
    'unisonProcessor.detuneAmount': 0,
    'unisonProcessor.stereoSpread': 0,
    'synthSection.filterData.value0.filterType': 0, // neutral: off (theirs: four different filters)
    'synthSection.filterData.value0.filterKeytrack': 0,
    'synthSection.filterData.value0.filterVelocity': 0, // neutral
    'synthSection.filterData.value1.filterType': 0,
    'synthSection.filterData.value1.filterKeytrack': 0,
    'synthSection.filterEnvelope.Decay.value0': 6 * KNOB_STEP,
    'synthSection.filterEnvelope.Sustain.value0': 1,
    'synthSection.filterEnvelope.Release.value0': 0,
    'synthSection.auxEnvelope.Decay.value0': 6 * KNOB_STEP,
    'synthSection.auxEnvelope.Sustain.value0': 1,
    'synthSection.ampEnvelope.Attack.value0': KNOB_STEP,
    'synthSection.ampEnvelope.Decay.value0': 6 * KNOB_STEP, // neutral: sustain stays 1, so the note holds
    'synthSection.lfoData.value0.lfoPitch': 0,
    'synthSection.lfoData.value0.lfoLevel': 1,
    'synthSection.lfoData.value0.lfoRate': 0.62,
    'synthSection.lfoData.value1.lfoRate': 0.5,
    'synthSection.pitchEnvelopeAmount': 0.5,
  },
  /** Each keygroup (`program.drum.instruments[]`). */
  instrument: {
    'articulations.value0.articulationDynamics': 0.5,
    'synthSection.ampEnvelope.Attack.value0': KNOB_STEP,
    'synthSection.lfoData.value0.lfoReset': false,
  },
  /** Each layer. */
  layer: {
    'volume.law': 1,
  },
} as const;

/** Harmoniser voices whose pitch shift is cleared (the unit's default shifts them 7, 12 and 24 semitones). The key itself holds a dot. */
const HARMONISER_VOICES = ['value1', 'value2', 'value3'] as const;
const HARMONISER_SHIFT = 'voiceData.shift';

function clearHarmoniserShifts(keygroup: PyObject): void {
  for (const voice of HARMONISER_VOICES) {
    const data = nodeAt(keygroup, `harmoniserProcessor.voicesData.${voice}`) as PyObject;
    if (typeof data[HARMONISER_SHIFT] !== 'number') throw new RangeError(`the template has no harmoniser ${voice} ${HARMONISER_SHIFT}`);
    data[HARMONISER_SHIFT] = 0;
  }
}

function putAll(node: PyObject, values: Readonly<Record<string, number | boolean>>): void {
  for (const [path, value] of Object.entries(values)) putTyped(node, path, value);
}

interface Template { track: PyObject; instrument: PyObject; layer: PyObject; clip: PyObject }
let template: Template | undefined;
function keygroupTemplate(): Template {
  template ??= parsePyJson(KEYGROUP_TRACK_TEMPLATE_3101) as unknown as Template;
  return template;
}

/**
 * The keygroup track node for a project's `data.tracks[]`, and its sample
 * pool. Throws RangeError on a description the unit could not hold.
 */
export function keygroupTrack(spec: KeygroupProgram): { track: PyObject; samples: TrackSample[] } {
  const t = keygroupTemplate();
  const n = spec.keygroups.length;
  if (n < 1 || n > KEYGROUP_MAX) throw new RangeError(`${n} keygroups: a program holds 1..${KEYGROUP_MAX}`);
  if (spec.name.trim() === '') throw new RangeError('a keygroup program needs a name');
  const release = sixDecimals(spec.release ?? 0.05);
  if (!(release >= 0 && release <= 1)) throw new RangeError(`release ${spec.release} is not a knob value in 0..1 (envKnob(seconds) converts)`);
  const mono = spec.mono ?? false;
  const polyphony = whole('polyphony', spec.polyphony ?? 12, 1, 128);
  const bend = whole('pitchBend', spec.pitchBend ?? 2, 0, 48);
  const volume = spec.volume === undefined ? undefined : sixDecimals(spec.volume);
  if (volume !== undefined && !(volume >= 0 && volume <= 1)) throw new RangeError(`volume ${spec.volume} is not a program volume in 0..1`);
  const sensitivity = spec.velocitySensitivity === undefined ? undefined : sixDecimals(spec.velocitySensitivity);
  if (sensitivity !== undefined && !(sensitivity >= 0 && sensitivity <= 1)) throw new RangeError(`velocitySensitivity ${spec.velocitySensitivity} is not in 0..1`);

  const track = clonePyJson(t.track);
  const program = track.program as PyObject;
  putTyped(track, 'name', spec.name);
  putTyped(program, 'name', spec.name);
  putAll(program.keygroup as PyObject, SAMPLE_PLAYER.keygroup);
  clearHarmoniserShifts(program.keygroup as PyObject);
  putTyped(program, 'drum.monophonic', mono);
  putTyped(program, 'drum.poliphony', polyphony);
  putTyped(program, 'keygroup.numKeygroups', n);
  putTyped(program, 'keygroup.pitchBendPositiveRange', bend);
  putTyped(program, 'keygroup.pitchBendNegativeRange', bend);
  putTyped(program, 'keygroup.synthSection.ampEnvelope.Release.value0', release);
  if (sensitivity !== undefined) putTyped(program, 'keygroup.synthSection.velocitySensitivity', sensitivity);
  if (volume !== undefined) putTyped(program, 'mixable.volume', volume);

  const rng = new PyRandom(spec.seed ?? spec.name);
  const pool = new SamplePool();
  const instruments: PyJson[] = [];

  spec.keygroups.forEach((kg, i) => {
    const at = `keygroup ${i + 1}`;
    const low = whole(`${at} low`, kg.low, 0, 127);
    const high = whole(`${at} high`, kg.high, 0, 127);
    if (low > high) throw new RangeError(`${at}: low ${low} is above high ${high}`);
    if (kg.layers.length < 1 || kg.layers.length > KEYGROUP_LAYERS) {
      throw new RangeError(`${at}: ${kg.layers.length} layers, a keygroup holds 1..${KEYGROUP_LAYERS}`);
    }
    const zone = ZONE_PLAY[kg.zonePlay ?? 'velocity'];
    if (zone === undefined) throw new RangeError(`${at}: zonePlay "${String(kg.zonePlay)}" is not cycle, velocity or random`);

    const ins = clonePyJson(t.instrument);
    putAll(ins, SAMPLE_PLAYER.instrument);
    putTyped(ins, 'randomPlaySeed', rng.randrange(1, SEED_LIMIT));
    putTyped(ins, 'lowNote', low);
    putTyped(ins, 'highNote', high);
    putTyped(ins, 'zonePlayTime', zone);
    // Stock keygroups (159 of 160) and the unit's own new one leave the per-keygroup count at 0: the program's limit rules.
    putTyped(ins, 'polyphony', 0);
    putTyped(ins, 'monophonic', mono);
    putTyped(ins, 'synthSection.ampEnvelope.Release.value0', release);
    if (sensitivity !== undefined) putTyped(ins, 'synthSection.velocitySensitivity', sensitivity);
    const layers = nodeAt(ins, 'layersv') as PyJson[];
    if (!Array.isArray(layers) || layers.length !== 0) throw new RangeError('the keygroup template should hold no layers');

    for (let k = 0; k < KEYGROUP_LAYERS; k++) {
      const lay = clonePyJson(t.layer);
      putAll(lay, SAMPLE_PLAYER.layer);
      const src = kg.layers[k];
      if (src !== undefined) {
        const lat = `${at} layer ${k + 1}`;
        putLayerSample(lay, src, pool, lat);
        putTyped(lay, 'sliceInfo.LoopCrossfadeLength', KEYGROUP_LOOP_CROSSFADE);
        putTyped(lay, 'rootNote', whole(`${lat} root`, src.root, 0, 127) + 1);
      }
      putTyped(lay, 'sliceIncrementRngSeed', rng.randrange(1, SEED_LIMIT));
      layers.push(lay);
    }
    instruments.push(ins);
  });

  const drum = program.drum as PyObject;
  if (!Array.isArray(drum.instruments) || !Array.isArray(program.samples)) throw new RangeError('the keygroup template has no instruments / samples lists');
  drum.instruments = instruments;
  program.samples = pool.entries;
  return { track, samples: pool.samples };
}

/** The same track, with what a `.xty` file carries beyond a project's track. */
export function keygroupTrackFile(spec: KeygroupProgram): { track: PyObject; samples: TrackSample[] } {
  const out = keygroupTrack(spec);
  asTrackFile(out.track, keygroupTemplate().clip);
  return out;
}
