/**
 * Drum kit leveling: one loudness standard for every kit, so kits swap in a
 * song without the mix moving, the way Akai's own kits do.
 *
 * Owns: the level of one pad's hardest hit, the standard, and the program and
 * pad volumes that put a kit on it. Ported from the method that leveled the
 * bounced drum library, and held to its numbers by the gate.
 *
 * A pad's level is the loudest 200 ms of its hit at velocity 127, K-weighted
 * (the BS.1770 curve, both channels summed, no gate), slid in 25 ms steps. A
 * drum hit is over long before an integrated reading settles, so the loudest
 * short window is what tracks how loud a hit sounds.
 *
 * The standard is 96 Akai MPC 3 factory kits read the same way:
 *   - a kit with a kick and a snare: the mean of its median kick and median
 *     snare reads -13.29 (85 kits, middle half -15.0 to -11.9);
 *   - a kit with neither: the level 90% of its pads sit under reads -12.32,
 *     or -12.02 when its pads carry roles (a percussion kit).
 *
 * A kit moves as a whole. A pad is moved against its kit only when its role
 * sits more than 3 dB outside the middle half of Akai's kits for that role
 * relative to the kick, and then only back to that edge, at most 9 dB. Claps,
 * percussion and effects are never moved: they vary too much between kits for
 * a median to mean anything.
 *
 * No hit is pushed past -0.1 dBFS: a hot kit is held back as a whole instead.
 * Program volume and pad volume both follow the unit's volume law,
 * `(v / 0.707946)^2`. The pad law is measured on a One G2; that a drum
 * program's volume follows it is carried over from the keygroup measurement.
 * This render has not been checked against the unit's meter for kits.
 */
import { kWeightingStage1, kWeightingStage2, type BiquadCoefficients } from '@mcp-midi-control/core/audio/bs1770.js';

import type { PadRole } from './padColour.js';

/** Program and pad volume the unit calls 0 dB. */
const UNITY = 0.707946;
const VOLUME_MAX = 1;
/** Seconds of each sample read: the loudest 200 ms of a drum hit is inside them. */
export const DRUM_HEAD_S = 2;
const WINDOW_S = 0.2;
const STEP_S = 0.025;
export const DRUM_TARGET = { core: -13.2925, kit: -12.32, percussion: -12.015 } as const;
const CEILING_DBFS = -0.1;
const EDGE_DB = 3;
const CORRECTION_CAP_DB = 9;
const MIN_KIT_STEP_DB = 0.5;
/** Where Akai's kits put each role relative to the kick: the edges of the middle half, dB. */
const ROLE_BAND: Partial<Record<PadRole, readonly [number, number]>> = {
  snare: [-6.19, -1.7],
  hat: [-13.825, -8.5075],
  hat_open: [-11.485, -2.3125],
  tom: [-3.29, -0.89],
  cymbal: [-10.15875, -4.1125],
};

/** One layer's audio as a hit plays it. */
export interface HitPart {
  audio: readonly [Float64Array, Float64Array];
  rate: number;
  /** Linear gain of the layer. */
  gain: number;
}

function biquad(x: Float64Array, c: BiquadCoefficients): Float64Array {
  const y = new Float64Array(x.length);
  let z1 = 0;
  let z2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = c.b0 * x[i] + z1;
    z1 = c.b1 * x[i] - c.a1 * v + z2;
    z2 = c.b2 * x[i] - c.a2 * v;
    y[i] = v;
  }
  return y;
}

/** The loudest 200 ms of `audio`, K-weighted, LUFS. `-Infinity` for silence. */
export function loudestWindow(audio: readonly [Float64Array, Float64Array], rate: number): number {
  const s1 = kWeightingStage1(rate);
  const s2 = kWeightingStage2(rate);
  const n = Math.round(WINDOW_S * rate);
  const length = Math.max(audio[0].length, n);
  // Running sum of both channels' weighted power; a hit shorter than the window is followed by silence.
  const sum = new Float64Array(length + 1);
  const weighted = audio.map((ch) => biquad(biquad(ch, s1), s2));
  for (let i = 0; i < length; i++) {
    let p = 0;
    for (const ch of weighted) if (i < ch.length) p += ch[i] * ch[i];
    sum[i + 1] = sum[i] + p;
  }
  const step = Math.max(1, Math.floor(STEP_S * rate));
  let best = 0;
  for (let at = 0; at + n <= length; at += step) best = Math.max(best, (sum[at + n] - sum[at]) / n);
  return best > 0 ? -0.691 + 10 * Math.log10(best) : -Infinity;
}

