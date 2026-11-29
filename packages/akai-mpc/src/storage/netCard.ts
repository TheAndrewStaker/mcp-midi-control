/**
 * The MPC's card reached over the network, with the card still in the unit and
 * the MPC still in standalone mode. The unit runs an SSH server once Developer
 * mode is on (MPC OS 3.10); this drives the computer's own `ssh` client, so
 * there is nothing to install.
 *
 * `RemoteCard` is the whole contract: list, read, hash, put, nothing else. The
 * kit and project code is not rewritten for it. Each operation stages the few
 * files it needs in a local folder laid out like the card, runs the same code
 * a mounted card gets, and sends the result back:
 *
 *   put   every file goes up into a hidden staging folder on the card, is
 *         hashed there and compared, and only then renamed into place, in the
 *         order given (a kit's track file last, so the MPC never lists a kit
 *         whose samples are missing). Files to delete go in the same step.
 *
 * `MCP_MPC_SSH` names the unit: `auto` finds it by the announcement it makes
 * on the network (`netDiscover.ts`), which is the setting to use since a unit's
 * address changes; an address or `user@host` is tried as given, and when it
 * does not answer the unit is looked for the same way. It is used only when no
 * card is mounted on this computer. `MCP_MPC_SSH_OPTS` adds ssh
 * options (`Key=Value;Key=Value`), `MCP_MPC_SSH_CARD` moves the card path.
 */
