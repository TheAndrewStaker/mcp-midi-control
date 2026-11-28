/**
 * Which files make up each MPC project, for `backup_device`.
 *
 * Owns: turning a mounted volume's `Projects/` folder into backup units. The
 * copying, the change check and the history layout are core's
 * (`core/storage/treeBackup.ts`). Read-only: nothing here writes.
 *
 * A unit is one project, keyed `<folder>/<name>` relative to `Projects/`: its
 * `.xpj` and its `<name>_[ProjectData]` folder (the samples the project owns).
 * When a project is the only one in its folder (no other `.xpj` there or
 * below), every other file in that folder belongs to it too, so a song
 * folder's MIDI files and notes travel with the project. A project that shares
 * its folder, or sits directly in `Projects/`, is just the two.
 *
 * Every project is found, at any depth. `scan_locations` lists two levels, so
 * a project deeper than that is backed up by a whole-volume run and cannot be
 * picked by a `from`/`to` position.
 *
 * Projects on the MPC's internal storage are keyed under `Internal/`.
 */
import { readdirSync, type Dirent } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import type { BackupTreeUnit } from '@mcp-midi-control/core/storage/treeBackup.js';

import type { CardProject, MpcRoot } from './card.js';

const PROJECTS_DIR = 'Projects';
const DATA_SUFFIX = '_[ProjectData]';
/** Key prefix of a unit from the MPC's internal storage. */
export const INTERNAL_KEY_PREFIX = 'Internal/';

const posix = (p: string): string => p.split(sep).join('/');

/** Every file under `dir`, sorted, or nothing when it is not a readable folder. */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    // One directory read per folder, no stat per file: a card holds tens of
    // thousands of samples and each stat is a round trip over USB.
    let entries: Dirent[];
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** The backup units of one volume's `Projects/` folder. */
export function projectUnitsIn(projectsDir: string, keyPrefix = ''): BackupTreeUnit[] {
  const all = filesUnder(projectsDir);
  const xpjs = all.filter((f) => f.toLowerCase().endsWith('.xpj'));
  const units: BackupTreeUnit[] = [];
  for (const x of xpjs) {
    const folder = dirname(x);
    const stem = x.slice(folder.length + 1, -4);
    const under = (f: string, dir: string): boolean => f.startsWith(dir + sep);
    const shares = xpjs.some((y) => y !== x && under(y, folder));
    const files = !shares && folder !== projectsDir
      ? all.filter((f) => under(f, folder))
      : [x, ...all.filter((f) => under(f, join(folder, stem + DATA_SUFFIX)))];
    units.push({
      key: keyPrefix + posix(relative(projectsDir, join(folder, stem))),
      name: stem,
      base: folder,
      files: [...files].sort(),
    });
  }
  return units;
}

/** The unit key of a listed project (the same key `projectUnitsIn` gives it). */
export function unitKeyOf(project: CardProject): string {
  return (project.volume === 'internal' ? INTERNAL_KEY_PREFIX : '') + project.file.slice(0, -4);
}

/**
 * Units for every mounted volume, or only those of `only` (listed projects)
 * when it is given. A listed project carries its `scan_locations` location.
 */
export function projectBackupUnits(roots: readonly MpcRoot[], listed: readonly CardProject[], only?: readonly CardProject[]): BackupTreeUnit[] {
  const locationOf = new Map(listed.map((p) => [unitKeyOf(p), p.location] as const));
  const wanted = only === undefined ? undefined : new Set(only.map(unitKeyOf));
  const out: BackupTreeUnit[] = [];
  for (const r of roots) {
    for (const u of projectUnitsIn(join(r.root, PROJECTS_DIR), r.volume === 'internal' ? INTERNAL_KEY_PREFIX : '')) {
      if (wanted !== undefined && !wanted.has(u.key)) continue;
      const location = locationOf.get(u.key);
      out.push(location !== undefined ? { ...u, location } : u);
    }
  }
  return out;
}
