/**
 * Keygroup leveling: one loudness standard for every sampled instrument, so
 * they sit together in a song the way Akai's own content does.
 *
 * Owns: the reference phrase, an offline render of it from a keygroup
 * program's own samples, and the program volume and velocity sensitivity that
 * put the program on the standard. Ported from the method that leveled the
 * bounced keygroup library, and held to it by the gate.
 *
 * The standard (official MPC instruments measured on a One G2):
 *   - a held C major triad at velocity 100 reads -27.5 LUFS (the median of 8
 *     official acoustic pianos); a bass reads -17.5 on one C2 (the median of
 *     11 Bassline presets);
 *   - velocity 64 sits 9 dB under velocity 100 on a piano, 6 dB on anything
 *     else.
 *
 * The render is deliberately simple: per note, every keygroup that maps it,
 * the layers its velocity selects, each sample played for 1.75 s at the speed
 * that moves it from its root note to the note, at keygroup volume x layer
 * gain x program volume. Envelopes and filters are not modelled.
 *
 * Pitch matters when the samples are sparse: two notes of the triad that
 * share one sample would otherwise be the same audio summed in phase, which
 * reads louder than the unit plays it. Measured on a One G2 (3.10.1): a kit
 * sampled once an octave, leveled by a render without pitch, read 3.4 dB
 * under the standard, while kits sampled every semitone or two read within
 * 0.3 dB of it.
 *
 * Velocity gain is `1 - s + s * v / 127` at velocity sensitivity `s`.
 * Measured on the same unit with a one-layer keygroup at s = 0, 0.25, 0.5,
 * 0.75 and 1 and velocities 127, 100, 64 and 32: all 20 readings sit within
 * 0.01 dB of it.
 *
 * Program volume and keygroup volume both follow the unit's volume law,
 * `(v / 0.707946)^2`: 0.707946 is 0 dB and 1.0 is +6 dB. Measured on a One G2
 * (3.10.1): six programs with keygroup volume 1.0 read 5.9 to 6.2 dB above a
 * render that took that field as a plain gain, and the same samples with
 * keygroup volume 0.708 read 6.0 dB under them at equal program volume.
 *
 * `DEVICE_OFFSET_DB` is what is left: the mean gap between this render and the
 * unit over 8 keygroups (pianos, bass, mallets, strings, harpsichord, test
 * tones), each within 0.1 dB of the render at velocity 100 and at 64.
 */
import { measureBs1770 } from '@mcp-midi-control/core/audio/bs1770.js';

export const LEVEL_RATE = 44100;
/** Program volume the unit calls 0 dB. */
export const VOLUME_UNITY = 0.707946;
const HOLD_S = 1.75;
const BAR_S = 2;
const FADE_S = 0.05;
export const DEVICE_OFFSET_DB = 0.04;
export const TARGET_LUFS = { harmonic: -27.5, bass: -17.5 } as const;
export const VELOCITY_DROP_DB = { piano: 9, other: 6 } as const;
const VOLUME_MAX = 1;
const TRIAD_ROOT = 60;
const BASS_NOTE = 36;

export type LevelRole = keyof typeof TARGET_LUFS;

/** A stereo head of one sample at `LEVEL_RATE`: at least the first 1.75 s, or the whole sample when shorter. */
export type SampleHead = readonly [Float64Array, Float64Array];

/** The fields of a keygroup program (an `.xty` track's `program`, as plain JSON) the render reads. */
export interface LevelProgram {
  mixable: { volume: number };
  keygroup: { numKeygroups: number };
  drum: {
    instruments: {
      lowNote: number;
      highNote: number;
      zonePlayTime?: number;
      mixable: { volume: number };
      layersv: { sampleName?: string; sampleFile?: string; active?: boolean; mute?: boolean; velocityStart: number; velocityEnd: number;
        /** The sample's own note + 1, as the unit stores it. Absent: the sample plays at its own pitch on every note. */
        rootNote?: number;
        volume: { gainCoefficient: number } }[];
    }[];
  };
}