import { spawn } from 'node:child_process';
import { findUnits, isMpc, type FoundUnit } from './netDiscover.js';
import { copyFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { sha256File } from '@mcp-midi-control/core/storage/treeBackup.js';
import { sha256 } from '@mcp-midi-control/core/storage/safeReplace.js';

import { TRACK_DATA_SUFFIX, TRACK_FILE_EXT } from '../codec/trackFile.js';
import { listCardProjects, type CardProject } from './card.js';
import { authorMpcKit, destination, kitOccupied, type MpcKitRequest, type MpcKitResult } from './kitAuthor.js';
import { writeTar } from './tarStream.js';

export const MPC_SSH_ENV = 'MCP_MPC_SSH';
export const MPC_SSH_OPTS_ENV = 'MCP_MPC_SSH_OPTS';
export const MPC_SSH_CARD_ENV = 'MCP_MPC_SSH_CARD';
const DEFAULT_CARD = '/media/MPCSD';
const NET_SCHEME = 'ssh://';

/** Thrown when the unit cannot be reached or the card is not there. The message is for the user. */
export class NetCardError extends Error {}
/** Nothing answered at the address tried: the unit is off, elsewhere, or has moved. */
class UnreachableError extends NetCardError {}
const UNREACHABLE = /timed out|refused|not resolve|unreachable|no route|not known/i;
/** The value of `MCP_MPC_SSH` that has the unit found, not named. */
export const MPC_SSH_AUTO = 'auto';

export interface RemoteListing {
  /** Folders, relative to the card root, forward slashes. */
  dirs: string[];
  /** Files, relative to the card root. */
  files: string[];
}

export interface RemotePut {
  /** Destination, relative to the card root. */
  rel: string;
  /** The file on this computer. */
  from: string;
}

export interface RemoteCard {
  /** What the user is told this is: `ssh://root@host/media/MPCSD`. */
  readonly label: string;
  /** Everything under `under` down to `depth` levels. A folder that does not exist lists as empty. */
  find(under: string, opts: { depth: number; suffix?: string }): Promise<RemoteListing>;
  read(rel: string): Promise<Buffer>;
  /** sha256 of each file, in the order asked. */
  sha256(rels: readonly string[]): Promise<string[]>;
  /** Send `files`, check each on the card, delete `remove`, then put the files in place in order. */
  put(files: readonly RemotePut[], opts?: { remove?: readonly string[] }): Promise<void>;
}

export interface NetCardConfig {
  /** `user@host`. The host is `auto` when the unit is to be found. */
  target: string;
  /** Find the unit by its network announcement before the first command. */
  find: boolean;
  /** Where the unit mounts its card. */
  card: string;
  /** Extra `-o` options. */
  options: string[];
}

/** The unit named by the environment, or undefined when none is. */
export function resolveNetCard(env: NodeJS.ProcessEnv = process.env): NetCardConfig | undefined {
  const raw = env[MPC_SSH_ENV]?.trim();
  if (raw === undefined || raw === '') return undefined;
  const target = raw.includes('@') ? raw : `root@${raw}`;
  return {
    target,
    find: target.slice(target.indexOf('@') + 1).toLowerCase() === MPC_SSH_AUTO,
    card: (env[MPC_SSH_CARD_ENV]?.trim() || DEFAULT_CARD).replace(/\/+$/, ''),
    options: (env[MPC_SSH_OPTS_ENV] ?? '').split(';').map((o) => o.trim()).filter((o) => o !== ''),
  };
}

export const netCardLabel = (cfg: NetCardConfig): string => `${NET_SCHEME}${cfg.target}${cfg.card}`;
/** True for a storage root that names a card on the network, not a mounted drive. */
export const isNetRoot = (root: string): boolean => root.startsWith(NET_SCHEME);

/** The local folder a network card's files are staged in. It is laid out like the card. */
export function netMirror(label: string): string {
  const dir = join(tmpdir(), 'mcp-midi-control', 'mpc-net', label.slice(NET_SCHEME.length).replace(/[^A-Za-z0-9._-]+/g, '_'));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A card path that stays inside the card: forward slashes, no empty, `.` or `..` part. */
function safeRel(rel: string): string {
  const parts = rel.replace(/\\/g, '/').split('/');
  if (rel === '' || parts.some((p) => p === '' || p === '.' || p === '..') || /[\0\n\r]/.test(rel)) {
    throw new NetCardError(`'${rel}' is not a path inside the MPC card.`);
  }
  return parts.join('/');
}

/** Single-quoted for the unit's shell. */
const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

const NO_CARD = 3;

/** The one MPC among the units that answered. None, or more than one, is an error that says what to do. */
export function pickMpc(units: readonly FoundUnit[]): FoundUnit {
  const mpcs = units.filter(isMpc);
  if (mpcs.length === 1) return mpcs[0];
  if (mpcs.length === 0) {
    throw new NetCardError('No MPC announced itself on this network. It needs to be on, and on the same network as this computer (Wi-Fi or Ethernet).');
  }
  throw new NetCardError(`${mpcs.length} MPCs announced themselves (${mpcs.map((u) => `${u.name.replace(/\s+/g, ' ')} at ${u.host ?? u.address}`).join('; ')}). Set ${MPC_SSH_ENV} to the host name of the one to use.`);
}

/** The unit each configured target was last found as, for the life of the server. */
const remembered = new Map<string, FoundUnit>();

type Feed = Buffer | ((stdin: NodeJS.WritableStream) => Promise<void>);

/** A card on a unit reached with the computer's `ssh`. `find` lists the units announcing themselves. */
export function sshRemote(cfg: NetCardConfig, find: () => Promise<FoundUnit[]> = findUnits): RemoteCard {
  const label = netCardLabel(cfg);
  const user = cfg.target.slice(0, cfg.target.indexOf('@'));
  const pinned = cfg.options.some((o) => /^HostKeyAlias\s*=/i.test(o));
  // Where this unit was last found, so only the first call after a move pays for the search.
  let found: FoundUnit | undefined = remembered.get(cfg.target);
  /** ssh's arguments. A found unit is reached at its address, with its host key filed under its hardware address so a new address is not a new machine. */
  const base = (): string[] => ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', '-o', 'StrictHostKeyChecking=accept-new',
    ...cfg.options.flatMap((o) => ['-o', o]),
    ...(found?.hardware !== undefined && !pinned ? ['-o', `HostKeyAlias=mpc-${found.hardware.replace(/[^0-9A-Za-z]/g, '').toLowerCase()}`] : []),
    found !== undefined ? `${user}@${found.address}` : cfg.target];

  /** Run `command` on the unit, finding it first when asked to, and once more when it does not answer where it was. */
  const run = async (command: string, input: Feed): Promise<Buffer> => {
    if (cfg.find && found === undefined) remembered.set(cfg.target, found = pickMpc(await find()));
    try {
      return await runAt(base(), command, input);
    } catch (e) {
      if (!(e instanceof UnreachableError)) throw e;
      const was = found?.address ?? cfg.target.slice(user.length + 1);
      let unit: FoundUnit;
      try {
        unit = pickMpc(await find());
      } catch (looked) {
        throw new NetCardError(`${e.message} Looked for it on the network: ${(looked as Error).message}`);
      }
      if (unit.address === was) throw e;
      remembered.set(cfg.target, found = unit);
      return runAt(base(), command, input);
    }
  };

  /** Run `command` over ssh with `args`, feeding `input` to it. Resolves with stdout. */
  const runAt = (args: readonly string[], command: string, input: Feed): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const at = args[args.length - 1];
      const child = spawn('ssh', [...args, command], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let feed: Error | undefined;
      child.stdout.on('data', (c: Buffer) => out.push(c));
      child.stderr.on('data', (c: Buffer) => err.push(c));
      child.stdin.on('error', () => { /* the exit code says why */ });
      child.on('error', (e) => reject(new NetCardError(`Could not start ssh (${e.message}). The MPC is reached with this computer's ssh client.`)));
      child.on('close', (code) => {
        const said = Buffer.concat(err).toString().trim();
        if (code === 0 && feed === undefined) return resolve(Buffer.concat(out));
        if (code === NO_CARD) {
          return reject(new NetCardError(`${at} answers, but has no card at ${cfg.card}. In Controller Mode the card belongs to the computer on its USB cable; return the MPC to standalone, or check the card is in.`));
        }
        if (code === 255) {
          const why = said.split('\n').pop() ?? 'no reply';
          const Kind = UNREACHABLE.test(said) ? UnreachableError : NetCardError;
          return reject(new Kind(`The MPC at ${at} does not answer over SSH (${why}). It needs to be on, on this network, with Developer mode's SSH switched on.`));
        }
        reject(new Error(`${label}: ${feed?.message ?? said ?? `exit ${code}`}`.trim()));
      });
      if (Buffer.isBuffer(input)) child.stdin.end(input);
      else input(child.stdin).catch((e: Error) => { feed = e; child.stdin.destroy(); });
    });

  /** Run a script on the unit from inside the card folder. */
  const script = (lines: readonly string[]): Promise<Buffer> =>
    run('sh -s', Buffer.from([`cd ${q(cfg.card)} 2>/dev/null || exit ${NO_CARD}`, ...lines, ''].join('\n'), 'utf8'));

  const sha = async (rels: readonly string[]): Promise<string[]> => {
    if (rels.length === 0) return [];
    const out = (await script(rels.map((r) => `sha256sum < ${q(safeRel(r))} || exit 1`))).toString();
    const sums = out.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((s) => /^[0-9a-f]{64}$/.test(s));
    if (sums.length !== rels.length) throw new Error(`${label}: asked for ${rels.length} checksums, got ${sums.length}`);
    return sums;
  };

  return {
    label,
    async find(under, opts) {
      const dir = q(safeRel(under));
      const name = opts.suffix !== undefined ? ` -iname ${q(`*${opts.suffix}`)}` : '';
      const out = (await script([
        `[ -d ${dir} ] || exit 0`,
        `find ${dir} -mindepth 1 -maxdepth ${opts.depth} -type d`,
        'echo //files',
        `find ${dir} -mindepth 1 -maxdepth ${opts.depth} -type f${name}`,
      ])).toString('utf8').split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l !== '');
      const cut = out.indexOf('//files');
      return cut < 0 ? { dirs: [], files: [] } : { dirs: out.slice(0, cut), files: out.slice(cut + 1) };
    },
    read: (rel) => script([`cat ${q(safeRel(rel))}`]),
    sha256: sha,
    async put(files, opts) {
      const stage = `.mcp-push-${Date.now().toString(36)}`;
      const staged = files.map((f, i) => ({ ...f, rel: safeRel(f.rel), tmp: `${stage}/${i}` }));
      const remove = (opts?.remove ?? []).map(safeRel);
      for (const r of remove) {
        if (!r.includes('/')) throw new NetCardError(`Refusing to delete '${r}': it is a top-level folder of the card.`);
      }
      const drop = (): Promise<Buffer> => script([`rm -rf ${q(stage)}`]);
      try {
        await run(`cd ${q(cfg.card)} 2>/dev/null || exit ${NO_CARD}; tar xf -`, (stdin) =>
          writeTar(stdin as unknown as import('node:stream').Writable, staged.map((f) => ({ name: f.tmp, from: f.from }))));
        const there = await sha(staged.map((f) => f.tmp));
        for (const [i, f] of staged.entries()) {
          if (there[i] !== await sha256File(f.from)) {
            throw new Error(`${f.rel} did not arrive intact on the MPC card (checksum differs). Nothing was put in place.`);
          }
        }
      } catch (e) {
        await drop().catch(() => undefined);
        throw e;
      }
      const parents = [...new Set(staged.map((f) => dirname(f.rel)).filter((d) => d !== '.'))];
      await script([
        'set -e',
        ...remove.map((r) => `rm -rf ${q(r)}`),
        ...parents.map((d) => `mkdir -p ${q(d)}`),
        ...staged.map((f) => `mv -f ${q(f.tmp)} ${q(f.rel)}`),
        `rm -rf ${q(stage)}`,
        'sync',
      ]);
    },
  };
}

