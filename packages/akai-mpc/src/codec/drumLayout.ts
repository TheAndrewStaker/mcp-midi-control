/**
 * From a set of named samples to drum pads.
 *
 * Owns: grouping samples into pads and choosing how a pad plays its layers.
 * It decides WHICH pads exist; `drumTrack.ts` writes them. The keygroup
 * counterpart is `keygroupLayout.ts`.
 *
 * Naming: a pad's samples share a base name. `<base>_v<k>` are its velocity
 * layers (1 = softest), `<base>_rr<j>` its round-robin takes, and a lone
 * `<base>` is a one-sample pad. Case is ignored.
 *
 *   Kick_v1, Kick_v2, Kick_v3     one pad, three velocity layers
 *   Hat_rr1 .. Hat_rr4            one pad, four takes played in turn
 *   Crash                         one pad, one sample
 *
 * A pad switches on velocity OR cycles takes, not both (the MPC's layer play
 * mode is one setting per pad). A pad named with both keeps its velocity
 * layers, take 1 of each, and the other takes are reported as unused.
 */
import type { DrumTrackLayer, DrumTrackPad } from './drumTrack.js';
import { XPM_PADS } from './drumProgram.js';
import type { PadRole } from './padColour.js';
import { TRACK_LAYERS } from './trackLayer.js';
import { velocityBands } from './keygroupTrack.js';
import type { SampleFile } from './keygroupLayout.js';

const NAME = /^(?<base>.+?)(?:_v(?<v>\d+))?(?:_rr(?<rr>\d+))?$/i;

/** The pad a sample belongs to and its place on it. */
export function parseDrumSampleName(name: string): { base: string; velocity: number; take: number } {
  const g = NAME.exec(name)?.groups;
  if (g === undefined) return { base: name, velocity: 1, take: 1 };
  return { base: g.base, velocity: g.v === undefined ? 1 : Number(g.v), take: g.rr === undefined ? 1 : Number(g.rr) };
}

/** One pad asked for by name, in pad order. `sample` undefined leaves the pad empty. */
export interface DrumPadRequest {
  /** The base name of the pad's samples. */
  sample?: string;
  note?: number;
  mono?: boolean;
  muteGroup?: number;
  velocitySensitivity?: number;
  role?: PadRole;
}

export interface DrumLayout {
  /** Pad number 1..128 to its description. */
  pads: Map<number, DrumTrackPad>;
  /** Samples left out, each with the reason. */
  skipped: string[];
}

const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/**
 * Lay samples out as drum pads. Without `order`, every base name takes the next
 * pad in natural name order (`2_x` before `10_x`). With `order`, pad i is the
 * i-th request and samples no request names are left out. Throws RangeError
 * when two files claim the same layer of a pad, a request names no sample, a
 * pad has more layers than it holds, or there are more pads than the MPC has.
 */
export function drumPadsFromSamples(files: readonly SampleFile[], order?: readonly DrumPadRequest[]): DrumLayout {
  type Take = SampleFile & { velocity: number; take: number };
  const groups = new Map<string, { base: string; takes: Take[] }>();
  for (const f of files) {
    const p = parseDrumSampleName(f.name);
    const key = p.base.toLowerCase();
    const group = groups.get(key) ?? { base: p.base, takes: [] };
    const clash = group.takes.find((t) => t.velocity === p.velocity && t.take === p.take);
    if (clash !== undefined) throw new RangeError(`"${clash.name}" and "${f.name}" are both pad "${p.base}", velocity layer ${p.velocity}, take ${p.take}`);
    group.takes.push({ ...f, velocity: p.velocity, take: p.take });
    groups.set(key, group);
  }
  if (groups.size === 0) throw new RangeError('there are no samples to lay out');

  const skipped: string[] = [];
  const layersOf = (group: { base: string; takes: Take[] }): Pick<DrumTrackPad, 'layers' | 'zonePlay'> => {
    const takes = [...group.takes].sort((a, b) => a.velocity - b.velocity || a.take - b.take);
    const velocities = [...new Set(takes.map((t) => t.velocity))];
    const layer = (t: Take, velocity: readonly [number, number]): DrumTrackLayer =>
      ({ sample: t.name, frames: t.frames, velocity, ...(t.file !== undefined ? { file: t.file } : {}) });
    let layers: DrumTrackLayer[];
    let zonePlay: number;
    if (velocities.length > 1) {
      const bands = velocityBands(velocities.length);
      layers = velocities.map((v, k) => layer(takes.find((t) => t.velocity === v)!, [k === 0 ? 0 : bands[k][0], bands[k][1]]));
      zonePlay = 1;
      const kept = new Set(layers.map((l) => l.sample));
      for (const t of takes) if (!kept.has(t.name)) skipped.push(`${t.name}: pad "${group.base}" switches on velocity, so its extra takes are not used`);
    } else {
      layers = takes.map((t) => layer(t, [0, 127]));
      zonePlay = layers.length > 1 ? 0 : 1;
    }
    if (layers.length > TRACK_LAYERS) throw new RangeError(`pad "${group.base}": ${layers.length} layers, a pad holds ${TRACK_LAYERS}`);
    return { layers, zonePlay };
  };

  const pads = new Map<number, DrumTrackPad>();
  if (order === undefined) {
    const bases = [...groups.values()].sort((a, b) => natural.compare(a.base, b.base));
    if (bases.length > XPM_PADS) throw new RangeError(`${bases.length} pads, a drum program holds ${XPM_PADS}`);
    bases.forEach((group, i) => pads.set(i + 1, layersOf(group)));
    return { pads, skipped };
  }
  if (order.length > XPM_PADS) throw new RangeError(`${order.length} pads, a drum program holds ${XPM_PADS}`);
  const used = new Set<string>();
  order.forEach((req, i) => {
    if (req.sample === undefined) return;
    const key = parseDrumSampleName(req.sample).base.toLowerCase();
    const group = groups.get(key) ?? groups.get(req.sample.toLowerCase());
    if (group === undefined) {
      const names = [...groups.values()].map((g) => g.base).sort(natural.compare);
      throw new RangeError(`pad ${i + 1}: no sample is named "${req.sample}". The folder holds: ${names.slice(0, 40).join(', ')}${names.length > 40 ? `, and ${names.length - 40} more` : ''}`);
    }
    used.add(group.base.toLowerCase());
    pads.set(i + 1, {
      ...layersOf(group),
      ...(req.note !== undefined ? { note: req.note } : {}),
      ...(req.mono !== undefined ? { mono: req.mono } : {}),
      ...(req.muteGroup !== undefined ? { muteGroup: req.muteGroup } : {}),
      ...(req.velocitySensitivity !== undefined ? { velocitySensitivity: req.velocitySensitivity } : {}),
      ...(req.role !== undefined ? { role: req.role } : {}),
    });
  });
  for (const [key, group] of groups) if (!used.has(key)) skipped.push(`${group.base}: no pad asks for it`);
  return { pads, skipped };
}
