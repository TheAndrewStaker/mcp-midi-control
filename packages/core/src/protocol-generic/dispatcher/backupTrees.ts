/**
 * `backup_device` for a storage device whose stored unit is a FOLDER (an MPC
 * project). Owns: resolving the history root, quoting the copy before it
 * starts, running it, and the receipt. The copying itself is
 * `core/storage/treeBackup.ts`; which files make up a unit is the device's
 * `reader.listBackupTrees`.
 *
 * Differences from the byte-dump sweep in `backupSweep.ts`, all of which follow
 * from the unit being large and slow to move:
 *
 *   - Only CHANGED units are copied, so a routine run is seconds, not the
 *     whole card again.
 *   - The quote is by BYTES, not by unit count: one project can be 300 MB and
 *     the next 300 KB.
 *   - There is no per-call unit ceiling. Checking an unchanged unit costs a
 *     few stat calls, so "back up the card" is one call however many projects
 *     it holds; the duration gate is what protects the user.
 */
import * as path from 'node:path';

import { withEndpoint } from './core.js';
import { defaultBackupDir, recordBackup, type ResolvedBackupPolicy } from './backupIndex.js';
import { DispatchError, type DeviceDescriptor } from '../types.js';
import { planTreeBackup, snapshotTree, treeBackupStamp } from '../../storage/treeBackup.js';
import type { BackupDeviceArgs, BackupDeviceResult, BackupItemResult } from './backupSweep.js';

const DEFAULT_BYTES_PER_SECOND = 7_000_000;
/** Seconds of copying a caller may start without quoting the user first. */
const ACK_SECONDS_THRESHOLD = 5;
const CONSECUTIVE_FAILURE_ABORT = 3;
/** Rows listed in the receipt; the counts always cover everything. */
const MAX_ITEMS_LISTED = 60;

const size = (bytes: number): string =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;