/** Every project on a network card. Only names cross the wire; a project file is fetched when it is read. */
export async function netProjects(remote: RemoteCard, mirror: string): Promise<CardProject[]> {
  const listing = await remote.find('Projects', { depth: 3, suffix: '.xpj' });
  const dirs = new Set(listing.dirs);
  const children = (rel: string): { files: string[]; dirs: string[] } | undefined => {
    const here = rel === '' ? 'Projects' : `Projects/${rel}`;
    if (rel !== '' && !dirs.has(here)) return undefined;
    const direct = (paths: readonly string[]): string[] =>
      paths.filter((p) => p.startsWith(`${here}/`) && !p.slice(here.length + 1).includes('/')).map((p) => p.slice(here.length + 1));
    return { files: direct(listing.files), dirs: direct(listing.dirs) };
  };
  return listCardProjects(mirror, 'card', children);
}

/** Fetch one file into the mirror (checked against the card's own checksum) and return its local path. */
export async function netFetch(remote: RemoteCard, mirror: string, rel: string): Promise<{ path: string; sha256: string }> {
  const bytes = await remote.read(rel);
  const [there] = await remote.sha256([rel]);
  if (sha256(bytes) !== there) throw new Error(`${rel} did not arrive intact from the MPC card (checksum differs).`);
  const path = join(mirror, ...rel.split('/'));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return { path, sha256: there };
}

