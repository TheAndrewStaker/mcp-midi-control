/**
 * Preset executors — `apply_preset`, `apply_setlist` full-lifecycle dispatch.
 *
 * `apply_preset` works in two modes: working-buffer only (no
 * target_location) or atomic switch + apply + save (with target_location).
 * `apply_setlist` iterates apply_preset across an N-entry batch with one
 * shared inbound capture.
 */

import {
  DispatchError,
  SpecValidationError,
  type ApplyResult,
  type ApplySetlistResult,
  type DeviceDescriptor,
  type PackDirectoryDump,
  type PresetBinaryDump,
  type PresetSnapshot,
  type PresetSlotSpec,
  type PresetSpec,
  type RestorePresetResult,
  type SampleDirectoryDump,
  type SetlistApplyOptions,
  type SetlistEntrySpec,
  type ValidationError,
  type ValidationInfo,
} from '../types.js';

import { backupProjectSlot } from './backup.js';
import { invalidateBlockLayoutCache } from './blockLayoutCache.js';
import { requireDevice, toWirePack, withEndpoint, withHandleRetry } from './core.js';
import { collectApplyPresetPreflight } from './preflight.js';
import { runOverwriteGate } from './overwriteGate.js';
import { translatePresetSpec, type TranslatePresetResult } from '../port-preset.js';
import { gen3WholePresetToSpec } from '../gen3-source.js';
import {
  materializeBlockStackRecipe,
  RecipeMaterializeError,
} from '../recipes/materialize.js';
import type { RecipePort } from '../recipes/pitch.js';

/**
 * BK-071: type-knob applicability pre-flight for `apply_preset`.
 *
 * When a slot specifies both a `type` enum value AND additional knobs,
 * the picked type may not expose every listed knob — the wire writes
 * ack but those knob values silently no-op on the device. The H1
 * Sunday Morning trace surfaced this: agent set
 * `reverb.type="Hall, Large"` + `reverb.time=6`, the writes acked,
 * the agent reported "decay locked in" — but Hall algorithms are
 * fixed-decay and `time` never applied.
 *
 * The pre-flight runs per-knob via `findCompatibleTypes` and returns
 * structured `ValidationInfo` entries for each dropped param. The
 * dispatcher accepts the write (the user may want the type for
 * other reasons; refusing violates display-first + user-agency) and
 * surfaces the drops on `validation_info[]` so the agent self-corrects
 * on the next turn instead of reporting false success.
 *
 * Why soft-warn instead of hard refusal (MCP eng review 2026-05-21):
 *   - A guitarist might want Hall for the tail texture and accept the
 *     fixed-decay default. Refusing the type robs them of that choice.
 *   - Hard refusal teaches agents to retry-loop around dispatcher
 *     errors instead of reading the structured info surface that
 *     already drives recovery on alias / case-tolerance paths.
 *
 * Device must implement `descriptor.findCompatibleTypes` for the
 * pre-flight to run. Devices without it (Axe-Fx II / III / Hydra
 * today) return an empty array — their existing dropped-param warning
 * path remains. Adding `findCompatibleTypes` to those devices later
 * activates the pre-flight automatically with no dispatcher change.
 */
/**
 * BK-077: channel-Y inactive pre-flight for `apply_preset`.
 *
 * When a slot specifies channel-nested params (e.g. `{X: {...}, Y: {...}}`)
 * BUT every scene in `spec.scenes[]` references a different channel for
 * that block, the channel-Y data is written to the working buffer yet
 * never reaches the audio path. The agent reports "applied Y settings"
 * and the user hears the X channel's tone. BK-058 traced this class of
 * silent failure on Axe-Fx II; the writer-side fix preserved Y data,
 * but a spec that wrote Y while every authored scene routes to X is
 * still a real trap.
 *
 * Fires only when `spec.scenes` is explicitly defined AND non-empty. A
 * working-buffer-only apply (no scenes[]) inherits the device's current
 * scene configuration, which the dispatcher can't see without a wire
 * read; in that case we stay silent rather than risk a false positive.
 *
 * Soft-warn (level='warning'), not refusal: the user might be authoring
 * Y state for a future scene swap (a `set_param` after the apply could
 * route a scene to Y). Surfacing the trap lets the agent self-correct
 * (move the params under an active channel, or add a scene mapping)
 * without robbing the user of intentional Y-stash flows.
 *
 * No additional wire reads: the check is pure spec validation. Devices
 * without channels or scenes return an empty array.
 */
export function collectChannelYInactiveWarnings(
  spec: PresetSpec,
  descriptor: DeviceDescriptor,
): ValidationInfo[] {
  const out: ValidationInfo[] = [];
  if (spec.scenes === undefined || spec.scenes.length === 0) return out;
  const cap = descriptor.capabilities;
  if (!cap.has_scenes || !cap.has_channels) return out;
  const channelNames = cap.channel_names ?? [];
  if (channelNames.length === 0) return out;
  const channelNamesUpper = channelNames.map((c) => c.toUpperCase());

  for (let i = 0; i < spec.slots.length; i++) {
    const slot = spec.slots[i];
    const params = slot.params;
    if (params === undefined || params === null) continue;
    const entries = Object.entries(params as Record<string, unknown>);
    const looksNested = entries.some(([, v]) => v !== null && typeof v === 'object' && !Array.isArray(v));
    if (!looksNested) continue;

    const paramChannels = new Map<string, Record<string, unknown>>();
    for (const [chKey, chValue] of entries) {
      if (chValue === null || typeof chValue !== 'object' || Array.isArray(chValue)) continue;
      const upperCh = chKey.trim().toUpperCase();
      if (!channelNamesUpper.includes(upperCh)) continue;
      paramChannels.set(upperCh, chValue as Record<string, unknown>);
    }
    if (paramChannels.size === 0) continue;

    const blockType = slot.block_type;
    const blockTypeLower = blockType.toLowerCase();
    const slotIdLower = slot.id?.toLowerCase();
    const matchesSlot = (blockSlug: string): boolean => {
      const sl = blockSlug.trim().toLowerCase();
      return sl === blockTypeLower || (slotIdLower !== undefined && sl === slotIdLower);
    };

    const referencedChannels = new Set<string>();
    const sceneRefs: { scene: number; channel: string | undefined }[] = [];
    for (const sc of spec.scenes) {
      let entry: { channel: string | undefined } = { channel: undefined };
      if (sc.channels !== undefined) {
        for (const [blockSlug, ch] of Object.entries(sc.channels)) {
          if (!matchesSlot(blockSlug)) continue;
          const normalized = typeof ch === 'number'
            ? channelNames[ch]?.toUpperCase()
            : String(ch).trim().toUpperCase();
          if (normalized !== undefined && channelNamesUpper.includes(normalized)) {
            referencedChannels.add(normalized);
            entry = { channel: normalized };
          }
          break;
        }
      }
      sceneRefs.push({ scene: sc.scene, channel: entry.channel });
    }
    // apply_preset is a fresh build: a scene the spec does not list, or a
    // listed scene that does not name this block's channel, plays the
    // first channel (AM4 A, II X; gen-3 copies scene 1, itself A unless
    // listed). Confirmed on AM4 hardware 2026-11-25 (scene_channels
    // A,B,A,A for a spec listing only scene 2 -> B).
    const firstCh = channelNamesUpper[0];
    const listed = new Set(spec.scenes.map((s) => s.scene));
    const sceneCount = cap.scene_count ?? 0;
    const hasUnlisted = Array.from({ length: sceneCount }, (_, k) => k + 1).some((n) => !listed.has(n));
    const defaultsToFirst = sceneRefs.some((s) => s.channel === undefined) || hasUnlisted;

    // Only warn when at least one scene explicitly constrains this
    // block's channel. An empty `referencedChannels` means no scene in
    // the spec touched this block's channel pointer; device-side scenes
    // still apply, so we can't claim Y is inactive without a wire read.
    if (referencedChannels.size === 0) continue;

    for (const [paramCh, paramMap] of paramChannels) {
      if (referencedChannels.has(paramCh)) continue;
      if (paramCh === firstCh && defaultsToFirst) continue;
      const droppedParams = Object.keys(paramMap);
      if (droppedParams.length === 0) continue;
      const head = droppedParams.slice(0, 5);
      const more = droppedParams.length > head.length ? ` (+${droppedParams.length - head.length} more)` : '';
      const referencedList = Array.from(referencedChannels).join(', ');
      const sceneSummary = sceneRefs
        .map((s) => `scene ${s.scene}→${s.channel ?? '(unspecified)'}`)
        .join(', ');
      const activeAlts = Array.from(referencedChannels).join('/');
      out.push({
        slot_index: i,
        path: `slots[${i}].params.${paramCh}`,
        info: `${blockType} channel-${paramCh} params (${head.join(', ')}${more}) write to the working buffer but no scene in this spec activates ${blockType} channel ${paramCh} (${sceneSummary}). The channel-${paramCh} state is stored but inaudible unless an existing device-side scene routes ${blockType} to ${paramCh}.`,
        level: 'warning',
        dropped_param: droppedParams.length === 1 ? droppedParams[0] : undefined,
        reason: `No scene in spec.scenes[] sets ${blockType} channel to ${paramCh}; authored scenes use ${referencedList}.`,
        retry_action: `Either add channel ${paramCh} to one of the scenes' channel maps (e.g. \`scenes[N].channels.${blockType} = "${paramCh}"\`), or move the channel-${paramCh} params under one of the active channels (${activeAlts}).`,
      });
    }
  }
  return out;
}