const db = (x: number): number => (x > 0 ? 20 * Math.log10(x) : -Infinity);
const peak = (audio: readonly [Float64Array, Float64Array]): number => {
  let m = 0;
  for (const ch of audio) for (let i = 0; i < ch.length; i++) m = Math.max(m, Math.abs(ch[i]));
  return m;
};

/**
 * Level and peak of a pad's hit at unity pad and program volume. `together`:
 * the layers sound at once (velocity layers that all answer the hit). Otherwise
 * one sounds per hit (cycled takes): the level is their mean power, the peak
 * the highest. Throws RangeError when layers that sound together differ in rate.
 */
export function hitLevel(parts: readonly HitPart[], together: boolean): { level: number; peakDb: number } {
  if (parts.length === 0) return { level: -Infinity, peakDb: -Infinity };
  if (together) {
    const rate = parts[0].rate;
    if (parts.some((p) => p.rate !== rate)) throw new RangeError('layers that sound together are at different sample rates');
    const n = Math.max(...parts.map((p) => p.audio[0].length));
    const mix: [Float64Array, Float64Array] = [new Float64Array(n), new Float64Array(n)];
    for (const p of parts) for (let c = 0; c < 2; c++) for (let i = 0; i < p.audio[c].length; i++) mix[c][i] += p.audio[c][i] * p.gain;
    return { level: loudestWindow(mix, rate), peakDb: db(peak(mix)) };
  }
  const levels = parts.map((p) => loudestWindow(p.audio, p.rate) + db(p.gain)).filter((l) => Number.isFinite(l));
  const peakDb = Math.max(...parts.map((p) => db(peak(p.audio) * p.gain)));
  if (levels.length === 0) return { level: -Infinity, peakDb };
  return { level: 10 * Math.log10(levels.reduce((a, l) => a + 10 ** (l / 10), 0) / levels.length), peakDb };
}

export interface PadReading {
  pad: number;
  role?: PadRole;
  /** Loudest 200 ms of the hardest hit, LUFS. */
  level: number;
  /** Peak of that hit, dBFS. */
  peakDb: number;
}

export interface DrumLevelPlan {
  /** What the kit was measured by: its kick and snare, or the level 90% of its pads sit under. */
  method: 'kick and snare' | 'loudest pads';
  targetLufs: number;
  /** The kit's level by that method before and after, LUFS. */
  before: number;
  after: number;
  /** The change every pad gets, dB. */
  gainDb: number;
  /** Program volume to write. */
  volume: number;
  /** Pad volume to write, for each pad that leaves 0 dB. */
  padVolumes: Map<number, number>;
  /** Pads moved against the kit for their role, dB. */
  roleMoves: Map<number, number>;
  /** The kit would clip at the target, so it stops this far short, dB. */
  heldBackDb: number;
}

