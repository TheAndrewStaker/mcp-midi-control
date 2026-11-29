/**
 * Build a kit or a keygroup instrument on an MPC volume from a folder of WAVs.
 *
 * Owns: the file side of `author_kit` on the MPC. Reads the folder, decides
 * whether it is a drum kit or a keygroup, builds the track file through the
 * codec, and writes `<name>.xtd` / `<name>.xty` with its `<name>_[TrackData]`
 * folder of samples into a folder on the card.
 *
 * What it is: a folder whose every WAV is named `<prefix>_<nnn>_v<k>[_rr<j>]`
 * (one prefix) is a KEYGROUP, unless pads are asked for by name; anything else
 * is a DRUM kit.
 *
 * Writing order: samples first (each copy re-read and compared with its
 * source), then the track file under a temporary name, renamed last. The MPC
 * lists a kit by its track file, so a kit that is only half copied never shows.
 * An existing kit of the same name is refused, or, when the caller allows the
 * overwrite, copied to the backup folder first.
 *
 * The samples are copied as they are. The MPC plays WAV at any rate and depth
 * it supports; nothing here converts audio.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve, sep } from 'node:path';

import { sha256File, snapshotTree, treeBackupStamp } from '@mcp-midi-control/core/storage/treeBackup.js';

import { drumPadsFromSamples, type DrumPadRequest } from '../codec/drumLayout.js';
import { drumTrackFile } from '../codec/drumTrack.js';
import { keygroupsFromSamples, parseSampleName, type KeygroupMode, type SampleFile } from '../codec/keygroupLayout.js';
import { levelClass, stockRelease } from '../codec/keygroupFamily.js';
import { headSeconds, LEVEL_RATE, planLevel, TARGET_LUFS, VELOCITY_DROP_DB, type LevelPlan, type LevelProgram, type SampleHead } from '../codec/keygroupLevel.js';
import { octaveGap, soundingNote, type PitchReading } from '../codec/samplePitch.js';
import { readWavHead } from '../codec/wavAudio.js';
import { envKnob, keygroupTrackFile } from '../codec/keygroupTrack.js';
import { parseTrackFile, serializeTrackFile, TRACK_DATA_SUFFIX, TRACK_FILE_EXT, trackFileText } from '../codec/trackFile.js';
import { readWavInfo, type WavInfo } from '../codec/wavInfo.js';
import { DRUM_HEAD_S, hitLevel, planDrumLevel, type DrumLevelPlan, type PadReading } from '../codec/drumLevel.js';

export type MpcKitKind = 'drum' | 'keygroup';

export interface MpcKitRequest {
  /** The mounted MPC volume (the folder that holds `Projects` and `Expansions`). */
  root: string;
  /** Folder on that volume to write into, forward slashes (`Expansions/My Pack`). */
  location: string;
  name: string;
  /** Folder of WAV files on this computer. */
  folder: string;
  /** Drum pads asked for by name, in pad order. Absent or empty: the folder decides. */
  pads?: readonly DrumPadRequest[];
  /** Keygroup amp release in seconds: how long a note rings on after the key is let go. Default: Akai's stock median for the instrument family the name carries. */
  release?: number;
  confirmOverwrite?: boolean;
  dryRun?: boolean;
  /** Where the kit being replaced is copied first. */
  backupRoot: string;
}

export interface MpcKitResult {
  kind: MpcKitKind;
  /** The track file, relative to the volume, forward slashes. */
  file: string;
  /** Pads (drum) or keygroups that hold a sample. */
  assigned: number;
  /** Samples the kit loads. */
  samples: number;
  /** Size of the track file. */
  bytes: number;
  /** Size of the samples. */
  sampleBytes: number;
  dryRun: boolean;
  /** Samples in the folder the kit does not use, with the reason. */
  skipped: string[];
  /** Folder the replaced kit was copied to. */
  backedUp?: string;
  /** Over the network: samples the unit already held byte for byte, so they were not sent again. */
  samplesKept?: number;
  /** How a keygroup's takes became layers. */
  mode?: KeygroupMode;
  /** A keygroup's amp release, seconds. */
  release?: number;
  /** Where that release comes from. */
  releaseBasis?: string;
  /** A keygroup's loudness, set to the standard official MPC instruments read at. */
  level?: LevelPlan & { targetLufs: number; velocityDropDb: number };
  /** A drum kit's loudness, set to the standard Akai's own kits read at. */
  drumLevel?: Omit<DrumLevelPlan, 'padVolumes' | 'roleMoves'> & { padsMoved: number; padsTrimmed: number };
  /** Why a kit was not leveled. */
  levelSkipped?: string;
  /** A keygroup whose samples all sound whole octaves away from their file numbers. */
  pitchGap?: { octaves: number; named: number; sounding: number };
  /** One line per distinct audio format among the samples. */
  formats: string[];
}

