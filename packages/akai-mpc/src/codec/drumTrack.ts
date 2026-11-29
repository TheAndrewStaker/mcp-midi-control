/**
 * A drum track (128 pads of samples) for MPC OS 3.
 *
 * Owns: turning a description of pads into the track node a `.xtd` file or a
 * project holds. Wrapping it as a file is `trackFile.ts`. The description is
 * the one the `.xpm` writer takes (`drumProgram.ts`), so one kit description
 * gives either file.
 *
 * How it is built. The node starts as a drum track exactly as MPC OS 3.10.1
 * itself saves one (`data/drumTrackTemplate3101.ts`: Akai's factory default
 * kit, loaded and saved on the unit, then emptied of everything that was that
 * kit: its 16 pads and samples, four insert effects, Q-Link assignments and
 * pad colours). All 128 pads are then written from the unit's own UNUSED pad,
 * which is already a plain one-shot sample player (no filter, envelopes that
 * hold). Only these fields are written over it:
 *
 *   track / program   name, the pad -> note map, a colour per sampled pad,
 *                     the sample pool
 *   a described pad   zone play, mute group, mono, polyphony, a drawn seed;
 *                     level, pan, velocity sensitivity and articulation only
 *                     when the description gives them
 *   layer             sample name and file, velocity range, level, the slice
 *                     end, a drawn seed
 *
 * A pad the description leaves out stays the unit's unused pad (seeds apart).
 *
 * Two defaults differ from the unit's unused pad, on purpose and only on
 * described pads: `mono` false and `polyphony` 0 (the unit's pad is mono, one
 * voice). They match the `.xpm` writer, so a kit behaves the same from either
 * file: a hit does not cut the tail of the hit before it.
 *
 * Device facts: see `trackLayer.ts` for the layer and the pool. A drum track
 * always stores all 128 pads, each with all 8 layers. A test kit from here
 * (two velocity layers, a mute group) was played on an MPC One G2 (3.10.1)
 * and saved back with Save > Track: of 146,452 fields the unit changed only
 * the pool's order and its detected keys.
 */
import { DRUM_TRACK_TEMPLATE_3101 } from './data/drumTrackTemplate3101.js';
import { xpmPadNotes, XPM_PADS, type XpmLayer, type XpmPad } from './drumProgram.js';
import { padColour } from './padColour.js';
import { clonePyJson, nodeAt, parsePyJson, putTyped, type PyJson, type PyObject } from './pyJson.js';
import { PyRandom } from './pyRandom.js';
import { asTrackFile } from './trackFile.js';
import { putLayerSample, SamplePool, SEED_LIMIT, TRACK_LAYERS, whole, type TrackSample } from './trackLayer.js';

/** A layer as the `.xpm` writer takes it, plus the file's name when it is not `<sample>.wav`. */
export type DrumTrackLayer = XpmLayer & { file?: string };
export type DrumTrackPad = Omit<XpmPad, 'layers'> & { layers?: readonly DrumTrackLayer[] };

export interface DrumTrackOptions {
  /** Seeds the drawn seeds. Default: the name. */
  seed?: string;
  /** Program volume as a fader field value (0.707946 is 0 dB). Default: the unit's own. */
  volume?: number;
}

interface Template { track: PyObject; instrument: PyObject; layer: PyObject; clip: PyObject }
let template: Template | undefined;
function drumTemplate(): Template {
  template ??= parsePyJson(DRUM_TRACK_TEMPLATE_3101) as unknown as Template;
  return template;
}

const unit = (label: string, v: number): number => {
  if (!(v >= 0 && v <= 1)) throw new RangeError(`${label}: ${v} is not in 0..1`);
  return v;
};