export function collectTypeKnobApplicabilityWarnings(
  spec: PresetSpec,
  descriptor: DeviceDescriptor,
): ValidationInfo[] {
  return applyTypeKnobApplicabilityPreflight(spec, descriptor).warnings;
}

/**
 * T-7 (Session "subtraction-sprint", 2026-05-21): the same BK-071 walk,
 * extended to STRIP each dropped knob from the spec before wire
 * dispatch instead of just warning post-hoc. Rationale:
 *
 *   - Pre-T-7 behavior: warning collected pre-flight, BUT the spec
 *     including the dropped knob was still sent on the wire. The device
 *     acked and silently no-op'd. Wasted SysEx round-trip per dropped
 *     knob (50-300 ms apiece on AM4, 50 ms apiece on II).
 *   - Post-T-7 behavior: dropped knob is removed from the spec before
 *     `writer.applyPreset` sees it. No wire byte is sent for a write
 *     the device would have silently dropped. The warning still fires
 *     and tells the agent which write was suppressed and why.
 *
 * This preserves the existing soft-warn philosophy: the type is still
 * applied (a guitarist who wants Hall for the tail texture gets Hall),
 * only the knob that the type fundamentally can't express is suppressed.
 * The user-agency rationale documented above is unchanged. What changes
 * is that we stop pretending the wire write matters when we know it
 * doesn't.
 *
 * Returns:
 *   - `spec`: a deep-copy of the input with dropped knobs removed.
 *     Empty channels (every knob dropped) are themselves dropped to keep
 *     the spec clean. If nothing was filtered, returns the original
 *     reference (no allocation on the common path).
 *   - `warnings`: ValidationInfo[] with level='warning' and
 *     dropped_param set for each suppressed knob. Same shape as the
 *     legacy `collectTypeKnobApplicabilityWarnings` return.
 */
export function applyTypeKnobApplicabilityPreflight(
  spec: PresetSpec,
  descriptor: DeviceDescriptor,
): { spec: PresetSpec; warnings: ValidationInfo[] } {
  // Stash the function reference in a local so TS narrows it inside the
  // .map closure below (the outer descriptor.findCompatibleTypes guard
  // doesn't survive the closure boundary).
  const findCompatibleTypes = descriptor.findCompatibleTypes;
  if (findCompatibleTypes === undefined) return { spec, warnings: [] };
  const warnings: ValidationInfo[] = [];
  let mutated = false;
  const newSlots = spec.slots.map((slot, i): PresetSlotSpec => {
    const params = slot.params;
    if (params === undefined || params === null) return slot;
    // PresetSlotSpec.params allows EITHER a flat record (`{type, knob1,
    // knob2}`) for non-channel blocks OR a channel-nested record (`{A:
    // {type, knob1}, D: {type, knob2}}`) for channel blocks. Walk both
    // shapes uniformly.
    const channelMaps: { channel: string | undefined; map: Record<string, unknown> }[] = [];
    const entries = Object.entries(params as Record<string, unknown>);
    const looksNested = entries.some(([, v]) => v !== null && typeof v === 'object' && !Array.isArray(v));
    if (looksNested) {
      for (const [ch, v] of entries) {
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
          channelMaps.push({ channel: ch, map: v as Record<string, unknown> });
        }
      }
    } else {
      channelMaps.push({ channel: undefined, map: params as Record<string, unknown> });
    }
    // Pairs of (channel, knob) to strip from this slot's params after
    // the walk completes.
    const dropsForSlot: { channel: string | undefined; knob: string }[] = [];
    for (const { channel, map } of channelMaps) {
      const typeValue = map.type;
      if (typeof typeValue !== 'string') continue;
      const knobNames = Object.keys(map).filter((k) => k !== 'type');
      if (knobNames.length === 0) continue;
      // Bulk gate: if the type exposes every knob, skip the per-knob
      // loop entirely. Most calls land here (the common case is
      // type-compatible specs).
      const bulk = findCompatibleTypes({ block: slot.block_type, params: knobNames });
      if (!bulk.applicability_known) continue;
      if (bulk.compatible_types.includes(typeValue)) continue;
      // Type fails the bulk gate — at least one knob is dropped. Loop
      // per-knob to pinpoint which (and surface each with its own
      // retry pointer).
      for (const knobName of knobNames) {
        const perKnob = findCompatibleTypes({
          block: slot.block_type,
          params: [knobName],
        });
        if (!perKnob.applicability_known) continue;
        if (perKnob.compatible_types.includes(typeValue)) continue;
        const where = channel !== undefined ? `.${channel}` : '';
        const head = perKnob.compatible_types.slice(0, 8);
        const more = perKnob.compatible_types.length > head.length
          ? ` (… ${perKnob.compatible_types.length - head.length} more)`
          : '';
        dropsForSlot.push({ channel, knob: knobName });
        // Class-A amps have no Presence: the panel shows High Cut in its place
        // (issue #40, FM9: amp.pahicut read 3.82 with the panel at 3.82 on
        // "Class-A 30W Brilliant"). Point there when this type exposes pahicut.
        const highCutHint =
          knobName === 'presence' && /class-a/i.test(typeValue) &&
          descriptor.blocks[slot.block_type]?.params['pahicut'] !== undefined &&
          findCompatibleTypes({ block: slot.block_type, params: ['pahicut'] }).compatible_types.includes(typeValue)
            ? ` On Class-A models the knob in Presence's place is High Cut: set ${slot.block_type}.pahicut instead.`
            : '';
        warnings.push({
          slot_index: i,
          path: `slots[${i}].params${where}.${knobName}`,
          info: `${slot.block_type}.${knobName} is not exposed by ${slot.block_type}.type="${typeValue}" on ${descriptor.display_name}. The write was suppressed by apply_preset pre-flight (the device would have silently no-op'd it).${highCutHint} Pick a type that exposes ${knobName} (e.g. ${head.join(', ')}${more}) or call find_compatible_types({block:"${slot.block_type}", params:["${knobName}"]}) for the full list.`,
          level: 'warning',
          dropped_param: knobName,
          reason: `${slot.block_type}.type="${typeValue}" does not expose ${knobName} on ${descriptor.display_name}.`,
          retry_action: `Call find_compatible_types({block:"${slot.block_type}", params:["${knobName}"]}) to pick a ${knobName}-exposing ${slot.block_type} type, then re-issue apply_preset with the verbatim choice.`,
        });
      }
    }
    if (dropsForSlot.length === 0) return slot;
    mutated = true;
    // The strip helper preserves the input's shape (flat ⇄ flat,
    // nested ⇄ nested), so the resulting params still satisfies the
    // PresetSlotSpec union. Cast at the boundary so we don't have to
    // thread a polymorphic generic through the helper.
    const filteredParams = stripDroppedKnobsFromSlotParams(params, dropsForSlot) as PresetSlotSpec['params'];
    return { ...slot, params: filteredParams };
  });
  if (!mutated) return { spec, warnings };
  return { spec: { ...spec, slots: newSlots }, warnings };
}