export async function executeTreeBackup(
  descriptor: DeviceDescriptor,
  policy: ResolvedBackupPolicy,
  args: BackupDeviceArgs,
  quoteDuration: (seconds: number) => string,
): Promise<BackupDeviceResult> {
  const label = descriptor.display_name;
  if (args.scope === 'active') {
    throw new DispatchError('capability_not_supported', label,
      `${label} has no working buffer this server can read: its ${policy.unit_label}s are files on its storage. ` +
        `Call backup_device without scope to copy the ${policy.unit_label}s that changed.`);
  }
  const explicit = args.directory !== undefined && args.directory.trim().length > 0;
  const indexDir = explicit ? args.directory!.trim() : defaultBackupDir();
  // A named folder IS the history root, so an existing history can be continued
  // by pointing at it. The default folder is shared by every device's backups,
  // so this device's units go one level down.
  const root = explicit ? indexDir : path.join(indexDir, descriptor.id);
  const started = Date.now();
  const rate = policy.bytes_per_second ?? DEFAULT_BYTES_PER_SECOND;

  return withEndpoint(descriptor, async (ctx) => {
    const units = await descriptor.reader.listBackupTrees!({ from: args.from, to: args.to }, ctx);
    const plan = await planTreeBackup(units, root);
    const todo = plan.filter((p) => p.reason !== 'unchanged');
    const unchanged = plan.length - todo.length;
    const bytes = todo.reduce((n, p) => n + p.bytes, 0);
    // The check just done is repeated by the acknowledged call, so the quote
    // carries it: on a real card (30,000 files) it was 7 of a 17 s run that
    // had been quoted as 10.
    const seconds = bytes / rate + (Date.now() - started) / 1000;

    if (todo.length > 0 && seconds > ACK_SECONDS_THRESHOLD && args.acknowledge_duration !== true) {
      const names = todo.slice(0, 8).map((p) => p.unit.name).join(', ');
      throw new DispatchError('duration_acknowledgement_required', label,
        `Backing up ${label}: ${todo.length} of ${plan.length} ${policy.unit_label}${plan.length === 1 ? '' : 's'} changed since the last copy ` +
          `(${size(bytes)}: ${names}${todo.length > 8 ? `, and ${todo.length - 8} more` : ''}). Copying them to ${root} will take ${quoteDuration(seconds)}, ` +
          `during which this conversation cannot report progress and the device's storage must stay connected. ` +
          `Tell the user the size, the time and the destination, and re-call with acknowledge_duration: true once they agree. ` +
          `To copy fewer, narrow with from/to; to keep the copies elsewhere, pass directory.`,
        { retry_action: 'End your turn: tell the user the size, duration and destination, and ask. Re-call with acknowledge_duration: true only after they reply yes, never in this same turn.' });
    }

    const stamp = treeBackupStamp();
    const items: BackupItemResult[] = [];
    let consecutive = 0;
    let aborted: string | undefined;
    let copied = 0;
    for (const p of todo) {
      try {
        const m = await snapshotTree(p.unit, root, stamp);
        const fileName = path.relative(indexDir, path.join(root, ...p.unit.key.split('/'), stamp)).split(path.sep).join('/');
        recordBackup(indexDir, {
          file_name: fileName,
          device: label,
          device_id: descriptor.id,
          unit: policy.unit_label,
          location: p.unit.location,
          name: p.unit.name,
          format: 'folder',
          byte_length: p.bytes,
          created_at: new Date().toISOString(),
          tool: 'backup_device',
          restore_with: policy.restore_tool,
        });
        copied += p.bytes;
        items.push({ location: p.unit.location, status: 'saved', file_name: fileName, name: p.unit.name, byte_length: p.bytes, files: Object.keys(m.files).length, reason: p.reason === 'new' ? 'first copy' : 'changed' });
        consecutive = 0;
      } catch (err) {
        items.push({ location: p.unit.location, status: 'failed', name: p.unit.name, error: err instanceof Error ? err.message : String(err) });
        consecutive++;
        if (consecutive >= CONSECUTIVE_FAILURE_ABORT) {
          aborted = `Stopped after ${CONSECUTIVE_FAILURE_ABORT} failures in a row at "${p.unit.name}": that pattern means the volume or the destination went away. ` +
            `Every ${policy.unit_label} copied before that point IS saved. Check both are still connected, then run it again; it resumes with what is left.`;
          break;
        }
      }
    }

    const saved = items.filter((i) => i.status === 'saved').length;
    const failed = items.filter((i) => i.status === 'failed').length;
    const listed = items.length > MAX_ITEMS_LISTED ? [...items.filter((i) => i.status === 'failed'), ...items.filter((i) => i.status === 'saved')].slice(0, MAX_ITEMS_LISTED) : items;
    return {
      ok: failed === 0,
      device: label,
      unit: policy.unit_label,
      scope: 'stored' as const,
      directory: root,
      saved,
      empty: 0,
      failed,
      unchanged,
      bytes_copied: copied,
      duration_ms: Date.now() - started,
      items: listed,
      restore_with: policy.restore_tool,
      info:
        (plan.length === 0
          ? `No ${policy.unit_label}s were found on ${label}'s storage, so nothing was copied.`
          : `${label}: ${plan.length} ${policy.unit_label}${plan.length === 1 ? '' : 's'} checked, ${saved} copied${saved > 0 ? ` (${size(copied)})` : ''} to ${root},${unchanged} unchanged since the last copy` +
            (failed > 0 ? `, ${failed} FAILED and were not saved` : '') +
            `. Each copy is a dated folder holding the whole ${policy.unit_label}, every file checked against the source; older copies are kept.`) +
        (listed.length < items.length ? ` Listing ${listed.length} of ${items.length} rows; the counts cover all of them.` : '') +
        (policy.restore_tool ? ` Put one back with ${policy.restore_tool}.` : ` To put one back, copy its dated folder onto the device's storage.`) +
        (policy.restore_note ? ` ${policy.restore_note}` : ''),
      warning: aborted,
    };
  }, { opName: 'backup_device' });
}