export interface LevelPlan {
  role: LevelRole;
  /** The notes of the reference phrase. */
  notes: number[];
  /** Program volume to write. */
  volume: number;
  /** Velocity sensitivity to write, 0..1. */
  velocitySensitivity: number;
  /** Predicted device level at velocity 100 and 64 once written, LUFS. */
  v100: number;
  v64: number;
  /** Level change the new volume makes, dB. */
  gainDb: number;
  /** The samples are too quiet to reach the target even at full program volume. */
  capped: boolean;
}

const instruments = (p: LevelProgram): LevelProgram['drum']['instruments'] => p.drum.instruments.slice(0, p.keygroup.numKeygroups);
const sampled = (ins: LevelProgram['drum']['instruments'][number]): LevelProgram['drum']['instruments'][number]['layersv'] =>
  ins.layersv.filter((l) => l.sampleName !== undefined && l.sampleName !== '' && l.active !== false && l.mute !== true);

/** Every note some sampled keygroup answers. */
export function mappedNotes(program: LevelProgram): number[] {
  const notes = new Set<number>();
  for (const ins of instruments(program)) {
    if (sampled(ins).length === 0) continue;
    for (let n = ins.lowNote; n <= ins.highNote; n++) notes.add(n);
  }
  return [...notes].sort((a, b) => a - b);
}

/**
 * The reference phrase's notes. Harmonic: the C major triad in the octave
 * nearest middle C that the program maps whole (a tie goes to the octave
 * nearer the middle of its range). Bass: C2, or the mapped C nearest it. With
 * no C that fits, the one mapped note nearest the target.
 */
export function chooseNotes(keys: readonly number[], role: LevelRole): number[] {
  if (keys.length === 0) throw new RangeError('the program maps no notes');
  const held = new Set(keys);
  const mid = (Math.min(...keys) + Math.max(...keys)) / 2;
  let target: number;
  if (role === 'bass') {
    const cs = keys.filter((n) => n % 12 === 0).sort((a, b) => Math.abs(a - BASS_NOTE) - Math.abs(b - BASS_NOTE) || a - b);
    if (cs.length > 0) return [cs[0]];
    target = BASS_NOTE;
  } else {
    const roots = Array.from({ length: 11 }, (_x, i) => i * 12)
      .sort((a, b) => Math.abs(a - TRIAD_ROOT) - Math.abs(b - TRIAD_ROOT) || Math.abs(a + 3.5 - mid) - Math.abs(b + 3.5 - mid));
    for (const r of roots) if (held.has(r) && held.has(r + 4) && held.has(r + 7)) return [r, r + 4, r + 7];
    target = TRIAD_ROOT;
  }
  return [[...keys].sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || a - b)[0]];
}

/** How fast a layer's sample plays on `note`: 1 at its root, 2 an octave above. */
const pitchSpeed = (note: number, rootNote: number | undefined): number => (rootNote === undefined ? 1 : 2 ** ((note - (rootNote - 1)) / 12));

/**
 * Seconds of each sample the phrase can need: 1.75 s of playback at the
 * fastest speed any keygroup plays its sample (its top note), at most 4x.
 */
export function headSeconds(program: LevelProgram): number {
  let speed = 1;
  for (const ins of instruments(program)) for (const l of sampled(ins)) speed = Math.max(speed, pitchSpeed(ins.highNote, l.rootNote));
  return (HOLD_S + 0.01) * Math.min(speed, 4);
}

/**
 * The reference phrase: the notes struck once a bar for two bars, each held
 * 1.75 s, with no velocity gain. `head` returns a sample's audio by file name.
 */