/**
 * Remove the (channel, knob) pairs from a slot's params record.
 * Handles both flat and channel-nested shapes; preserves whichever the
 * input used. Empty channels (every knob filtered out) are themselves
 * dropped so the spec stays clean.
 */
function stripDroppedKnobsFromSlotParams(
  params: unknown,
  drops: readonly { channel: string | undefined; knob: string }[],
): unknown {
  if (params === null || typeof params !== 'object') return params;
  const entries = Object.entries(params as Record<string, unknown>);
  const looksNested = entries.some(([, v]) => v !== null && typeof v === 'object' && !Array.isArray(v));
  if (looksNested) {
    const out: Record<string, unknown> = {};
    for (const [ch, v] of entries) {
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        const droppedKnobsForCh = new Set(
          drops.filter((d) => d.channel === ch).map((d) => d.knob),
        );
        const chMap = v as Record<string, unknown>;
        const newChMap: Record<string, unknown> = {};
        for (const [k, kv] of Object.entries(chMap)) {
          if (!droppedKnobsForCh.has(k)) newChMap[k] = kv;
        }
        if (Object.keys(newChMap).length > 0) out[ch] = newChMap;
      } else {
        out[ch] = v;
      }
    }
    return out;
  }
  const droppedKnobsFlat = new Set(
    drops.filter((d) => d.channel === undefined).map((d) => d.knob),
  );
  const flat = params as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(flat)) {
    if (!droppedKnobsFlat.has(k)) out[k] = v;
  }
  return out;
}

/**
 * BK-070: full lifecycle for `get_preset`. One round-trip per placed
 * block via the device's atomic-read primitive; closes the N×get_param
 * read pain in a single tool call.
 *
 * Returns a PresetSnapshot describing the active working buffer. Scope
 * v1: active-channel state only, no routing edges, no per-scene
 * snapshots. The reader populates `_meta` with the device label,
 * timestamp, and partial-info flags so callers can distinguish a
 * complete snapshot from a partial one programmatically.
 *
 * Devices that don't implement `reader.getPreset` error with
 * capability_not_supported. Callers fall back to grid + per-block
 * get_param reads.
 */
export async function executeGetPreset(args: {
  port: string;
  include_channel_state?: boolean;
  location?: string | number;
  /** Circuit Tracks: 1-based microSD pack to read a STORED location from. Default 1. */
  pack?: number;
}): Promise<PresetSnapshot> {
  const descriptor = requireDevice(args.port);
  const getPreset = descriptor.reader.getPreset;
  if (getPreset === undefined) {
    throw new DispatchError(
      'capability_not_supported',
      descriptor.display_name,
      `get_preset is not implemented for ${descriptor.display_name}. Fall back to get_param / get_params per block, or call describe_device to see which capabilities the device exposes.`,
    );
  }
  // Phase B: exclusive per-endpoint visit for the whole snapshot read.
  return withEndpoint(descriptor, (ctx) =>
    // Phase A.5 (connection-arbiter.md): reconnect-and-retry-once on a
    // handle-level fault — get_preset is a read, safe to restart whole on a
    // fresh handle (no stateful multi-block transfer session).
    withHandleRetry(ctx, (c) => getPreset(c, {
      include_channel_state: args.include_channel_state,
      location: args.location,
    })),
  { pack: toWirePack(args.pack), opName: 'get_preset' });
}

/**
 * Byte-exact backup of the active working-buffer preset. Backs the unified
 * `export_preset` tool. Returns the device's raw dump frames (concatenated
 * SysEx) so the tool layer can write a verbatim `.syx` file; the dispatcher
 * stays pure (no filesystem I/O — that's a host concern owned by the tool
 * handler).
 *
 * Devices that don't implement `reader.dumpActivePresetBinary` (modern
 * Fractal community-beta, Hydrasynth) error with capability_not_supported,
 * mirroring the `get_preset` capability-gate pattern.
 */
export async function executeExportActivePreset(args: {
  port: string;
}): Promise<PresetBinaryDump & { device: string }> {
  const descriptor = requireDevice(args.port);
  const dumpActivePresetBinary = descriptor.reader.dumpActivePresetBinary;
  if (dumpActivePresetBinary === undefined) {
    throw new DispatchError(
      'capability_not_supported',
      descriptor.display_name,
      `export_preset is not implemented for ${descriptor.display_name}. Byte-exact backup of the active preset is available on Fractal AM4, Axe-Fx II, and the gen-3 family (Axe-Fx III / FM3 / FM9 / VP4); Circuit Tracks exports a stored project slot via the location argument. Other devices return capability_not_supported. Use get_preset for a structured (non-byte-exact) snapshot.`,
    );
  }
  // Phase B: exclusive per-endpoint visit.
  const dump = await withEndpoint(descriptor, (ctx) =>
    // Phase A.5: reconnect-and-retry-once on a handle-level fault (a single
    // dump read, not a stateful multi-block transfer session).
    withHandleRetry(ctx, (c) => dumpActivePresetBinary(c)),
  { opName: 'export_preset' });
  return { ...dump, device: descriptor.display_name };
}

/**
 * Byte-exact backup of a stored preset at `location` (integer index).
 * Backs the `export_preset` tool when a `location` argument is given.
 * gen-3: fn=0x03 REQUEST_PRESET_DUMP / 0x77/0x78/0x79 chain,
 * wire-confirmed on FM9 fw 11.00 (capture 2026-06-04). AM4: fn=0x03
 * [bank, sub, 0x00], hardware-confirmed 2026-06-10 (no working-buffer
 * side effect).
 */
export async function executeExportStoredPreset(args: {
  port: string;
  location: number;
  /** Circuit Tracks: 1-based microSD pack the location lives in. Default 1. */
  pack?: number;
}): Promise<PresetBinaryDump & { device: string }> {
  const descriptor = requireDevice(args.port);
  const dumpStoredPresetBinary = descriptor.reader.dumpStoredPresetBinary;
  if (dumpStoredPresetBinary === undefined) {
    throw new DispatchError(
      'capability_not_supported',
      descriptor.display_name,
      `export_preset with a location argument requires stored-preset dump support; ${descriptor.display_name} does not implement it yet. Stored-preset dump (fn=0x03) is available on the AM4 and the gen-3 devices (Axe-Fx III / FM3 / FM9 / VP4). Use export_preset without a location to dump the active preset.`,
    );
  }
  // Phase B: exclusive per-endpoint visit.
  const dump = await withEndpoint(descriptor, (ctx) =>
    // Phase A.5: reconnect-and-retry-once on a handle-level fault.
    withHandleRetry(ctx, (c) => dumpStoredPresetBinary(args.location, c)),
  { pack: toWirePack(args.pack), opName: 'export_preset' });
  return { ...dump, device: descriptor.display_name };
}

/**
 * Backs the read-only `list_packs` tool: list a device's storage packs by name
 * (Circuit Tracks: the microSD card's packs, up to 32). Devices with no pack
 * concept error with capability_not_supported.
 *
 * Read-only and cheap (one round trip), because it is the pre-flight for every
 * pack-addressed WRITE: nothing on the wire reports which pack the device has
 * selected, so an agent that is about to overwrite a project needs a way to see
 * which packs exist and what they are called first.
 */
export async function executeReadPackDirectory(args: {
  port: string;
}): Promise<PackDirectoryDump & { device: string }> {
  const descriptor = requireDevice(args.port);
  const readPackDirectory = descriptor.reader.readPackDirectory;
  if (readPackDirectory === undefined) {
    throw new DispatchError(
      'capability_not_supported',
      descriptor.display_name,
      `list_packs lists a device's storage packs; ${descriptor.display_name} does not store its content in packs. It is available on the Novation Circuit Tracks (its microSD card holds up to 32 packs).`,
    );
  }
  // Phase B: exclusive per-endpoint visit.
  const dump = await withEndpoint(descriptor, (ctx) =>
    // Phase A.5: reconnect-and-retry-once on a handle-level fault, same as the
    // sibling list_samples read (a cached handle can die between calls).
    withHandleRetry(ctx, (c) => readPackDirectory(c)),
  { opName: 'list_packs' });
  return { ...dump, device: descriptor.display_name };
}

