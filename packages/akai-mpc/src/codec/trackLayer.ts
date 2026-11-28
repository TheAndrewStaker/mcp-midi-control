/**
 * A sample on a layer of an MPC 3 track, and the track's sample pool.
 *
 * Owns: what a drum pad's layer and a keygroup's layer have in common. Both
 * track writers (`drumTrack.ts`, `keygroupTrack.ts`) start a layer from the
 * unit's own empty layer and call `putLayerSample` for a layer that plays
 * something.
 *
 * Device facts (an MPC One G2 on MPC OS 3.10.1, from tracks it saved):
 *   - `sliceInfo.End` is the sample's last frame (frames - 1).
 *   - The loop crossfade a sampled layer stores depends on the program: -1 in
 *     a keygroup, 0 on a drum pad (an empty layer stores 0 in both). The unit
 *     rewrote a keygroup's 0 to -1 and a drum pad's -1 to 0 when it saved tracks
 *     from here back, so each writer sets its own (`keygroupTrack.ts`).
 *   - The level is written twice, as `gainCoefficient` and `controlValue`.
 *   - The unit names a sample's file `<name>.wav`. The name has to match the
 *     file on a case-sensitive volume (the unit's internal storage is one).
 *   - The pool lists each sample once. Its metadata (tempo, key) is the unit's
 *     own analysis; written here as its "nothing detected" default, and the
 *     unit fills it in on load.
 *   - The unit draws a seed below one million for every pad and layer.
 */
import { PyFloat, putTyped, type PyJson, type PyObject } from './pyJson.js';

export const TRACK_LAYERS = 8;
/** Drawn seeds are 1..999,999. */
export const SEED_LIMIT = 1_000_000;

/** One sample-pool entry: `path` is the file's name inside the TrackData folder. */
export interface TrackSample { name: string; path: string }

export interface LayerSample {
  /** Sample name: the file name without its extension. */
  sample: string;
  /** Length of the sample in frames. */
  frames: number;
  /** Velocity range that plays this layer. Default 0..127. */
  vel?: readonly [number, number];
  /** Linear gain, 1 = unchanged. Default 1. */
  volume?: number;
  /** The file's name in the TrackData folder. Default `<sample>.wav`. */
  file?: string;
}

/** A whole number in `lo..hi`, or a RangeError naming `label`. */
export function whole(label: string, v: number, lo: number, hi: number): number {
  if (!Number.isInteger(v) || v < lo || v > hi) throw new RangeError(`${label}: ${v} is not a whole number in ${lo}..${hi}`);
  return v;
}

/** A value to six decimals, the precision the MPC's own program files carry. */
export const sixDecimals = (v: number): number => Number(v.toFixed(6));

/** The samples a track loads, in first-use order. */
export class SamplePool {
  readonly samples: TrackSample[] = [];
  readonly entries: PyJson[] = [];
  private readonly files = new Map<string, string>();

  add(name: string, file: string, at: string): void {
    const held = this.files.get(name);
    if (held !== undefined) {
      if (held !== file) throw new RangeError(`${at}: sample "${name}" is already loaded from "${held}", not "${file}"`);
      return;
    }
    this.files.set(name, file);
    this.samples.push({ name, path: file });
    this.entries.push({ version: 1, name, path: file, loadImpl: 0, metadata: { tempo: new PyFloat(0), rootNote: 60, tune: new PyFloat(0), key: 'C Major' } });
  }
}

/** Write a sample onto a layer cloned from the unit's empty one, and pool it. `at` names the layer in errors. */
export function putLayerSample(layer: PyObject, src: LayerSample, pool: SamplePool, at: string): void {
  if (src.sample.trim() === '') throw new RangeError(`${at}: a layer needs a sample name`);
  const [v0, v1] = src.vel ?? [0, 127];
  whole(`${at} velocity`, v0, 0, 127);
  whole(`${at} velocity`, v1, 0, 127);
  if (v0 > v1) throw new RangeError(`${at}: velocity ${v0}..${v1} is backwards`);
  const volume = sixDecimals(src.volume ?? 1);
  if (!(volume >= 0)) throw new RangeError(`${at}: volume ${src.volume} is not a gain of 0 or more`);
  const frames = whole(`${at} frames`, src.frames, 1, Number.MAX_SAFE_INTEGER);
  const file = src.file ?? `${src.sample}.wav`;
  putTyped(layer, 'sampleName', src.sample);
  putTyped(layer, 'sampleFile', file);
  putTyped(layer, 'velocityStart', v0);
  putTyped(layer, 'velocityEnd', v1);
  putTyped(layer, 'volume.gainCoefficient', volume);
  putTyped(layer, 'volume.controlValue', volume);
  putTyped(layer, 'sliceInfo.End', frames - 1);
  pool.add(src.sample, file, at);
}