function putPad(ins: PyObject, pad: DrumTrackPad, at: string): void {
  const zone = pad.zonePlay ?? 1;
  if (zone !== 0 && zone !== 1) throw new RangeError(`${at}: zonePlay ${zone} is not 1 (velocity) or 0 (cycle)`);
  putTyped(ins, 'zonePlayTime', zone);
  putTyped(ins, 'whichMuteGroup', whole(`${at} mute group`, pad.muteGroup ?? 0, 0, 32));
  putTyped(ins, 'monophonic', pad.mono ?? false);
  putTyped(ins, 'polyphony', whole(`${at} polyphony`, pad.polyphony ?? 0, 0, 128));
  if (pad.volume !== undefined) putTyped(ins, 'mixable.volume', unit(`${at} volume`, pad.volume));
  if (pad.pan !== undefined) putTyped(ins, 'mixable.pan', unit(`${at} pan`, pad.pan));
  if (pad.velocitySensitivity !== undefined) putTyped(ins, 'synthSection.velocitySensitivity', unit(`${at} velocity sensitivity`, pad.velocitySensitivity));
  const art = pad.articulation;
  if (art !== undefined) {
    putTyped(ins, 'articulationUseXY', false);
    for (let q = 0; q < 4; q++) {
      const node = `articulations.value${q}`;
      putTyped(ins, `${node}.articulationType`, whole(`${at} articulation`, Math.trunc(art.type), 0, 999));
      putTyped(ins, `${node}.articulationSpeed`, art.speed ?? 0.5);
      putTyped(ins, `${node}.articulationDynamics`, art.dynamics ?? 0.5);
      putTyped(ins, `${node}.articulationStereo`, art.stereo ?? 0);
      putTyped(ins, `${node}.articulationSpeedScaling`, Math.trunc(art.scaling ?? 1));
    }
  }
}

/**
 * The drum track node for a project's `data.tracks[]`, and its sample pool.
 * `pads` maps pad number 1..128 to its description. Throws RangeError on a
 * description the unit could not hold.
 */
export function drumTrack(name: string, pads: ReadonlyMap<number, DrumTrackPad>, opts: DrumTrackOptions = {}): { track: PyObject; samples: TrackSample[] } {
  const t = drumTemplate();
  if (name.trim() === '') throw new RangeError('a drum program needs a name');
  for (const [p, spec] of pads) {
    if (!Number.isInteger(p) || p < 1 || p > XPM_PADS) throw new RangeError(`pad ${p} out of range 1..${XPM_PADS}`);
    const n = spec.layers?.length ?? 0;
    if (n > TRACK_LAYERS) throw new RangeError(`pad ${p}: ${n} layers, a pad holds ${TRACK_LAYERS}`);
  }
  const notes = xpmPadNotes(pads, name);

  const track = clonePyJson(t.track);
  const program = track.program as PyObject;
  putTyped(track, 'name', name);
  putTyped(program, 'name', name);
  if (opts.volume !== undefined) putTyped(program, 'mixable.volume', unit('program volume', opts.volume));

  const rng = new PyRandom(opts.seed ?? name);
  const pool = new SamplePool();
  const instruments: PyJson[] = [];
  for (let p = 1; p <= XPM_PADS; p++) {
    const at = `pad ${p}`;
    const pad = pads.get(p);
    putTyped(program, `padNoteMap.noteForPad.value${p - 1}`, whole(`${at} note`, notes.get(p)!, 0, 127));
    const ins = clonePyJson(t.instrument);
    if (pad !== undefined) putPad(ins, pad, at);
    if ((pad?.layers?.length ?? 0) > 0) putTyped(program, `programPads.pads.value${p - 1}`, padColour(pad!.role, pad!.colour));
    putTyped(ins, 'randomPlaySeed', rng.randrange(1, SEED_LIMIT));
    const layers = nodeAt(ins, 'layersv') as PyJson[];
    if (!Array.isArray(layers) || layers.length !== 0) throw new RangeError('the drum template pad should hold no layers');
    for (let k = 0; k < TRACK_LAYERS; k++) {
      const lay = clonePyJson(t.layer);
      const src = pad?.layers?.[k];
      if (src !== undefined && src.sample !== '') {
        putLayerSample(lay, { sample: src.sample, frames: src.frames, vel: src.velocity, volume: src.volume, file: src.file }, pool, `${at} layer ${k + 1}`);
      }
      putTyped(lay, 'sliceIncrementRngSeed', rng.randrange(1, SEED_LIMIT));
      layers.push(lay);
    }
    instruments.push(ins);
  }

  const drum = program.drum as PyObject;
  if (!Array.isArray(drum.instruments) || !Array.isArray(program.samples)) throw new RangeError('the drum template has no instruments / samples lists');
  drum.instruments = instruments;
  program.samples = pool.entries;
  return { track, samples: pool.samples };
}

/** The same track, with what a `.xtd` file carries beyond a project's track. */
export function drumTrackFile(name: string, pads: ReadonlyMap<number, DrumTrackPad>, opts: DrumTrackOptions = {}): { track: PyObject; samples: TrackSample[] } {
  const out = drumTrack(name, pads, opts);
  asTrackFile(out.track, drumTemplate().clip);
  return out;
}