/**
 * Backs the read-only `read_sample_directory` tool: read a device's named
 * sample pool (Circuit Tracks: a pack's shared 64-slot drum-sample directory).
 * `pack` (1-based; Circuit only) picks which pack's pool to read, so it can be
 * pointed at the SAME pack a project targets. Devices without a named pool
 * error with capability_not_supported.
 */
export async function executeReadSampleDirectory(args: {
  port: string;
  pack?: number;
}): Promise<SampleDirectoryDump & { device: string }> {
  const descriptor = requireDevice(args.port);
  const readSampleDirectory = descriptor.reader.readSampleDirectory;
  if (readSampleDirectory === undefined) {
    throw new DispatchError(
      'capability_not_supported',
      descriptor.display_name,
      `read_sample_directory reads a named sample pool; ${descriptor.display_name} has none. It is available on the Novation Circuit Tracks (the pack's 64-slot drum-sample pool).`,
    );
  }
  // Phase B: exclusive per-endpoint visit.
  const dump = await withEndpoint(descriptor, (ctx) =>
    // Phase A.5 (connection-arbiter.md): reconnect-and-retry-once on a
    // handle-level fault — this is the `list_samples` tool, the exact
    // 2026-07-10 hardware repro (call 1 succeeded and cached the handle; a
    // clean USB replug then made call 2 throw "Internal RtMidi error" instead
    // of self-healing, since Phase A's acquire-time canary saw a
    // still-healthy-looking cached handle).
    withHandleRetry(ctx, (c) => readSampleDirectory(c)),
  { pack: toWirePack(args.pack), opName: 'list_samples' });
  return { ...dump, device: descriptor.display_name };
}

/**
 * Backs `import_preset`: push a byte-exact preset dump (from
 * `export_preset`) back onto the device. Same-device-model only (the bytes
 * are the device's native dump frames). Default pushes to the working buffer;
 * with `target_location` + `save_authorized` it also persists.
 *
 * Devices without `writer.restorePresetBinary` (modern Fractal
 * community-beta) error with capability_not_supported.
 *
 * There is deliberately NO `capabilities.supports_save` pre-gate here. That
 * capability describes the guitar-shaped `save_preset` surface; whether
 * restored BYTES can persist is a property of the device's own restore path,
 * and the two diverge on voice-class devices (the Hydrasynth declares
 * `supports_save: false` by design, its persistence envelope being the patch
 * dump, yet its restore IS a stored-slot flash write, hardware-confirmed by
 * the 2026-08-10 full-device reorg). Each `restorePresetBinary` owns its
 * persist gates: AM4 refuses stored-location restore, Axe-Fx II STOREs,
 * Hydrasynth requires target + save authorization + overwrite confirmation.
 */
export async function executeRestorePreset(args: {
  port: string;
  bytes: Uint8Array;
  target_location?: string | number;
  save_authorized?: boolean;
  confirm_overwrite?: boolean;
  /** MicroFreak only; see `DeviceWriter.restorePresetBinary`'s `options.name`. */
  name?: string;
  /** MicroFreak only; see `DeviceWriter.restorePresetBinary`'s `options.preset_type`. */
  preset_type?: number;
  /** Pack-addressed devices: the destination pack, 1-BASED as the device numbers it. */
  pack?: number;
}): Promise<RestorePresetResult & { device: string }> {
  const descriptor = requireDevice(args.port);
  // Captured in a local so TS narrowing survives the withEndpoint closure
  // (same pattern as executeSetParam's `setParam` local).
  const restorePresetBinary = descriptor.writer.restorePresetBinary;
  if (restorePresetBinary === undefined) {
    throw new DispatchError(
      'capability_not_supported',
      descriptor.display_name,
      `apply_preset restore (restore_from) is not implemented for ${descriptor.display_name}. Byte-exact restore is available on Fractal AM4, Axe-Fx II, Hydrasynth, Arturia MicroFreak and Novation Circuit Tracks (a .ncs project); for other devices build the preset structurally with apply_preset(spec) instead.`,
    );
  }
  // Phase B: exclusive per-endpoint visit for the whole restore push.
  const result = await withEndpoint(descriptor, async (ctx) => {
    // Backup-before-overwrite for a project-file device. The writer's gate
    // SKIPS its occupancy read once confirm_overwrite is set, so this is the
    // one path that clobbers a stored project unread: save it first, in the
    // same exclusive visit, on the same pack. A read or CRC failure throws
    // BEFORE any destructive byte is sent. There is no flag to skip it.
    // (Other devices are not backed up here yet: the Axe-Fx II cannot dump a
    // stored preset, and a MicroFreak dump is 146 frames per restore.)
    let backupNote = '';
    const projectSlot = Number(args.target_location);
    if (
      descriptor.writer.uploadProject !== undefined
      && args.confirm_overwrite === true && args.save_authorized === true
      && Number.isInteger(projectSlot) && projectSlot >= 1
    ) {
      backupNote = (await backupProjectSlot(descriptor, ctx, projectSlot)).note;
    }
    const r = await restorePresetBinary(ctx, args.bytes, {
      target_location: args.target_location,
      save_authorized: args.save_authorized,
      confirm_overwrite: args.confirm_overwrite,
      name: args.name,
      preset_type: args.preset_type,
    });
    return backupNote === '' ? r : { ...r, info: `${r.info ?? ''} ${backupNote}`.trim() };
  }, { opName: 'import_preset', ...(args.pack !== undefined ? { pack: toWirePack(args.pack) } : {}) });
  // The pushed bytes replace the working buffer's block layout.
  invalidateBlockLayoutCache(descriptor.id);
  return { ...result, device: descriptor.display_name };
}

/**
 * Full lifecycle for `apply_preset`. Optional `target_location` runs the
 * switch + apply + save sequence atomically; without it, writes the
 * spec to the working buffer only (legacy `am4_apply_preset` shape).
 *
 * Safe-edit gates apply when `target_location` is set (cf.
 * `docs/SAFE-EDIT-WORKFLOW.md`):
 *   - `save_authorized` MUST be true; otherwise the dispatcher
 *     throws a `save_authorization_required` DispatchError that the
 *     unified tool handler formats into the canonical refusal text.
 *   - `on_active_preset_edited` is passed to the descriptor's
 *     `guardActiveBufferOrSave` (if the device supports dirty
 *     tracking); a refusal becomes a `buffer_dirty` DispatchError.
 *
 * Working-buffer-only mode (no `target_location`) doesn't navigate
 * and doesn't save, so neither gate applies.
 */
/**
 * The complete top-level key set of a `PresetSpec`. `overrides` is a partial
 * of the same shape, so one list governs both.
 */
const PRESET_SPEC_KEYS: readonly string[] = [
  'slots', 'scenes', 'name', 'landingScene', 'routing',
];

/**
 * Refuse an `overrides` / `spec` object carrying a key this server does not
 * apply, BEFORE any wire op.
 *
 * The defect this closes: the tool-layer zod shape used to be `z.object`,
 * which on an input SILENTLY STRIPS unrecognised keys. Measured across the
 * trace corpus, 3 of the 23 `apply_preset` calls that passed `overrides` used
 * a flat `{"amp.type": "Brit Brown", "reverb.type": "Hall, Large"}` shape
 * instead of `slots[]`. Every key was dropped, the call answered `ok: true`,
 * and in all three the agent told the user the value had been applied and
 * asked them to confirm it on the device. It was never sent — the only
 * measured defect where the agent confidently told the user something false
 * about the hardware.
 *
 * Refusing is the whole point: a silently-ignored key is indistinguishable
 * from a successful write, and no downstream check can recover the intent.
 * `value_out_of_range` matches the sibling agent-correctable refusals in this
 * function (recipe+spec conflict, neither supplied) and surfaces as
 * `isError: true`, which an agent cannot read as success.
 */
/** Keys each nested spec entry accepts (the slot / scene / routing schemas are loose so a misnamed key reaches here). */
const NESTED_SPEC_KEYS: Readonly<Record<'slots' | 'scenes' | 'routing', readonly string[]>> = {
  slots: ['slot', 'block_type', 'params', 'params_by_channel', 'bypassed', 'id', 'instance'],
  scenes: ['scene', 'channels', 'bypassed', 'name'],
  routing: ['from', 'to', 'connect'],
};

