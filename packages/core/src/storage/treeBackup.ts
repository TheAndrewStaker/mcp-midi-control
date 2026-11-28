/**
 * Dated, verified copies of FOLDER units from a mounted device volume.
 *
 * Owns: the history a storage device needs when its stored unit is a tree of
 * files rather than one byte dump (an MPC project is a `.xpj` plus a data
 * folder of samples). `backup_device` calls this for a device whose reader
 * implements `listBackupTrees`; the device says which files make up each unit,
 * and everything about copying safely lives here.
 *
 * Layout under the history root (one folder per unit, nothing ever deleted):
 *
 *     <key>/<YYYY-MM-DD HHMM>/...   the unit's files at that run
 *     <key>/latest.json             {unit, stamp, files: {rel: [size, mtime_ns, sha256]}}
 *
 * A unit is copied only when it CHANGED: a file was added or removed, or a
 * size or modified time differs from `latest.json`. Each copy is written to
 * `<stamp>.partial`, every file is re-read and its sha256 compared with the
 * source, and only then is the folder renamed into place. The source volume is
 * never written.
 *
 * Modified times are whole nanoseconds, which do not fit a JavaScript number,
 * so they are carried as decimal strings and written to JSON as bare digits.
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

/** One unit to keep a history of. */
export interface BackupTreeUnit {
  /** Stable name of the unit under the history root, forward slashes (`Songs/My Song`). */
  key: string;
  /** What the user calls it. */
  name: string;
  /** The device's own location for it, when it has one. */
  location?: number | string;
  /** Folder the unit's files are relative to. */
  base: string;
  /** Absolute paths of every file in the unit. */
  files: readonly string[];
}

/** `[size, mtime_ns, sha256]` per file, keyed by its path relative to the unit's base. */
export type TreeFileRecord = readonly [size: number, mtimeNs: string, sha256: string];
export interface TreeManifest {
  unit: string;
  stamp: string;
  files: Record<string, TreeFileRecord>;
}

export interface TreePlanItem {
  unit: BackupTreeUnit;
  reason: 'new' | 'changed' | 'unchanged';
  /** Bytes this unit would copy (0 when unchanged). */
  bytes: number;
}

const posix = (p: string): string => p.split(sep).join('/');
/** Files statted at once while planning. */
const STAT_BATCH = 64;

async function statOf(file: string): Promise<{ size: number; mtimeNs: string }> {
  const s = await stat(file, { bigint: true });
  return { size: Number(s.size), mtimeNs: s.mtimeNs.toString() };
}

/** sha256 of a file, streamed (a project's samples run to hundreds of MB). */
export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file)
      .on('data', (b) => h.update(b))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * Read a `latest.json`. The modified time is a 19-digit integer, which
 * `JSON.parse` would round, so it is quoted in the text before parsing.
 */
export function parseTreeManifest(text: string): TreeManifest {
  const quoted = text.replace(/(\[\s*\d+\s*,\s*)(\d+)(\s*[,\]])/g, '$1"$2"$3');
  const doc = JSON.parse(quoted) as { unit?: unknown; stamp?: unknown; files?: Record<string, unknown[]> };
  const files: Record<string, TreeFileRecord> = {};
  for (const [rel, v] of Object.entries(doc.files ?? {})) {
    files[rel] = [Number(v[0]), String(v[1]), typeof v[2] === 'string' ? v[2] : ''];
  }
  return { unit: String(doc.unit ?? ''), stamp: String(doc.stamp ?? ''), files };
}

/** Write a manifest with the modified times as bare integers. */
export function formatTreeManifest(m: TreeManifest): string {
  const rows = Object.entries(m.files).map(([rel, [size, mtimeNs, sha]]) =>
    `  ${JSON.stringify(rel)}: [\n   ${size},\n   ${mtimeNs},\n   ${JSON.stringify(sha)}\n  ]`);
  return `{\n "unit": ${JSON.stringify(m.unit)},\n "stamp": ${JSON.stringify(m.stamp)},\n "files": {\n${rows.join(',\n')}\n }\n}`;
}

/** Which units need a new copy under `root`, and how many bytes that is. */
export async function planTreeBackup(units: readonly BackupTreeUnit[], root: string): Promise<TreePlanItem[]> {
  const out: TreePlanItem[] = [];
  for (const unit of units) {
    const now: Record<string, { size: number; mtimeNs: string }> = {};
    let bytes = 0;
    // Stats in batches: a card holds tens of thousands of files, and one at a
    // time is the whole cost of a run in which nothing changed.
    for (let i = 0; i < unit.files.length; i += STAT_BATCH) {
      const batch = unit.files.slice(i, i + STAT_BATCH);
      const stats = await Promise.all(batch.map(statOf));
      batch.forEach((f, j) => {
        now[posix(relative(unit.base, f))] = stats[j];
        bytes += stats[j].size;
      });
    }
    const latest = join(root, ...unit.key.split('/'), 'latest.json');
    if (!existsSync(latest)) {
      out.push({ unit, reason: 'new', bytes });
      continue;
    }
    let old: TreeManifest | undefined;
    try { old = parseTreeManifest(await readFile(latest, 'utf8')); } catch { old = undefined; }
    const names = Object.keys(now);
    const same = old !== undefined
      && Object.keys(old.files).length === names.length
      && names.every((rel) => old.files[rel] !== undefined && old.files[rel][0] === now[rel].size && old.files[rel][1] === now[rel].mtimeNs);
    out.push(same ? { unit, reason: 'unchanged', bytes: 0 } : { unit, reason: old === undefined ? 'new' : 'changed', bytes });
  }
  return out;
}

/** Local time as `YYYY-MM-DD HHMM`, the name of one run's folder. */
export function treeBackupStamp(d: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}`;
}

/**
 * Copy one unit to `<root>/<key>/<stamp>/`, verify every file against the
 * source, then publish it and rewrite `latest.json`. Throws when a copy does
 * not match or the stamp already exists; a `.partial` left by an interrupted
 * run is ours and is replaced.
 */
export async function snapshotTree(unit: BackupTreeUnit, root: string, stamp: string): Promise<TreeManifest> {
  const unitRoot = join(root, ...unit.key.split('/'));
  const final = join(unitRoot, stamp);
  const part = join(unitRoot, `${stamp}.partial`);
  if (existsSync(final)) throw new Error(`${final} already exists`);
  await rm(part, { recursive: true, force: true });
  const files: Record<string, TreeFileRecord> = {};
  for (const f of unit.files) {
    const rel = posix(relative(unit.base, f));
    const dst = join(part, ...rel.split('/'));
    await mkdir(dirname(dst), { recursive: true });
    await copyFile(f, dst);
    const [srcSha, dstSha] = [await sha256File(f), await sha256File(dst)];
    if (srcSha !== dstSha) throw new Error(`${unit.key}: the copy of ${rel} does not match the source. Nothing was published for this unit.`);
    const s = await stat(f, { bigint: true });
    try { await utimes(dst, new Date(Number(s.atimeMs)), new Date(Number(s.mtimeMs))); } catch { /* the copy is verified; its timestamp is a courtesy */ }
    files[rel] = [Number(s.size), s.mtimeNs.toString(), srcSha];
  }
  await rename(part, final);
  const manifest: TreeManifest = { unit: unit.key, stamp, files };
  await writeFile(join(unitRoot, 'latest.json'), formatTreeManifest(manifest), 'utf8');
  return manifest;
}
