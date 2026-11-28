/**
 * Dispatcher: sample upload (`upload_sample`, one file or a folder).
 *
 * Resolves the file/folder arguments at the dispatch boundary (read WAV bytes,
 * discover + curate a folder into the device's 64 sample slots), then delegates
 * the wire work to the descriptor's `writer.uploadSample` / `writer.uploadKit`.
 * A device without sample memory gets a clean capability_not_supported.
 *
 * `upload_kit` and `upload_project` were separate tools until the transfer-verb
 * consolidation: a folder of samples is `upload_sample({folder})`, and a
 * device-native project file restored verbatim is `import_preset` (see
 * `executeRestorePreset`), the verb every other byte-exact backup goes back
 * through.
 *
 * Slot numbering: tools and these args use the device-facing 1..64; the wire is
 * 0..63. We convert ONCE here (slot - 1) so everything below the dispatcher is
 * wire-indexed and everything above is device-facing.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

import { requireDevice, toWirePack, withEndpoint } from './core.js';
import {
  DispatchError,
  type KitAuthorResult,
  type KitPadAssignment,
  type KitUploadItem,
  type KitUploadOutcome,
  type SampleUploadOutcome,
} from '../types.js';

export interface UploadSampleArgs {
  port: string;
  /** Path to a WAV file. Exactly one of `file` / `folder`. */
  file?: string;
  /** A folder of WAVs for a batch into consecutive slots (`slot` = the first). */
  folder?: string;
  /** With `folder`: keep only files carrying this token (e.g. "k1" matches `NN_k1_role.wav`). */
  kit?: string;
  /**
   * Device sample slot, 1..64 (Circuit Tracks — required, overwrites that slot).
   * Omit for append-only pools (SPD-SX wave pool — the wave lands at the next
   * free index, reported in the result).
   */
  slot?: number;
  /** Optional name shown on the device; defaults to the file's basename. */
  name?: string;
  /**
   * Destination microSD pack, 1-BASED as the device numbers it ("Pack 5" = 5).
   * Circuit Tracks only; default 1. Write the SAME pack the project targets, or
   * the project's drum bindings resolve against a different pool. Converted to
   * the wire index at `openCtx`; see `DispatchCtx.pack`. A nonzero-pack sample
   * write is hardware-confirmed (2026-07-27).
   */
  pack?: number;
  /** Overwrite gate: true to write a slot that may hold a sample (see SAFE-EDIT-WORKFLOW.md). */
  confirm_overwrite?: boolean;
}

const isWav = (f: string) => extname(f).toLowerCase() === '.wav';

/**
 * Numeric-aware sort so `2_x.wav` precedes `10_x.wav`. This IS the order a folder upload maps files
 * onto consecutive slots, so anything that pre-flights a kit folder offline must sort with this exact
 * comparator rather than a lookalike.
 */