/** Refuse unknown keys inside slots[] / scenes[] / routing[] entries and slot {row,col} refs. */
function rejectUnknownNestedKeys(descriptor: DeviceDescriptor, field: 'spec' | 'overrides', value: unknown): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  const problems: string[] = [];
  for (const list of ['slots', 'scenes', 'routing'] as const) {
    const arr = (value as Record<string, unknown>)[list];
    if (!Array.isArray(arr)) continue;
    arr.forEach((entry, i) => {
      if (entry === null || typeof entry !== 'object') return;
      const bad = Object.keys(entry).filter((k) => !NESTED_SPEC_KEYS[list].includes(k));
      if (bad.length) problems.push(`${field}.${list}[${i}] has ${bad.map((k) => `"${k}"`).join(', ')} (valid: ${NESTED_SPEC_KEYS[list].join(', ')})`);
      const ref = (entry as Record<string, unknown>).slot;
      if (list === 'slots' && ref !== null && typeof ref === 'object') {
        const badRef = Object.keys(ref).filter((k) => k !== 'row' && k !== 'col');
        if (badRef.length) problems.push(`${field}.slots[${i}].slot has ${badRef.map((k) => `"${k}"`).join(', ')} (valid: row, col)`);
      }
    });
  }
  if (problems.length === 0) return;
  throw new DispatchError(
    'value_out_of_range',
    descriptor.display_name,
    `apply_preset: ${problems.join('; ')}. NOTHING was sent to the device: an unrecognised key is refused rather than dropped, ` +
      'so a setting you never see applied is never reported as applied.',
  );
}

function rejectUnknownSpecKeys(
  descriptor: DeviceDescriptor,
  field: 'spec' | 'overrides',
  value: unknown,
): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  const unknown = Object.keys(value as Record<string, unknown>)
    .filter((k) => !PRESET_SPEC_KEYS.includes(k));
  if (unknown.length === 0) return;

  // The observed mistake has a signature: dotted `block.param` keys. Name it
  // directly rather than making the agent infer it from a key list.
  const dotted = unknown.filter((k) => /^[a-z0-9_]+\.[a-z0-9_]+$/i.test(k));
  const diagnosis = dotted.length > 0
    ? ` Keys like ${dotted.slice(0, 2).map((k) => `"${k}"`).join(' and ')} are \`block.param\` pairs, which belong INSIDE a slot entry, not at the top level of \`${field}\`.`
    : '';
  const example = field === 'overrides'
    ? ` Correct shape: overrides:{slots:[{slot:<a slot ref copied from describe_device({port,recipe:id}).slots>, params:{type:"Brit Brown"}}]}.`
    : ` Correct shape: spec:{slots:[{slot:1, block_type:"amp", params:{type:"Brit Brown"}}]}.`;

  throw new DispatchError(
    'value_out_of_range',
    descriptor.display_name,
    `apply_preset: \`${field}\` carries ${unknown.length} key(s) this server does not apply: `
    + `${unknown.map((k) => `"${k}"`).join(', ')}.${diagnosis}`
    + ` Top-level \`${field}\` keys are: ${PRESET_SPEC_KEYS.join(', ')}.${example}`
    + ` NOTHING was sent to the device — an unrecognised key is refused rather than dropped,`
    + ` so a value you never see applied is never reported as applied.`,
    { valid_options: PRESET_SPEC_KEYS },
  );
}