export function renderPhrase(program: LevelProgram, head: (file: string) => SampleHead, notes: readonly number[], velocity: number): [Float64Array, Float64Array] {
  // Exactly the two bars, which is the span the unit's own reading is taken over. A longer buffer adds
  // near-silent blocks that move the loudness gate: a grand piano read 0.37 dB lower with one more second.
  const length = Math.floor(2 * BAR_S * LEVEL_RATE);
  const out: [Float64Array, Float64Array] = [new Float64Array(length), new Float64Array(length)];
  const programGain = (program.mixable.volume / VOLUME_UNITY) ** 2;
  const hold = Math.floor(HOLD_S * LEVEL_RATE);
  const fade = Math.floor(FADE_S * LEVEL_RATE);
  for (let bar = 0; bar < 2; bar++) {
    const start = Math.floor(bar * BAR_S * LEVEL_RATE);
    for (const note of notes) {
      for (const ins of instruments(program)) {
        if (note < ins.lowNote || note > ins.highNote) continue;
        const live = sampled(ins);
        const layers = live.length === 0 ? [] : ins.zonePlayTime === 1 ? live.filter((l) => l.velocityStart <= velocity && velocity <= l.velocityEnd) : [live[0]];
        for (const layer of layers) {
          const audio = head(layer.sampleFile ?? `${layer.sampleName}.wav`);
          // Playback speed that moves the sample from its root to this note.
          const speed = pitchSpeed(note, layer.rootNote);
          const k = Math.min(audio[0].length === 0 ? 0 : Math.floor((audio[0].length - 1) / speed) + 1, hold);
          const m = Math.min(fade, k);
          const gain = (ins.mixable.volume / VOLUME_UNITY) ** 2 * layer.volume.gainCoefficient * programGain;
          for (let c = 0; c < 2; c++) {
            const src = audio[c];
            const dst = out[c];
            for (let i = 0; i < k; i++) {
              // The last 50 ms fade out, so the cut at 1.75 s does not click into the meter.
              const f = i >= k - m && m > 1 ? (k - 1 - i) / (m - 1) : 1;
              let v: number;
              if (speed === 1) v = src[i];
              else {
                const at = i * speed;
                const j = Math.floor(at);
                const next = j + 1 < src.length ? src[j + 1] : src[j];
                v = src[j] + (next - src[j]) * (at - j);
              }
              dst[start + i] += v * f * gain;
            }
          }
        }
      }
    }
  }
  return out;
}

/** Amplitude a pad gives velocity `v` at sensitivity `s`: linear in both. */
const velocityGain = (v: number, s: number): number => 1 - s + s * (v / 127);
const velocityDb = (v: number, s: number): number => 20 * Math.log10(velocityGain(v, s));

/** The volume and velocity sensitivity that put `program` on the standard. */
export function planLevel(program: LevelProgram, head: (file: string) => SampleHead, opts: { role: LevelRole; velocityDropDb: number }): LevelPlan {
  const notes = chooseNotes(mappedNotes(program), opts.role);
  const lufs = (velocity: number): number => {
    const v = measureBs1770(renderPhrase(program, head, notes, velocity), LEVEL_RATE).lufsIntegrated;
    if (v === null) throw new RangeError(`the reference phrase is silent at velocity ${velocity}, so there is no level to set`);
    return v;
  };
  const l100 = lufs(100);
  const l64 = lufs(64);
  let sens = 0;
  let best = Infinity;
  for (let i = 0; i <= 100; i++) {
    const s = i / 100;
    const miss = Math.abs((l64 + velocityDb(64, s)) - (l100 + velocityDb(100, s)) + opts.velocityDropDb);
    if (miss < best) { best = miss; sens = s; }
  }
  const level100 = l100 + velocityDb(100, sens) + DEVICE_OFFSET_DB;
  const delta = TARGET_LUFS[opts.role] - level100;
  const before = program.mixable.volume;
  const volume = Math.min(VOLUME_MAX, before * 10 ** (delta / 40));
  const gainDb = 40 * Math.log10(volume / before);
  return {
    role: opts.role,
    notes,
    volume: Math.round(volume * 1e6) / 1e6,
    velocitySensitivity: sens,
    v100: level100 + gainDb,
    v64: l64 + velocityDb(64, sens) + DEVICE_OFFSET_DB + gainDb,
    gainDb,
    capped: volume >= VOLUME_MAX && gainDb < delta - 0.05,
  };
}