/**
 * Build a kit on a network card. The kit is built in the mirror by the same
 * code a mounted card gets, then sent: samples and track file in one step, the
 * kit it replaces (already copied to the backup folder) deleted in that step.
 * A sample the unit already holds byte for byte crosses the network in neither
 * direction, so rewriting a kit to change its settings sends only the track file.
 */
export async function netAuthorKit(remote: RemoteCard, mirror: string, req: Omit<MpcKitRequest, 'root'>): Promise<MpcKitResult> {
  const name = req.name.trim();
  const { dir, rel } = destination(mirror, req.location);
  const dataName = `${name}${TRACK_DATA_SUFFIX}`;
  const tracks = [TRACK_FILE_EXT.drum, TRACK_FILE_EXT.keygroup].map((ext) => `${name}${ext}`);

  // The mirror starts without this kit, whatever an earlier call left there.
  for (const t of tracks) rmSync(join(dir, t), { force: true });
  rmSync(join(dir, dataName), { recursive: true, force: true });

  const here = await remote.find(rel, { depth: 1 });
  const heldTracks = tracks.map((t) => `${rel}/${t}`).filter((p) => here.files.includes(p));
  const hasData = here.dirs.includes(`${rel}/${dataName}`);
  const occupied = heldTracks.length > 0 || hasData;
  if (occupied && req.confirmOverwrite !== true) throw kitOccupied(rel, name);
  /** The unit's checksum of each sample the kit being replaced holds, by card path. */
  const heldSums = new Map<string, string>();
  let heldDirs: string[] = [];
  if (occupied && req.dryRun !== true) {
    // Bring the kit being replaced here, so it is backed up like any other. A sample this computer
    // already has (same checksum as the unit's) is copied from the source folder, not fetched.
    const data = hasData ? await remote.find(`${rel}/${dataName}`, { depth: 1 }) : { dirs: [], files: [] };
    heldDirs = data.dirs;
    const sums = await remote.sha256(data.files);
    data.files.forEach((f, i) => heldSums.set(f, sums[i]));
    const local = new Map<string, string>();
    if (data.files.length > 0) {
      for (const f of readdirSync(req.folder)) {
        const path = join(req.folder, f);
        if (statSync(path).isFile()) local.set(await sha256File(path), path);
      }
    }
    for (const f of heldTracks) await netFetch(remote, mirror, f);
    for (const f of data.files) {
      const have = local.get(heldSums.get(f)!);
      if (have === undefined) { await netFetch(remote, mirror, f); continue; }
      const to = join(mirror, ...f.split('/'));
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(have, to);
    }
  }

  const result = await authorMpcKit({ ...req, root: mirror });
  if (result.dryRun) return result;

  const dataDir = join(dir, dataName);
  const samples = readdirSync(dataDir).filter((f) => statSync(join(dataDir, f)).isFile()).sort();
  try {
    // A sample the unit already holds under this name with these bytes stays where it is.
    const send: string[] = [];
    for (const f of samples) {
      const there = heldSums.get(`${rel}/${dataName}/${f}`);
      if (there === undefined || there !== await sha256File(join(dataDir, f))) send.push(f);
    }
    const kept = new Set(samples.map((f) => `${rel}/${dataName}/${f}`));
    await remote.put(
      [
        ...send.map((f) => ({ rel: `${rel}/${dataName}/${f}`, from: join(dataDir, f) })),
        { rel: result.file, from: join(mirror, ...result.file.split('/')) },
      ],
      // The old track file, and whatever the old kit held that the new one does not.
      { remove: [...heldTracks, ...[...heldSums.keys()].filter((f) => !kept.has(f)), ...heldDirs] },
    );
    if (send.length < samples.length) result.samplesKept = samples.length - send.length;
  } finally {
    for (const t of tracks) rmSync(join(dir, t), { force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
  return result;
}