export async function executeApplyPreset(args: {
  port: string;
  /**
   * Authored preset spec. Required when `recipe_id` is absent; rejected
   * when `recipe_id` is present (use `overrides` for tweaks). Either
   * `spec` or `recipe_id` must be set.
   */
  spec?: PresetSpec;
  /**
   * Block-stack recipe id to materialize. The recipe's slots become
   * the base; `overrides` deep-merges on top. Rejected together with
   * `spec` (use `overrides` for tweaks instead).
   */
  recipe_id?: string;
  /**
   * Override knobs / slots / scenes merged on top of `recipe_id`'s
   * materialized slots. See `materializeBlockStackRecipe` for semantics.
   * Ignored when `recipe_id` is absent.
   */
  overrides?: Partial<PresetSpec>;
  target_location?: string | number;
  save_authorized?: boolean;
  /** Overwrite gate (overwriteGate.ts): true once the user agreed to replace an occupied target. */
  confirm_overwrite?: boolean;
  on_active_preset_edited?: 'warn' | 'discard' | 'save_active_first';
  /**
   * BK-057: when true, the dispatcher runs `writer.verifyChain` after a
   * successful `applyPreset` and decorates the response with
   * `chain_integrity`. Devices that don't implement `verifyChain` get
   * a trivial-pass envelope ("not applicable on <device>").
   */
  verify_chain?: boolean;
}): Promise<ApplyResult & { device: string }> {
  const descriptor = requireDevice(args.port);
  // Local so TS narrowing survives the withEndpoint closure below.
  const applyPreset = descriptor.writer.applyPreset;
  if (applyPreset === undefined) {
    throw new DispatchError(
      'capability_not_supported',
      descriptor.display_name,
      `apply_preset is not implemented for ${descriptor.display_name}.`,
    );
  }
  // Gate on STORE-envelope presence (writer.savePreset), not the
  // supports_save (= persistence hardware-VERIFIED) flag — mirrors the
  // save_preset gate. A device whose store envelope is wired (evidence-backed,
  // e.g. gen-3's captured fn=0x01 sub=0x26) can save-to-location, marked
  // untested. The destructive store fires only on save_authorized (the writer
  // honors options.save); without it, target_location is a reversible audition.
  if (args.target_location !== undefined && descriptor.writer.savePreset === undefined) {
    throw new DispatchError(
      'capability_not_supported',
      descriptor.display_name,
      `apply_preset(target_location=...) requires a device whose preset-store envelope is wired; ${descriptor.display_name} has no writer.savePreset.`,
    );
  }

  rejectUnknownSpecKeys(descriptor, 'overrides', args.overrides);
  rejectUnknownSpecKeys(descriptor, 'spec', args.spec);
  rejectUnknownNestedKeys(descriptor, 'overrides', args.overrides);
  rejectUnknownNestedKeys(descriptor, 'spec', args.spec);

  // Recipe materialization (Step 2/3 of the 2026-05-22 MCP migration).
  // Resolves `recipe_id` + `overrides` into a full PresetSpec, then
  // runs the same preflight / writer pipeline as a manually authored
  // spec. Validation rules:
  //   - `recipe_id` + non-empty `spec` => reject (use `overrides` instead)
  //   - `recipe_id` unknown or not applicable to port => DispatchError
  //   - neither `spec` nor `recipe_id` => reject (nothing to apply)
  // Per SEP-1303, agent-correctable failures (unknown_recipe / not
  // applicable / conflict) bubble as DispatchError(value_out_of_range)
  // → `isError: true` at the tool layer.
  let workingSpec: PresetSpec;
  if (args.recipe_id !== undefined) {
    if (args.spec !== undefined) {
      throw new DispatchError(
        'value_out_of_range',
        descriptor.display_name,
        `apply_preset rejects \`recipe_id\` and \`spec\` together. Pass \`recipe_id\` alone for the recipe verbatim, or with \`overrides\` to merge tweaks on top. Use \`spec\` only for fully-authored builds without a recipe.`,
      );
    }
    // Recipe ports must be one of the registered families (am4, axe-fx-ii,
    // axe-fx-iii). Other devices throw before reaching materialize.
    const portKey = descriptor.id as RecipePort;
    try {
      workingSpec = materializeBlockStackRecipe(args.recipe_id, portKey, args.overrides);
    } catch (err) {
      if (err instanceof RecipeMaterializeError) {
        const details: { suggestion?: string; valid_options?: readonly string[] } = {};
        if (err.code === 'unknown_recipe' && err.known_recipes !== undefined) {
          details.valid_options = err.known_recipes;
          details.suggestion = `Discover available ids via describe_device('${descriptor.id}').recipes[].id`;
        } else if (err.code === 'recipe_not_applicable' && err.applicable_devices !== undefined) {
          details.suggestion = `Recipe '${err.recipe_id}' applies to: ${err.applicable_devices.join(', ')}.`;
        }
        throw new DispatchError(
          err.code === 'unknown_recipe' ? 'value_out_of_range' : 'capability_not_supported',
          descriptor.display_name,
          err.message,
          details,
        );
      }
      throw err;
    }
  } else if (args.spec !== undefined) {
    workingSpec = args.spec;
  } else {
    throw new DispatchError(
      'value_out_of_range',
      descriptor.display_name,
      `apply_preset requires either \`spec\` (fully authored) or \`recipe_id\` (pre-curated). Neither was supplied.`,
    );
  }
  // BK-059 structured pre-flight pass: walk the entire spec, collect
  // every shape/vocabulary error, return them all at once with zero
  // wire ops. The agent fixes the whole spec in one follow-up call
  // instead of bouncing through "first error throws" recovery.
  //
  // BK-065 + BK-066 phase 1: the preflight walker now also consults
  // the cross-device alias table and runs a four-tier enum tolerance
  // matcher. Successful auto-resolutions land on `info[]` and the
  // walker returns a normalized copy of the spec where alias + case/
  // whitespace substitutions have been collapsed onto the device's
  // canonical vocabulary. The writer downstream sees that normalized
  // spec, not the original, so it stays oblivious to the alias /
  // matcher entirely.
  const preflightStart = Date.now();
  const preflight = collectApplyPresetPreflight(workingSpec, descriptor);
  const structuralErrors = preflight.errors;
  if (structuralErrors.length > 0) {
    return {
      ok: false,
      steps: 0,
      duration_ms: Date.now() - preflightStart,
      validation_errors: structuralErrors,
      ...(args.recipe_id !== undefined ? { recipe_id: args.recipe_id } : {}),
      // Echo the materialized spec so the agent can see what the
      // recipe + overrides merge produced (useful when the failing
      // spec came from a recipe — without applied_spec the agent
      // can't see what was about to be written).
      applied_spec: workingSpec,
      device: descriptor.display_name,
    } as ApplyResult & { device: string };
  }
  // From here on, the canonical, alias-resolved spec is what we pass
  // downstream. Original `workingSpec` is left untouched.
  const normalizedSpec = preflight.normalized_spec;
  // Legacy per-device pre-MIDI validation pass. Catches translation
  // errors the unified-surface walk above doesn't model (e.g. AM4
  // multi-instance rejection). Throws DispatchError on first error;
  // surfaced as a single fallback `validation_errors[]` entry below
  // so the contract stays uniform.
  if (descriptor.writer.validatePreset !== undefined) {
    try {
      descriptor.writer.validatePreset(normalizedSpec, args.target_location);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A writer may throw a SpecValidationError carrying every problem it
      // found (gen-3 build planner: layout, duplicates, instance limits,
      // scene keys), so the agent fixes them in one follow-up call.
      const carried = err instanceof SpecValidationError ? err.errors : undefined;
      const errorsOut: ValidationError[] = carried !== undefined && carried.length > 0
        ? [...carried]
        : [{ path: 'spec', error: message }];
      return {
        ok: false,
        steps: 0,
        duration_ms: Date.now() - preflightStart,
        validation_errors: errorsOut,
        ...(args.recipe_id !== undefined ? { recipe_id: args.recipe_id } : {}),
        applied_spec: normalizedSpec,
        device: descriptor.display_name,
      } as ApplyResult & { device: string };
    }
  }
  // BK-071 structural type-knob applicability pre-flight: when a slot
  // specifies both a `type` enum value AND additional knobs, identify
  // any knob the picked type doesn't expose and surface it as a
  // structured `validation_info[]` entry (level: 'warning'). Closes the
  // H1 silent-no-op trap (e.g. reverb.type="Hall, Large" + reverb.time=6)
  // without violating display-first / user-agency. Devices without
  // findCompatibleTypes (II / III / Hydra today) get an empty array;
  // their existing dropped-param warning path remains.
  //
  // T-7 (2026-05-21): in addition to surfacing the warning, the
  // pre-flight now STRIPS the dropped knob from the spec before wire
  // dispatch. Previous behavior wrote the doomed knob on the wire and
  // let the device silently no-op it (wasted 50-300 ms per dropped
  // knob). The type itself is preserved (user agency); only the
  // type-incompatible knob is suppressed. Channel-Y inactive checks
  // and chain verification continue to walk the un-stripped
  // `normalizedSpec` so a full-channel filter doesn't accidentally
  // hide a channel-Y trap or a routing reference.
  const applicability = applyTypeKnobApplicabilityPreflight(normalizedSpec, descriptor);
  const applicabilityWarnings = applicability.warnings;
  const wireSpec = applicability.spec;
  // BK-077: channel-Y inactive pre-flight. Pure spec validation — when
  // a slot specifies channel-nested params but no scene in this spec
  // activates that channel for the block, the data writes but never
  // hits the audio path. Closes the BK-058 silent-failure class at the
  // spec-validation layer (the writer-side fix already preserves Y
  // data; this surfaces the trap before the agent reports false
  // success). Devices without channels/scenes get an empty array.
  const channelInactiveWarnings = collectChannelYInactiveWarnings(normalizedSpec, descriptor);

  // Safe-edit contract for target_location:
  //   - The buffer-dirty gate ALWAYS runs (target_location implies the
  //     active location is about to change, so unsaved edits would be
  //     lost without the gate).
  //   - The save step requires explicit save_authorized=true. Without
  //     it, the executor runs switch + apply only ("audition at
  //     target" — working buffer holds the new build at the target
  //     location; reversible by switching presets).
  //
  // Working-buffer-only mode (no target_location) skips both gates:
  // no navigation, no save, the user's audition stays at the current
  // active location.
  // Phase B: the dirty-gate read, the apply itself, and the read-after-write
  // chain verification ride ONE exclusive visit to the device — nothing can
  // interleave between the gate's answer and the writes it authorized, and
  // the chain check reads the state THIS apply produced.
  const { result, chain_integrity } = await withEndpoint(descriptor, async (ctx) => {
    // A target the writer would refuse is refused BEFORE the dirty guard, so
    // save_active_first never persists the active preset for an apply that
    // then sends nothing.
    if (args.target_location !== undefined && descriptor.writer.preflightApplyTarget) {
      const refusal = await descriptor.writer.preflightApplyTarget(ctx, args.target_location, { save: args.save_authorized === true });
      if (refusal !== undefined && refusal.length > 0) {
        const refused: ApplyResult = {
          ok: false,
          steps: 0,
          duration_ms: 0,
          validation_errors: refusal,
          warning: `apply_preset refused before any write (nothing was sent, the active preset was not saved): ${refusal.map((e) => e.error).join(' ')}`,
        };
        return { result: refused, chain_integrity: undefined as ApplyResult['chain_integrity'] };
      }
    }
    // Overwrite gate, shared with save_preset (overwriteGate.ts). Runs only when
    // this apply will PERSIST, and before the dirty guard so save_active_first
    // never fires for an apply that is then refused. A fresh build replaces the
    // stored preset even at the active location, so that is gated too.
    let overwriteNote: string | undefined;
    if (args.target_location !== undefined && args.save_authorized === true) {
      const gate = await runOverwriteGate(descriptor, ctx, args.target_location, {
        confirm_overwrite: args.confirm_overwrite,
        gateActiveLocation: true,
      });
      if (gate.kind === 'occupied' || gate.kind === 'unknown') {
        const what = gate.kind === 'occupied'
          ? `${gate.target_display} already holds "${gate.occupant_name}"${gate.is_active_location ? ' (the preset you have loaded)' : ''}, and saving this build there would replace it.`
          : `${descriptor.display_name} has no decoded way to read what is stored at ${gate.target_display}, so this server cannot tell whether it is empty or holds a preset the save would destroy.`;
        const refused: ApplyResult = {
          ok: false,
          steps: 0,
          duration_ms: 0,
          validation_errors: [{
            path: 'target_location',
            error: `REFUSING TO OVERWRITE: ${what} Nothing was sent.`,
            suggestions: ['confirm_overwrite: true (after the user agrees)', 'an empty target_location', 'save_authorized: false (audition only)'],
          }],
          warning:
            `apply_preset refused before any write (nothing was sent, the active preset was not saved): ${what} ` +
            'Confirm with the user, then call again with confirm_overwrite: true, pick an empty location, or audition without save_authorized.',
        };
        return { result: refused, chain_integrity: undefined as ApplyResult['chain_integrity'] };
      }
      if (gate.kind === 'precheck_failed') {
        overwriteNote = 'NOTE: could not pre-check the target for an existing preset before saving (the read failed); confirm with the user that nothing important was overwritten.';
      } else if (gate.kind === 'no_precheck' && args.confirm_overwrite !== true) {
        overwriteNote = `NOTE: ${descriptor.display_name} has no overwrite pre-check, so the target location was not scanned for an existing preset before saving. Confirm with the user that the target was free or intended.`;
      }
    }
    if (args.target_location !== undefined && descriptor.writer.guardActiveBufferOrSave) {
      const mode = args.on_active_preset_edited ?? 'warn';
      const guard = await descriptor.writer.guardActiveBufferOrSave(ctx, mode);
      if (!guard.proceed) {
        throw new DispatchError(
          'buffer_dirty',
          descriptor.display_name,
          guard.warningText ?? 'Navigation refused: active buffer has unsaved edits.',
        );
      }
    }
    // Always computed (not gated on target_location presence): a writer
    // that supports save-without-navigate (resolving the active location
    // explicitly) can honor it; one that doesn't simply ignores an unused
    // options.save on its working-buffer-only branch. Small, independent
    // consistency win — every writer sees the same options shape.
    const options = { save: args.save_authorized === true };
    // wireSpec === normalizedSpec when no knobs were stripped (common
    // case); otherwise it's a deep-copy with dropped knobs removed per
    // T-7. The writer never sees the suppressed knobs.
    const applied = await applyPreset(ctx, wireSpec, args.target_location, options);
    // BK-075: apply_preset can change which blocks are placed in the
    // working buffer; cached layout snapshot is now stale regardless of
    // target_location. Invalidate so the next set_param re-reads.
    invalidateBlockLayoutCache(descriptor.id);

    // BK-057: read-after-write chain integrity check. Runs when the caller
    // opted in (verify_chain: true), OR by default when the spec carries
    // explicit routing[] edges (a non-linear path is exactly where a broken
    // cable is most likely; ~50-100 ms on grid devices, trivial pass
    // elsewhere). Pass verify_chain: false to suppress. Only runs when the
    // apply itself succeeded; a failed apply has nothing to verify.
    const specHasRouting = (wireSpec as { routing?: readonly unknown[] }).routing !== undefined
      && ((wireSpec as { routing?: readonly unknown[] }).routing?.length ?? 0) > 0;
    const verifyChainRequested = args.verify_chain ?? specHasRouting;
    let chain = undefined as ApplyResult['chain_integrity'];
    if (applied.chain_integrity !== undefined) {
      // The writer already read the result back as part of the build (gen-3
      // fresh build); do not pay for a second read.
      chain = applied.chain_integrity;
    } else if (verifyChainRequested && applied.ok) {
      if (descriptor.writer.verifyChain !== undefined) {
        chain = await descriptor.writer.verifyChain(ctx, normalizedSpec);
      } else {
        chain = {
          ok: true,
          breaks: [],
          summary: `verify_chain: NOT VERIFIED on ${descriptor.display_name}: it has no read-after-write chain check (no chain-routing semantics, or no read-back wired).`,
          extra_round_trips: 0,
        };
      }
    }
    // A broken chain is a failed apply: the build sent, but the signal path
    // the spec asked for is not there.
    const chainChecked = chain !== undefined && !chain.ok && applied.ok
      ? {
          ...applied,
          ok: false,
          warning: `${applied.warning ? `${applied.warning} ` : ''}verify_chain FAILED: ${chain.summary}` +
            (applied.saved === true ? ' The preset WAS saved before this check ran; fix the routing and save again.' : ''),
        }
      : applied;
    const result = overwriteNote !== undefined && chainChecked.saved === true
      ? { ...chainChecked, info: [chainChecked.info, overwriteNote].filter((s): s is string => Boolean(s)).join(' ') }
      : chainChecked;
    return { result, chain_integrity: chain };
  }, { opName: 'apply_preset' });

  // Surface any BK-065 alias substitutions + BK-066 case/whitespace
  // resolutions on the success path so the agent learns the canonical
  // vocabulary. BK-071: also includes type-knob applicability warnings
  // for dropped params. Omit the field entirely when nothing was
  // resolved/dropped so the happy-path response stays unchanged.
  const combinedInfo: ValidationInfo[] = [
    ...preflight.info,
    ...applicabilityWarnings,
    ...channelInactiveWarnings,
  ];
  const validation_info = combinedInfo.length > 0 ? combinedInfo : undefined;

  return {
    ...result,
    ...(validation_info !== undefined ? { validation_info } : {}),
    ...(chain_integrity !== undefined ? { chain_integrity } : {}),
    // Echo the spec the writer consumed so the agent can confirm
    // what landed. Especially useful when the call used `recipe_id`
    // + `overrides` — without this echo the agent would have to
    // call get_preset to inspect the merged-and-applied state.
    applied_spec: wireSpec,
    ...(args.recipe_id !== undefined ? { recipe_id: args.recipe_id } : {}),
    device: descriptor.display_name,
  };
}