const median = (v: readonly number[]): number => {
  const s = [...v].sort((a, b) => a - b);
  return s.length % 2 === 1 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
/** Linear-interpolated percentile, as the reference method took it. */
const percentile = (v: readonly number[], p: number): number => {
  const s = [...v].sort((a, b) => a - b);
  const at = ((s.length - 1) * p) / 100;
  const lo = Math.floor(at);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (at - lo);
};
const toVolume = (gainDb: number): number => UNITY * 10 ** (gainDb / 40);
const volumeDb = (v: number): number => 40 * Math.log10(v / UNITY);

/** The volumes that put a kit, read at unity, on the standard. Throws RangeError when no pad sounds. */
export function planDrumLevel(readings: readonly PadReading[]): DrumLevelPlan {
  const pads = readings.filter((r) => Number.isFinite(r.level));
  if (pads.length === 0) throw new RangeError('no pad makes a sound, so there is no level to set');
  const medians = (move: ReadonlyMap<number, number>): Map<PadRole, number> => {
    const by = new Map<PadRole, number[]>();
    for (const p of pads) if (p.role !== undefined) by.set(p.role, [...(by.get(p.role) ?? []), p.level + (move.get(p.pad) ?? 0)]);
    return new Map([...by].map(([r, v]) => [r, median(v)]));
  };
  const roleMoves = new Map<number, number>();
  const raw = medians(roleMoves);
  const kick = raw.get('kick');
  if (kick !== undefined) {
    for (const [role, band] of Object.entries(ROLE_BAND) as [PadRole, readonly [number, number]][]) {
      const m = raw.get(role);
      if (m === undefined) continue;
      const off = m - kick;
      const lo = band[0] - EDGE_DB;
      const hi = band[1] + EDGE_DB;
      const move = Math.max(-CORRECTION_CAP_DB, Math.min(CORRECTION_CAP_DB, off > hi ? hi - off : off < lo ? lo - off : 0));
      if (Math.abs(move) > 1e-6) for (const p of pads) if (p.role === role) roleMoves.set(p.pad, move);
    }
  }
  const moved = medians(roleMoves);
  const core = moved.has('kick') && moved.has('snare');
  const named = pads.some((p) => p.role !== undefined);
  const measure = (levels: ReadonlyMap<number, number>, roleMedians: ReadonlyMap<PadRole, number>): number =>
    (core ? (roleMedians.get('kick')! + roleMedians.get('snare')!) / 2 : percentile([...levels.values()], 90));
  const level = measure(new Map(pads.map((p) => [p.pad, p.level + (roleMoves.get(p.pad) ?? 0)])), moved);
  const targetLufs = core ? DRUM_TARGET.core : named && !raw.has('kick') && !raw.has('snare') ? DRUM_TARGET.percussion : DRUM_TARGET.kit;
  const wanted = targetLufs - level;
  // The pads that carry the kit must not clip: its kick and snare, or its loudest quarter.
  const p75 = percentile(pads.map((p) => p.level), 75);
  const carriers = core ? pads.filter((p) => p.role === 'kick' || p.role === 'snare') : pads.filter((p) => p.level >= p75);
  const room = CEILING_DBFS - Math.max(...carriers.map((p) => p.peakDb + (roleMoves.get(p.pad) ?? 0)));
  let gainDb = wanted > room ? Math.max(room, Math.min(wanted, 0)) : wanted;
  const heldBackDb = wanted - gainDb;
  if (Math.abs(gainDb) < MIN_KIT_STEP_DB && roleMoves.size === 0) gainDb = 0;
  // Program volume takes the kit's change; what it cannot hold goes to the pads.
  const volume = Math.round(Math.min(VOLUME_MAX, toVolume(gainDb)) * 1e6) / 1e6;
  const rest = gainDb - volumeDb(volume);
  const padVolumes = new Map<number, number>();
  const final = new Map<number, number>();
  for (const p of pads) {
    let want = (roleMoves.get(p.pad) ?? 0) + rest;
    const hit = p.peakDb + volumeDb(volume) + want;
    if (hit > CEILING_DBFS) want += CEILING_DBFS - hit;
    const v = Math.round(Math.min(VOLUME_MAX, toVolume(want)) * 1e6) / 1e6;
    if (Math.abs(v - UNITY) > 5e-7) padVolumes.set(p.pad, v);
    final.set(p.pad, p.level + volumeDb(volume) + (padVolumes.has(p.pad) ? volumeDb(v) : 0));
  }
  const after = (): number => {
    if (!core) return percentile([...final.values()], 90);
    const of = (role: PadRole): number => median(pads.filter((p) => p.role === role).map((p) => final.get(p.pad)!));
    return (of('kick') + of('snare')) / 2;
  };
  return { method: core ? 'kick and snare' : 'loudest pads', targetLufs, before: measure(new Map(pads.map((p) => [p.pad, p.level])), raw), after: after(), gainDb, volume, padVolumes, roleMoves, heldBackDb };
}