export function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function readWav(path: string): Uint8Array {
  try {
    return new Uint8Array(readFileSync(path));
  } catch (err) {
    throw new DispatchError('bad_location', '(sample upload)', `Could not read WAV '${path}': ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function executeUploadSample(args: UploadSampleArgs): Promise<SampleUploadOutcome | KitUploadOutcome> {
  const descriptor = requireDevice(args.port);
  if (!descriptor.writer.uploadSample) {
    throw new DispatchError('capability_not_supported', descriptor.display_name,
      `${descriptor.display_name} has no sample memory; upload_sample is a Circuit Tracks-family capability.`);
  }
  // slot is device-dependent: required + range-checked for slot-addressed pools
  // (Circuit 1..64), omitted for append-only pools (SPD-SX). Validate only when
  // given; the writer enforces its own required/append rule.
  if (args.slot !== undefined && (!Number.isInteger(args.slot) || args.slot < 1 || args.slot > 64)) {
    throw new DispatchError('bad_location', descriptor.display_name, `slot, when given, must be 1..64 (device numbering), got ${args.slot}.`);
  }
  if (args.folder !== undefined) {
    if (args.file !== undefined) {
      throw new DispatchError('bad_location', descriptor.display_name, 'Pass `file` (one sample) or `folder` (a batch), not both.');
    }
    return uploadSampleFolder(descriptor, { ...args, folder: args.folder });
  }
  if (args.file === undefined) {
    throw new DispatchError('bad_location', descriptor.display_name, 'upload_sample needs `file` (one .wav) or `folder` (a folder of .wav files).');
  }
  if (!isWav(args.file)) {
    throw new DispatchError('bad_location', descriptor.display_name, `'${args.file}' is not a .wav file.`);
  }
  const file = args.file;
  const wav = readWav(file);
  const filename = args.name ?? basename(file);
  // Local so TS narrowing survives the withEndpoint closure.
  const uploadSample = descriptor.writer.uploadSample;
  // Convert the device-facing 1-based slot to the wire 0-based index here (once),
  // or pass undefined through for append-only pools.
  const wireSlot = args.slot === undefined ? undefined : args.slot - 1;
  // Phase B: the whole transfer is one exclusive visit to the device.
  return withEndpoint(descriptor,
    (ctx) => uploadSample(ctx, wav, wireSlot, filename, { confirmOverwrite: args.confirm_overwrite }),
    { pack: toWirePack(args.pack), opName: 'upload_sample' });
}

export interface AuthorKitArgs {
  port: string;
  /** Kit location to write (device-facing numbering, e.g. 1..100 on SPD-SX). */
  location: number | string;
  /** Kit name. Required in BUILD mode (omitted/ignored in set_notes patch mode). */
  name?: string;
  /** Per-pad assignment in pad order: a wave index, a wave name, or -1 / 'empty'. Required in BUILD mode unless `folder` is given. */
  pads?: readonly KitPadAssignment[];
  /** A folder of WAVs on this computer to build the kit from (a device whose kit carries its own samples). */
  folder?: string;
  /** Release time in seconds (a sampled instrument built from `folder`). */
  release?: number;
  /**
   * PATCH mode: set per-pad notes on the EXISTING kit non-destructively (only the
   * notes change; waves/levels/FX are preserved). Map of pad number (1-based,
   * as a string key) -> MIDI note 0..127. Mutually exclusive with name/pads.
   */
  set_notes?: Record<string, number>;
  /** Overwrite gate: true to overwrite an occupied kit (backs the prior one up first). */
  confirm_overwrite?: boolean;
  /** Build + validate the kit and report it, but do not write. */
  dry_run?: boolean;
}

export async function executeAuthorKit(args: AuthorKitArgs): Promise<KitAuthorResult & { device: string }> {
  const descriptor = requireDevice(args.port);
  const patchMode = args.set_notes !== undefined && Object.keys(args.set_notes).length > 0;

  // PATCH mode: non-destructive per-pad note edit on an existing kit.
  if (patchMode) {
    if (args.pads !== undefined || args.name !== undefined) {
      throw new DispatchError('bad_request', descriptor.display_name,
        'author_kit: pass EITHER name+pads (build a kit) OR set_notes (patch notes on an existing kit), not both.');
    }
    if (!descriptor.writer.editPadNotes) {
      throw new DispatchError('capability_not_supported', descriptor.display_name,
        `${descriptor.display_name} cannot edit pad notes; set_notes is a sampler-family capability (e.g. Roland SPD-SX).`);
    }
    const editPadNotes = descriptor.writer.editPadNotes;
    const notes: Record<number, number> = {};
    for (const [k, v] of Object.entries(args.set_notes!)) {
      const pad = Number(k);
      if (!Number.isInteger(pad)) {
        throw new DispatchError('bad_request', descriptor.display_name, `author_kit set_notes: pad key '${k}' is not an integer pad number.`);
      }
      notes[pad] = v;
    }
    // Phase B: exclusive per-endpoint visit (storage endpoints share the lock,
    // so the read-modify-write on the kit file cannot race another op).
    const result = await withEndpoint(descriptor,
      (ctx) => editPadNotes(ctx, args.location, notes, { dryRun: args.dry_run }),
      { opName: 'author_kit' });
    return { ...result, device: descriptor.display_name };
  }

  // BUILD mode: author a kit from a pad list.
  if (!descriptor.writer.authorKit) {
    throw new DispatchError('capability_not_supported', descriptor.display_name,
      `${descriptor.display_name} has no kit format; author_kit is a sampler-family capability (e.g. Roland SPD-SX).`);
  }
  if (args.name === undefined || (args.pads === undefined && args.folder === undefined)) {
    throw new DispatchError('bad_request', descriptor.display_name,
      'author_kit: building a kit needs a name and pads, or a name and a folder of WAVs (or pass set_notes to patch notes on an existing kit instead).');
  }
  // Locals so TS narrowing (the guards above) survives the closure below.
  const authorKit = descriptor.writer.authorKit;
  const kitName = args.name;
  const pads = args.pads ?? [];
  // Phase B: back-up-then-write is one atomic visit (the design's worked
  // scenario: nothing slips in between the backup and the kit write).
  const result = await withEndpoint(descriptor,
    (ctx) => authorKit(ctx, args.location, kitName, pads, {
      confirmOverwrite: args.confirm_overwrite,
      dryRun: args.dry_run,
      ...(args.folder !== undefined ? { folder: args.folder } : {}),
      ...(args.release !== undefined ? { release: args.release } : {}),
    }),
    { opName: 'author_kit' });
  return { ...result, device: descriptor.display_name };
}

/**
 * A folder of WAVs into consecutive slots, starting at `slot` (default 1).
 *
 * A device with a batch path (`writer.uploadKit`: the Circuit Tracks sends the
 * whole folder in ONE sample-directory session, all-or-nothing) gets one call.
 * A device without one gets its single-sample path once per file, in order,
 * stopping at the first failure; samples sent before the failure stay.
 */
async function uploadSampleFolder(
  descriptor: ReturnType<typeof requireDevice>,
  args: UploadSampleArgs & { folder: string },
): Promise<KitUploadOutcome> {
  const startSlot = args.slot ?? 1;
  let entries: string[];
  try {
    entries = readdirSync(args.folder).filter((f) => isWav(f) && statSync(join(args.folder, f)).isFile());
  } catch (err) {
    throw new DispatchError('bad_location', descriptor.display_name, `Could not read folder '${args.folder}': ${err instanceof Error ? err.message : String(err)}`);
  }
  if (args.kit) {
    // Match the kit token as a delimited segment so "k1" doesn't catch "k10".
    const re = new RegExp(`(^|[_\\-])${args.kit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([_\\-]|\\.)`, 'i');
    entries = entries.filter((f) => re.test(f));
  }
  entries.sort(naturalCompare);
  if (entries.length === 0) {
    throw new DispatchError('bad_location', descriptor.display_name,
      `No WAV files${args.kit ? ` matching kit '${args.kit}'` : ''} in '${args.folder}'.`);
  }

  const uploadKit = descriptor.writer.uploadKit;
  if (uploadKit === undefined) {
    // No batch path: one single-sample call per file. An append-only pool
    // (SPD-SX) takes no slot; a slot-addressed one counts up from the first.
    const uploaded: KitUploadOutcome['uploaded'] = [];
    for (let i = 0; i < entries.length; i++) {
      const f = entries[i];
      const stopped = (slot: number, error: string): KitUploadOutcome => ({
        ok: false, uploaded, failed: { slot, filename: f, error },
        info: `Uploaded ${uploaded.length} of ${entries.length} sample(s), then stopped.`,
        warning: `${f} failed (${error}); the ${uploaded.length} sample(s) before it were written and stay.`,
      });
      try {
        const one = await executeUploadSample({
          port: args.port, file: join(args.folder, f), pack: args.pack, confirm_overwrite: args.confirm_overwrite,
          ...(args.slot !== undefined ? { slot: args.slot + i } : {}),
        }) as SampleUploadOutcome;
        if (!one.ok) return stopped(one.slot, one.warning ?? 'upload failed');
        uploaded.push({ slot: one.slot, filename: one.filename, converted: one.converted });
      } catch (err) {
        if (uploaded.length === 0) throw err;
        return stopped(-1, err instanceof Error ? err.message : String(err));
      }
    }
    return { ok: true, uploaded, info: `Uploaded ${uploaded.length} sample(s) from '${args.folder}'.` };
  }

  // Curate to the 64-slot ceiling; never silently truncate.
  const capacity = 64 - (startSlot - 1);
  const dropped = entries.length > capacity ? entries.slice(capacity) : [];
  const kept = entries.slice(0, capacity);

  const items: KitUploadItem[] = kept.map((f, i) => ({
    wav: readWav(join(args.folder, f)),
    slot: (startSlot - 1) + i, // wire-indexed
    filename: f,
  }));

  // Phase B: the whole multi-slot transfer is one exclusive visit.
  const result = await withEndpoint(descriptor,
    (ctx) => uploadKit(ctx, items, { confirmOverwrite: args.confirm_overwrite }),
    { pack: toWirePack(args.pack), opName: 'upload_sample' });
  if (dropped.length > 0) {
    const note = ` ${dropped.length} file(s) did not fit in the 64 slots and were SKIPPED: ${dropped.slice(0, 6).join(', ')}${dropped.length > 6 ? ', …' : ''}.`;
    result.warning = (result.warning ?? '') + note;
    result.info += note;
  }
  return result;
}