/**
 * Full lifecycle for `apply_setlist`. Iterates apply_preset across N
 * entries with up-front validation. Returns a structured per-entry
 * result envelope so callers can summarize partial-success batches.
 */
export async function executeApplySetlist(args: {
  port: string;
  entries: readonly SetlistEntrySpec[];
  options?: SetlistApplyOptions;
  on_active_preset_edited?: 'warn' | 'discard' | 'save_active_first';
}): Promise<ApplySetlistResult & { device: string }> {
  const descriptor = requireDevice(args.port);
  // Local so TS narrowing survives the withEndpoint closure below.
  const applySetlist = descriptor.writer.applySetlist;
  if (applySetlist === undefined) {
    throw new DispatchError(
      'capability_not_supported',
      descriptor.display_name,
      `apply_setlist is not implemented for ${descriptor.display_name}.`,
    );
  }
  if (!descriptor.capabilities.supports_save) {
    throw new DispatchError(
      'capability_not_supported',
      descriptor.display_name,
      `apply_setlist requires a device that supports save; ${descriptor.display_name} does not.`,
    );
  }
  if (args.entries.length === 0) {
    throw new DispatchError(
      'value_out_of_range',
      descriptor.display_name,
      `apply_setlist requires at least one entry.`,
    );
  }
  // Phase B: the dirty-gate read and the whole N-entry setlist run as one
  // exclusive visit — a setlist IS extended exclusive use of the device.
  const result = await withEndpoint(descriptor, async (ctx) => {
    // Multi-preset intent implies save authorization, but the dirty
    // gate still applies — discarding the active buffer's unsaved
    // edits is a separate concern from "the user asked to save N
    // new presets." Per docs/SAFE-EDIT-WORKFLOW.md scenario 5.
    if (descriptor.writer.guardActiveBufferOrSave) {
      const mode = args.on_active_preset_edited ?? 'warn';
      const guard = await descriptor.writer.guardActiveBufferOrSave(ctx, mode);
      if (!guard.proceed) {
        throw new DispatchError(
          'buffer_dirty',
          descriptor.display_name,
          guard.warningText ?? 'Setlist refused: active buffer has unsaved edits.',
        );
      }
    }
    return applySetlist(ctx, args.entries, args.options);
  }, { opName: 'apply_setlist' });
  // BK-075: setlist iterated applies; cached layout reflects whatever
  // state the LAST applied entry left behind. Safest is invalidate.
  invalidateBlockLayoutCache(descriptor.id);
  return { ...result, device: descriptor.display_name };
}

/**
 * BK-067 result envelope. Wraps the pure translator's output and adds
 * the apply-side fields when the dispatcher actually fires the
 * translated spec at the target device.
 */
