/**
 * From a set of named samples to keygroups.
 *
 * Owns: reading the multisample naming convention and laying the samples out
 * across the keyboard. It decides WHICH keygroups exist; `keygroupTrack.ts`
 * writes them.
 *
 * The convention is `<prefix>_<nnn>_v<k>[_rr<j>]`: `nnn` the MIDI note the
 * sample was recorded at (three digits), `v<k>` its velocity layer (1 =
 * softest), `rr<j>` its round-robin take (1 when absent). Case is ignored.
 *
 * Layout: one keygroup per sampled note. The keys between two sampled notes
 * are split at the midpoint, the lower note taking the odd key.
 */
import { KEYGROUP_LAYERS, velocityBands, type Keygroup, type KeygroupLayer } from './keygroupTrack.js';

const NAME = /^(?<prefix>.+)_(?<note>\d{3})_v(?<v>\d+)(?:_rr(?<rr>\d+))?$/i;

export interface SampleFile {
  /** File name without its extension. */
  name: string;
  /** Length in frames. */
  frames: number;
  /** The file's name with its extension, when it is not `<name>.WAV`. */
  file?: string;
}

export interface NamedSample extends SampleFile { prefix: string; note: number; velocity: number; roundRobin: number }

/** The parts of a sample name, or undefined when it does not follow the convention. */
export function parseSampleName(name: string): { prefix: string; note: number; velocity: number; roundRobin: number } | undefined {
  const g = NAME.exec(name)?.groups;
  if (g === undefined) return undefined;
  const note = Number(g.note);
  if (note > 127) return undefined;
  return { prefix: g.prefix, note, velocity: Number(g.v), roundRobin: g.rr === undefined ? 1 : Number(g.rr) };
}

/**
 * How the takes of one note become layers:
 *   velocity  one layer per velocity layer (take 1 of each), picked by velocity
 *   cycle     the round-robin takes of the middle velocity layer, played in turn
 *   velcycle  every take, each with its velocity band, played in turn
 */
export type KeygroupMode = 'velocity' | 'cycle' | 'velcycle';

export interface KeygroupLayoutOptions {
  mode?: KeygroupMode;
  /** Semitones the lowest and highest keygroups reach past their sampled note. Default 0. */
  extend?: number;
  /** Keep only samples with this prefix (case-insensitive). */
  prefix?: string;
}

export interface KeygroupLayout {
  keygroups: Keygroup[];
  /** Names that did not follow the convention, or had another prefix. */
  skipped: string[];
}

/**
 * Lay named samples out as keygroups. Throws RangeError when no sample follows
 * the convention, when two files claim the same note, layer and take, or when a
 * note has more takes than a keygroup has layers.
 */
export function keygroupsFromSamples(files: readonly SampleFile[], opts: KeygroupLayoutOptions = {}): KeygroupLayout {
  const mode = opts.mode ?? 'velocity';
  const extend = opts.extend ?? 0;
  const want = opts.prefix?.toLowerCase();
  const skipped: string[] = [];
  const byNote = new Map<number, Map<string, NamedSample>>();
  for (const f of files) {
    const p = parseSampleName(f.name);
    if (p === undefined || (want !== undefined && p.prefix.toLowerCase() !== want)) { skipped.push(f.name); continue; }
    const takes = byNote.get(p.note) ?? new Map<string, NamedSample>();
    const key = `${p.velocity}/${p.roundRobin}`;
    const clash = takes.get(key);
    if (clash !== undefined) throw new RangeError(`"${clash.name}" and "${f.name}" are both note ${p.note}, velocity layer ${p.velocity}, take ${p.roundRobin}`);
    takes.set(key, { ...f, ...p });
    byNote.set(p.note, takes);
  }
  if (byNote.size === 0) throw new RangeError('no sample is named <prefix>_<nnn>_v<k>[_rr<j>] (nnn = the MIDI note, three digits)');

  const notes = [...byNote.keys()].sort((a, b) => a - b);
  const keygroups = notes.map((note, i): Keygroup => {
    const low = i > 0 ? notes[i - 1] + Math.floor((note - notes[i - 1]) / 2) + 1 : Math.max(0, note - extend);
    const high = i + 1 < notes.length ? note + Math.floor((notes[i + 1] - note) / 2) : Math.min(127, note + extend);
    const takes = [...byNote.get(note)!.values()].sort((a, b) => a.velocity - b.velocity || a.roundRobin - b.roundRobin);
    const velocities = [...new Set(takes.map((t) => t.velocity))];
    const bands = new Map(velocityBands(velocities.length).map((band, k) => [velocities[k], band]));
    const layer = (t: NamedSample, vel: readonly [number, number]): KeygroupLayer =>
      ({ sample: t.name, frames: t.frames, root: note, vel, ...(t.file !== undefined ? { file: t.file } : {}) });
    let layers: KeygroupLayer[];
    if (mode === 'velocity') {
      layers = velocities.map((v) => {
        const first = takes.find((t) => t.velocity === v && t.roundRobin === 1);
        if (first === undefined) throw new RangeError(`note ${note}, velocity layer ${v}: there is no take 1`);
        return layer(first, bands.get(v)!);
      });
    } else if (mode === 'cycle') {
      const mid = velocities[Math.floor(velocities.length / 2)];
      layers = takes.filter((t) => t.velocity === mid).map((t) => layer(t, [0, 127]));
    } else if (mode === 'velcycle') {
      layers = takes.map((t) => layer(t, bands.get(t.velocity)!));
    } else {
      throw new RangeError(`mode "${String(mode)}" is not velocity, cycle or velcycle`);
    }
    if (layers.length > KEYGROUP_LAYERS) throw new RangeError(`note ${note}: ${layers.length} takes in ${mode} mode, a keygroup holds ${KEYGROUP_LAYERS}`);
    return { low, high, zonePlay: mode === 'velocity' ? 'velocity' : 'cycle', layers };
  });
  return { keygroups, skipped };
}