/** Thrown for a request the caller can fix; `kind` picks the dispatch error. */
export class MpcKitError extends Error {
  constructor(readonly kind: 'bad_request' | 'bad_location' | 'occupied', message: string) {
    super(message);
  }
}

const WAV_PCM = 1;
const WAV_FLOAT = 3;
const FORBIDDEN = /[\\/:*?"<>|]/;

interface SourceWav extends SampleFile { path: string; info: WavInfo; file: string }

function readFolder(folder: string): SourceWav[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch (e) {
    throw new MpcKitError('bad_request', `Could not read the folder '${folder}': ${(e as Error).message}`);
  }
  const out: SourceWav[] = [];
  const seen = new Map<string, string>();
  for (const file of names.sort()) {
    if (extname(file).toLowerCase() !== '.wav') continue;
    const path = join(folder, file);
    if (!statSync(path).isFile()) continue;
    const name = basename(file, extname(file));
    const twin = seen.get(name.toLowerCase());
    if (twin !== undefined) throw new MpcKitError('bad_request', `'${twin}' and '${file}' differ only in case; the MPC's card cannot hold both.`);
    seen.set(name.toLowerCase(), file);
    let info: WavInfo;
    try {
      info = readWavInfo(path);
    } catch (e) {
      throw new MpcKitError('bad_request', `${file}: ${(e as Error).message}.`);
    }
    if (info.format !== WAV_PCM && info.format !== WAV_FLOAT) {
      throw new MpcKitError('bad_request', `${file}: it is a compressed WAV (format ${info.format}); the MPC needs PCM or float.`);
    }
    if (info.frames < 1) throw new MpcKitError('bad_request', `${file}: it holds no audio.`);
    out.push({ name, file, path, frames: info.frames, info });
  }
  if (out.length === 0) throw new MpcKitError('bad_request', `The folder '${folder}' holds no .wav files.`);
  return out;
}

/** A folder is a keygroup when every WAV follows the multisample convention under one prefix. */
function isKeygroupFolder(wavs: readonly SourceWav[]): boolean {
  const prefixes = new Set<string>();
  for (const w of wavs) {
    const p = parseSampleName(w.name);
    if (p === undefined) return false;
    prefixes.add(p.prefix.toLowerCase());
  }
  return prefixes.size === 1;
}

/**
 * Velocity layers or cycled takes, from what the names hold. A set with both gets velocity layers (take 1
 * of each): measured on a One G2 (3.10.1), a keygroup that cycles ignores its layers' velocity bands, so
 * cycling every take played a soft take at velocity 100 and a louder one at 64.
 */
function keygroupMode(wavs: readonly SourceWav[]): KeygroupMode {
  const perNote = new Map<number, { velocities: Set<number>; takes: number }>();
  for (const w of wavs) {
    const p = parseSampleName(w.name)!;
    const n = perNote.get(p.note) ?? { velocities: new Set<number>(), takes: 0 };
    n.velocities.add(p.velocity);
    n.takes++;
    perNote.set(p.note, n);
  }
  const notes = [...perNote.values()];
  const layered = notes.some((n) => n.velocities.size > 1);
  const cycled = notes.some((n) => n.takes > n.velocities.size);
  if (!cycled) return 'velocity';
  if (!layered) return 'cycle';
  return 'velocity';
}

const PITCH_SAMPLES = 7;

/** Reads up to seven samples across the range (loudest layer, first take) and reports a whole-octave gap most of them share. */
function keygroupPitchGap(wavs: readonly SourceWav[]): MpcKitResult['pitchGap'] {
  const byNote = new Map<number, { velocity: number; take: number; path: string }>();
  for (const w of wavs) {
    const p = parseSampleName(w.name);
    if (p === undefined) continue;
    const held = byNote.get(p.note);
    if (held === undefined || p.velocity > held.velocity || (p.velocity === held.velocity && p.roundRobin < held.take)) {
      byNote.set(p.note, { velocity: p.velocity, take: p.roundRobin, path: w.path });
    }
  }
  const notes = [...byNote.keys()].sort((a, b) => a - b);
  const picks = [...new Set(Array.from({ length: PITCH_SAMPLES }, (_x, i) => notes[Math.floor((i * (notes.length - 1)) / (PITCH_SAMPLES - 1))]))];
  const readings: PitchReading[] = [];
  for (const named of picks) {
    let sounding: number | undefined;
    try {
      const [l, r] = readWavHead(byNote.get(named)!.path, 0.85, LEVEL_RATE);
      sounding = soundingNote(l.map((v, i) => (v + r[i]) / 2), LEVEL_RATE);
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
    }
    if (sounding !== undefined) readings.push({ named, sounding });
  }
  const octaves = octaveGap(readings);
  if (octaves === undefined) return undefined;
  const example = readings.find((r) => Math.abs(r.sounding - r.named - octaves * 12) <= 0.5)!;
  return { octaves, named: example.named, sounding: Math.round(example.sounding) };
}

/** Where on the volume a kit goes: the absolute folder under `root`, and the same path relative to it. */
export function destination(root: string, location: string): { dir: string; rel: string } {
  const parts = location.replace(/\\/g, '/').split('/').map((p) => p.trim()).filter((p) => p !== '');
  if (parts.length === 0) throw new MpcKitError('bad_location', 'Name the folder on the MPC volume to write into, for example "Expansions/My Pack".');
  for (const p of parts) {
    if (p === '.' || p === '..' || FORBIDDEN.test(p)) throw new MpcKitError('bad_location', `'${location}' is not a folder path inside the MPC volume.`);
  }
  const dir = resolve(root, ...parts);
  // A drive root resolves with its separator already on the end (D:\), a folder without.
  const base = resolve(root);
  if (!(dir + sep).startsWith(base.endsWith(sep) ? base : base + sep)) throw new MpcKitError('bad_location', `'${location}' is outside the MPC volume.`);
  return { dir, rel: parts.join('/') };
}

/** The refusal for a kit name that is already taken. */
export function kitOccupied(rel: string, name: string): MpcKitError {
  return new MpcKitError('occupied', `${rel}/${name} already exists on the MPC volume. Nothing was written. Pick another name, or pass confirm_overwrite when the user asked to replace it (it is copied to the backup folder first).`);
}

const formatLine = (i: WavInfo): string => `${i.sampleRate} Hz, ${i.bitsPerSample}-bit${i.format === WAV_FLOAT ? ' float' : ''}, ${i.channels === 1 ? 'mono' : i.channels === 2 ? 'stereo' : `${i.channels} channels`}`;

/** Build the kit and, unless this is a dry run, write it. */
export async function authorMpcKit(req: MpcKitRequest): Promise<MpcKitResult> {
  const name = req.name.trim();
  if (name === '' || FORBIDDEN.test(name)) throw new MpcKitError('bad_request', `'${req.name}' cannot be a file name on the MPC (no \\ / : * ? " < > |).`);
  const { dir, rel } = destination(req.root, req.location);
  const wavs = readFolder(req.folder);
  const asked = req.pads !== undefined && req.pads.length > 0;
  const kind: MpcKitKind = !asked && isKeygroupFolder(wavs) ? 'keygroup' : 'drum';

  let built: { track: Parameters<typeof serializeTrackFile>[0]; samples: { name: string; path: string }[] };
  let assigned: number;
  let skipped: string[];
  let mode: KeygroupMode | undefined;
  let level: MpcKitResult['level'];
  let drumLevel: MpcKitResult['drumLevel'];
  let levelSkipped: string | undefined;
  let pitchGap: MpcKitResult['pitchGap'];
  const stock = stockRelease(name);
  const release = req.release ?? stock.release;
  if (!(release >= 0.001 && release <= 30)) throw new MpcKitError('bad_request', `release ${req.release} is not a time the MPC holds (0.001 to 30 seconds).`);
  if (req.release !== undefined && kind !== 'keygroup') {
    throw new MpcKitError('bad_request', 'release applies to a keygroup; a drum pad plays its whole sample. Leave it out for a drum kit.');
  }
  try {
    if (kind === 'keygroup') {
      mode = keygroupMode(wavs);
      const layout = keygroupsFromSamples(wavs, { mode });
      const spec = { name, keygroups: layout.keygroups, release: envKnob(release) };
      built = keygroupTrackFile(spec);
      // Level it: measure the reference phrase from its own samples, then build again with the volume and
      // velocity response that put it where official MPC instruments sit.
      const cls = levelClass(name);
      const velocityDropDb = cls.piano ? VELOCITY_DROP_DB.piano : VELOCITY_DROP_DB.other;
      const paths = new Map(built.samples.map((s) => [s.path.toLowerCase(), wavs.find((w) => w.name === s.name)!.path]));
      const heads = new Map<string, SampleHead>();
      let seconds = 1.76;
      const head = (file: string): SampleHead => {
        const key = file.toLowerCase();
        let h = heads.get(key);
        if (h === undefined) {
          const path = paths.get(key);
          if (path === undefined) throw new RangeError(`sample ${file} is not in the folder`);
          h = readWavHead(path, seconds, LEVEL_RATE);
          heads.set(key, h);
        }
        return h;
      };
      try {
        const text = trackFileText(built.track);
        const program = (JSON.parse(text.slice(text.indexOf('{'))) as { data: { program: LevelProgram } }).data.program;
        seconds = headSeconds(program);
        const plan = planLevel(program, head, { role: cls.role, velocityDropDb });
        level = { ...plan, targetLufs: TARGET_LUFS[cls.role], velocityDropDb };
        built = keygroupTrackFile({ ...spec, volume: plan.volume, velocitySensitivity: plan.velocitySensitivity });
      } catch (e) {
        if (!(e instanceof RangeError || e instanceof SyntaxError)) throw e;
        levelSkipped = (e as Error).message;
      }
      pitchGap = keygroupPitchGap(wavs);
      assigned = layout.keygroups.length;
      skipped = layout.skipped.map((s) => `${s}: not named <prefix>_<nnn>_v<k>[_rr<j>]`);
    } else {
      const layout = drumPadsFromSamples(wavs, asked ? req.pads : undefined);
      built = drumTrackFile(name, layout.pads);
      // Level it: read every pad's hardest hit from its own samples, then build again with the program and
      // pad volumes that put the kit where Akai's own kits sit.
      try {
        const byName = new Map(wavs.map((w) => [w.name, w]));
        const readings: PadReading[] = [];
        for (const [pad, spec] of layout.pads) {
          const layers = spec.layers ?? [];
          const together = (spec.zonePlay ?? 1) === 1;
          const sounding = together ? layers.filter((l) => (l.velocity?.[1] ?? 127) >= 127) : layers;
          if (sounding.length === 0) continue;
          const parts = sounding.map((l) => {
            const w = byName.get(l.sample)!;
            return { audio: readWavHead(w.path, DRUM_HEAD_S, w.info.sampleRate), rate: w.info.sampleRate, gain: l.volume ?? 1 };
          });
          readings.push({ pad, ...(spec.role !== undefined ? { role: spec.role } : {}), ...hitLevel(parts, together) });
        }
        const plan = planDrumLevel(readings);
        const leveled = new Map([...layout.pads].map(([pad, spec]) => [pad, plan.padVolumes.has(pad) ? { ...spec, volume: plan.padVolumes.get(pad)! } : spec]));
        built = drumTrackFile(name, leveled, { volume: plan.volume });
        const { padVolumes, roleMoves, ...rest } = plan;
        drumLevel = { ...rest, padsMoved: roleMoves.size, padsTrimmed: padVolumes.size - [...roleMoves.keys()].filter((p) => padVolumes.has(p)).length };
      } catch (e) {
        if (!(e instanceof RangeError || e instanceof SyntaxError)) throw e;
        levelSkipped = (e as Error).message;
      }
      assigned = [...layout.pads.values()].filter((p) => (p.layers?.length ?? 0) > 0).length;
      skipped = layout.skipped;
    }
  } catch (e) {
    if (e instanceof RangeError) throw new MpcKitError('bad_request', `${e.message}.`);
    throw e;
  }
  if (kind === 'keygroup') {
    const used = new Set(built.samples.map((s) => s.name));
    for (const w of wavs) if (!used.has(w.name) && !skipped.some((s) => s.startsWith(`${w.name}:`))) skipped.push(`${w.name}: a take the ${mode} layout does not use`);
  }

  const bytes = serializeTrackFile(built.track);
  const byName = new Map(wavs.map((w) => [w.name, w]));
  const copies = built.samples.map((s) => ({ from: byName.get(s.name)!.path, file: s.path, size: statSync(byName.get(s.name)!.path).size }));
  const trackFile = `${name}${TRACK_FILE_EXT[kind]}`;
  const dataDir = join(dir, `${name}${TRACK_DATA_SUFFIX}`);
  const result: MpcKitResult = {
    kind,
    file: `${rel}/${trackFile}`,
    assigned,
    samples: copies.length,
    bytes: bytes.length,
    sampleBytes: copies.reduce((a, c) => a + c.size, 0),
    dryRun: req.dryRun === true,
    skipped,
    ...(mode !== undefined ? { mode, release, releaseBasis: req.release !== undefined ? 'as asked' : stock.basis } : {}),
    ...(level !== undefined ? { level } : {}),
    ...(drumLevel !== undefined ? { drumLevel } : {}),
    ...(levelSkipped !== undefined ? { levelSkipped } : {}),
    ...(pitchGap !== undefined ? { pitchGap } : {}),
    formats: [...new Set(wavs.filter((w) => copies.some((c) => c.from === w.path)).map((w) => formatLine(w.info)))],
  };

  // Either kind of track file under this name is the same kit to the user.
  const existing = [TRACK_FILE_EXT.drum, TRACK_FILE_EXT.keygroup].map((ext) => join(dir, `${name}${ext}`)).filter((p) => existsSync(p));
  const occupied = existing.length > 0 || existsSync(dataDir);
  if (occupied && req.confirmOverwrite !== true) {
    throw kitOccupied(rel, name);
  }
  if (req.dryRun === true) return result;

  if (occupied) {
    const held = [...existing, ...(existsSync(dataDir) ? readdirSync(dataDir).map((f) => join(dataDir, f)).filter((p) => statSync(p).isFile()) : [])];
    const key = `Kits/${rel}/${name}`;
    let stamp = treeBackupStamp();
    for (let n = 2; existsSync(join(req.backupRoot, ...key.split('/'), stamp)); n++) stamp = `${treeBackupStamp()} (${n})`;
    await snapshotTree({ key, name, base: dir, files: held }, req.backupRoot, stamp);
    result.backedUp = join(req.backupRoot, ...key.split('/'), stamp);
    for (const p of existing) rmSync(p);
    rmSync(dataDir, { recursive: true, force: true });
  }

  mkdirSync(dataDir, { recursive: true });
  for (const c of copies) {
    const to = join(dataDir, c.file);
    copyFileSync(c.from, to);
    if (await sha256File(c.from) !== await sha256File(to)) {
      throw new Error(`The copy of ${c.file} on the MPC volume does not match its source. The kit's track file was not written, so the MPC does not list it; its sample folder is incomplete.`);
    }
  }
  const final = join(dir, trackFile);
  const part = `${final}.partial`;
  writeFileSync(part, bytes);
  try {
    if (!readFileSync(part).equals(bytes)) throw new Error('it does not read back as written');
    parseTrackFile(readFileSync(part));
  } catch (e) {
    rmSync(part, { force: true });
    throw new Error(`${trackFile} did not verify on the MPC volume (${(e as Error).message}). It was not put in place, so the MPC does not list the kit.`);
  }
  renameSync(part, final);
  return result;
}