export interface PortPresetResult extends TranslatePresetResult {
  /** Source device's display name. */
  source_device: string;
  /** Target device's display name. */
  target_device: string;
  /**
   * Present when the dispatcher applied the translated spec to the
   * target device. Carries the same envelope `executeApplyPreset`
   * returns (ok, steps, duration_ms, validation_info, ...).
   */
  apply_result?: ApplyResult & { device: string };
  /**
   * True when the dispatcher returned BEFORE firing any apply wire op.
   * Set by the `dry_run: true` flag or when `target_location` is
   * omitted (translator-only mode).
   */
  dry_run: boolean;
}

/**
 * BK-067 cross-device tone porting. Translates a `PresetSpec` from one
 * device's vocabulary to another (via `translatePresetSpec`) and,
 * optionally, applies it to the target device by handing the
 * translated spec to `executeApplyPreset`.
 *
 * Three modes (mirrors `apply_preset`'s gating):
 *
 *   1. `dry_run: true` OR no `target_location` → translator-only.
 *      Returns the translated spec + summary + warnings. No wire ops
 *      on either device.
 *   2. `target_location` without `save_authorized: true` → audition
 *      at target. Translator runs, then `executeApplyPreset` runs
 *      with `save_authorized: false` (navigate + apply, no save).
 *      Reversible by switching presets on the target device.
 *   3. `target_location` with `save_authorized: true` → translate +
 *      apply + save. Destructive. Use only when the user used
 *      explicit save-language.
 *
 * The source device is not touched. The translator is pure (no I/O),
 * so callers can use this in dry-run mode without any device
 * connected.
 *
 * Source reads are wired for gen-3: pass `source_location` and the
 * dispatcher dumps the stored preset from the source device, decodes
 * it, and uses it as the source spec. For any other source device the
 * caller supplies `source_spec` directly, constructed via the existing
 * read tools (`get_block_layout`, `get_param`, `get_params`) before
 * calling `port_preset`.
 */
export async function executePortPreset(args: {
  source_port: string;
  source_spec?: PresetSpec;
  /**
   * gen-3 source only: read a STORED preset by integer number from the source
   * device, decode it, and use it as the source spec. Exactly one of
   * source_spec / source_location must be given.
   */
  source_location?: string | number;
  target_port: string;
  target_location?: string | number;
  dry_run?: boolean;
  save_authorized?: boolean;
  on_active_preset_edited?: 'warn' | 'discard' | 'save_active_first';
}): Promise<PortPresetResult> {
  const sourceDescriptor = requireDevice(args.source_port);
  const targetDescriptor = requireDevice(args.target_port);
  // Same-device port_preset is a no-op route. Surface as a soft error
  // so callers don't accidentally use this tool when they meant apply_preset.
  if (sourceDescriptor.id === targetDescriptor.id) {
    throw new DispatchError(
      'value_out_of_range',
      sourceDescriptor.display_name,
      `port_preset source and target are the same device (${sourceDescriptor.display_name}). Use apply_preset instead.`,
    );
  }

  // Cross-preset-class translations have no meaningful surface — a
  // guitar-modeler preset (blocks, signal-chain slots, scenes/channels)
  // doesn't map to a synth voice preset (oscillators, filters, envelopes,
  // mod matrix). The translator would accept the input silently and
  // produce nonsense output that fails at apply time. Bug G in the
  // alpha.13 report. Defaults `preset_class: 'layout'` when omitted on
  // the descriptor (mirrors the existing default in DeviceDescriptor).
  const sourceClass = sourceDescriptor.preset_class ?? 'layout';
  const targetClass = targetDescriptor.preset_class ?? 'layout';
  if (sourceClass !== targetClass) {
    throw new DispatchError(
      'value_out_of_range',
      sourceDescriptor.display_name,
      `translate_preset cannot cross preset classes: ` +
      `${sourceDescriptor.display_name} is preset_class="${sourceClass}", ` +
      `${targetDescriptor.display_name} is preset_class="${targetClass}". ` +
      `A guitar-modeler preset (slots, blocks, scenes) and a synth-voice preset ` +
      `(oscillators, filters, envelopes) don't share a meaningful translation surface. ` +
      `Build the target preset directly with apply_preset / apply_patch instead.`,
      {
        retry_action: `Pick a target_port whose preset_class matches "${sourceClass}", or build the target preset from scratch with apply_preset / apply_patch. Source class: ${sourceClass}; target class: ${targetClass}.`,
      },
    );
  }

  // Resolve the source spec: either supplied directly, or read + decoded from a
  // stored gen-3 preset (source_location). Exactly one must be given.
  let sourceSpec = args.source_spec;
  const sourceNotes: string[] = [];
  if (sourceSpec === undefined) {
    if (args.source_location === undefined) {
      throw new DispatchError(
        'value_out_of_range',
        sourceDescriptor.display_name,
        'translate_preset needs either source_spec (the preset in the source device\'s vocabulary) ' +
          'or source_location (a stored gen-3 preset number to read + decode). Neither was given.',
      );
    }
    // Local so TS narrowing survives the withEndpoint closure below.
    const readSourcePreset = sourceDescriptor.reader.getPreset;
    if (readSourcePreset === undefined) {
      throw new DispatchError(
        'capability_not_supported',
        sourceDescriptor.display_name,
        `translate_preset(source_location) reads the source preset via get_preset, which ${sourceDescriptor.display_name} does not implement. Pass source_spec directly.`,
      );
    }
    const loc =
      typeof args.source_location === 'number'
        ? args.source_location
        : Number.parseInt(String(args.source_location), 10);
    if (!Number.isInteger(loc) || loc < 0) {
      throw new DispatchError(
        'bad_location',
        sourceDescriptor.display_name,
        `translate_preset: source_location must be a non-negative integer preset number, got ${JSON.stringify(args.source_location)}.`,
      );
    }
    // Phase B: the SOURCE read takes its endpoint's lock and RELEASES it
    // before the target apply below acquires the target's — sequential,
    // never nested, per the arbiter's multi-endpoint rule.
    const snapshot = await withEndpoint(sourceDescriptor,
      (ctx) => readSourcePreset(ctx, { location: loc }),
      { opName: 'translate_preset (source read)' });
    if (snapshot.whole_preset === undefined) {
      throw new DispatchError(
        'capability_not_supported',
        sourceDescriptor.display_name,
        `translate_preset(source_location) currently supports gen-3 sources (Axe-Fx III / FM3 / FM9), which decode a stored preset into a full structure. ${sourceDescriptor.display_name} returned no decoded whole_preset for location ${loc}. Read the preset with the source device's read tools and pass source_spec directly.`,
      );
    }
    const built = gen3WholePresetToSpec(snapshot.whole_preset);
    sourceSpec = built.spec;
    sourceNotes.push(...built.notes);
  } else if (args.source_location !== undefined) {
    throw new DispatchError(
      'value_out_of_range',
      sourceDescriptor.display_name,
      'translate_preset: pass either source_spec OR source_location, not both.',
    );
  }

  const translation = translatePresetSpec(
    sourceDescriptor,
    sourceSpec,
    targetDescriptor,
  );
  // Surface the source-decode notes alongside the translator's own warnings.
  const mergedTranslation =
    sourceNotes.length > 0
      ? { ...translation, warnings: [...sourceNotes, ...translation.warnings] }
      : translation;

  // Translator-only modes: no apply, just return the translated spec.
  const translatorOnly =
    args.dry_run === true || args.target_location === undefined;
  if (translatorOnly || !mergedTranslation.ok) {
    return {
      ...mergedTranslation,
      source_device: sourceDescriptor.display_name,
      target_device: targetDescriptor.display_name,
      dry_run: true,
    };
  }

  // Apply path: hand the translated spec to executeApplyPreset, which
  // re-runs preflight on the target descriptor (catches any gap the
  // translator couldn't bridge — unknown blocks, unmappable enums) and
  // enforces the safe-edit gates the same as direct apply_preset.
  const applyResult = await executeApplyPreset({
    port: args.target_port,
    spec: mergedTranslation.applied_spec,
    target_location: args.target_location,
    save_authorized: args.save_authorized,
    on_active_preset_edited: args.on_active_preset_edited,
  });

  return {
    ...mergedTranslation,
    source_device: sourceDescriptor.display_name,
    target_device: targetDescriptor.display_name,
    apply_result: applyResult,
    dry_run: false,
  };
}
