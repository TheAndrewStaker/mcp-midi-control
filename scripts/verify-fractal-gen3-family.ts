/**
 * Verify the modern Fractal family factory (Axe-Fx III / FM3 / FM9).
 *
 * No hardware. Guards the two things the family factory must get right:
 *   1. Each device emits ITS OWN model byte on every wire builder
 *      (III 0x10, FM3 0x11, FM9 0x12) — the core promise of the
 *      model-byte-parameterized codec. A regression here would send FM3
 *      frames with the III's model byte (silently ignored by the FM3).
 *   2. Each descriptor advertises the right shape + support_tier, and its
 *      example_spec fits its grid (FM3 is 4×4, not 4×14).
 *
 * Run:  npx tsx scripts/verify-fractal-gen3-family.ts
 */

import { createGen3Sim } from './_lib/gen3-stateful-sim.js';
import { buildGen3StatusDumpFrame } from '../packages/fractal-gen3/dist/simResponders.js';
import {
  AXEFX3_DESCRIPTOR,
  FM3_DESCRIPTOR,
  FM9_DESCRIPTOR,
  VP4_DESCRIPTOR,
  MODERN_FRACTAL_DESCRIPTORS,
} from '@mcp-midi-control/fractal-gen3/device.js';
import { devicePrintDecimals, SIGNED_RAW_SEMITONE_PARAMS } from '@mcp-midi-control/fractal-gen3/catalog.js';
import {
  encode16to3,
  huffmanCompress,
  computeRawPatchCrc,
} from '@mcp-midi-control/fractal-gen3/presetHuffman.js';
import {
  createModernFractalCodec,
  resolveEffectId,
  packValue16,
  PARAMS_BY_FAMILY,
  resolveGen3EnumOrdinal,
  encode5SeptetFloat32,
  decode5SeptetFloat32,
  buildRenamePreset,
  buildSetSceneName,
  type Param,
} from 'fractal-midi/gen3/axe-fx-iii';
import { mockConnect } from '@mcp-midi-control/core/midi/transport.js';
import { makeGen3BroadcastMockResponder } from '@mcp-midi-control/fractal-gen3/parityMock.js';
import { FM3_PARAMS_BY_FAMILY } from 'fractal-midi/gen3/fm3';
import { FM9_PARAMS_BY_FAMILY } from 'fractal-midi/gen3/fm9';
import {
  VP4_PARAMS_BY_FAMILY,
  buildVp4GetStructureBlob,
  parseVp4StructureBlob,
} from 'fractal-midi/gen3/vp4';
import type { DeviceDescriptor } from '@mcp-midi-control/core/protocol-generic/types.js';
import { DispatchError } from '@mcp-midi-control/core/protocol-generic/types.js';
import { encodeValue, resolveBlockName } from '@mcp-midi-control/core/protocol-generic/dispatcher/resolvers.js';
import { resolveSetBlockType } from '@mcp-midi-control/core/protocol-generic/dispatcher/layout.js';
import { assertInstanceSupported } from '@mcp-midi-control/core/protocol-generic/dispatcher/core.js';
import { collectPhantomParamWarnings, unplacedReadWarning } from '@mcp-midi-control/core/protocol-generic/dispatcher/params.js';
import { _resetBlockLayoutCacheForTests } from '@mcp-midi-control/core/protocol-generic/dispatcher/blockLayoutCache.js';
import {
  clearRegistry,
  registerDevice,
  resolveDevice,
} from '@mcp-midi-control/core/protocol-generic/registry.js';
import { AM4_DESCRIPTOR } from '@mcp-midi-control/am4/descriptor.js';
import { AXEFX2_DESCRIPTOR } from '@mcp-midi-control/fractal-gen2/descriptor.js';
import { markDirty, markClean, isDirty } from '@mcp-midi-control/core/server-shared/bufferDirty.js';
import { wrapWithDirtyClassification } from '@mcp-midi-control/fractal-gen3/midi.js';

let failures = 0;
function check(label: string, cond: boolean, detail?: string): void {
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.log(`  ✗ ${label}${detail ? `  — ${detail}` : ''}`);
  }
}

function fractalChecksum(bytes: readonly number[]): number {
  // XOR of F0 through the last payload byte (everything except checksum + F7).
  let x = 0;
  for (let i = 0; i < bytes.length - 2; i++) x ^= bytes[i];
  return x & 0x7f;
}

function frameIsWellFormed(bytes: readonly number[], modelByte: number): { ok: boolean; why?: string } {
  if (bytes[0] !== 0xf0) return { ok: false, why: 'no F0 start' };
  if (bytes[bytes.length - 1] !== 0xf7) return { ok: false, why: 'no F7 end' };
  if (!(bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x74)) return { ok: false, why: 'bad Fractal prefix' };
  if (bytes[4] !== modelByte) return { ok: false, why: `model byte ${bytes[4].toString(16)} ≠ ${modelByte.toString(16)}` };
  const expectedCs = fractalChecksum(bytes);
  if (bytes[bytes.length - 2] !== expectedCs) return { ok: false, why: 'checksum mismatch' };
  return { ok: true };
}

// ── 1. Codec model-byte goldens (direct) ───────────────────────────
console.log('Codec emits the correct model byte per device:');
for (const { name, modelByte } of [
  { name: 'Axe-Fx III', modelByte: 0x10 },
  { name: 'FM3', modelByte: 0x11 },
  { name: 'FM9', modelByte: 0x12 },
  { name: 'VP4', modelByte: 0x14 },
]) {
  const codec = createModernFractalCodec(modelByte);
  for (const [op, frame] of [
    ['buildSetScene(0)', codec.buildSetScene(0)],
    ['buildSetParameter(66,0,100)', codec.buildSetParameter(66, 0, 100)],
    ['buildSetBypass(66,true)', codec.buildSetBypass(66, true)],
    ['buildStorePreset(5)', codec.buildStorePreset(5)],
  ] as const) {
    const r = frameIsWellFormed(frame, modelByte);
    check(`${name} ${op} → model 0x${modelByte.toString(16)} + valid checksum`, r.ok, r.why);
  }
}

// ── 2. Descriptor wire routing (full chain: catalog resolve → codec) ─
console.log('\nDescriptor writer.buildSetParam routes through the right model byte:');
for (const { desc, modelByte } of [
  { desc: AXEFX3_DESCRIPTOR, modelByte: 0x10 },
  { desc: FM3_DESCRIPTOR, modelByte: 0x11 },
  { desc: FM9_DESCRIPTOR, modelByte: 0x12 },
]) {
  const frame = desc.writer.buildSetParam!('reverb', 'type', 100);
  const r = frameIsWellFormed(frame, modelByte);
  check(`${desc.id} set_param(reverb.type) → model 0x${modelByte.toString(16)}`, r.ok, r.why);
  // Ordinal 0 on the discrete form (sub 09 00, value 0) is the zeroed GET and
  // does nothing on the device, so it must go out as a continuous 0.0 (sub 52).
  const zero = desc.writer.buildSetParam!('reverb', 'type', 0);
  const one = desc.writer.buildSetParam!('reverb', 'type', 1);
  check(`${desc.id} reverb.type ordinal 0 rides sub 52 (continuous 0.0)`, zero[6] === 0x52, `sub=0x${zero[6]?.toString(16)}`);
  check(`${desc.id} reverb.type ordinal 1 rides sub 09 (discrete)`, one[6] === 0x09, `sub=0x${one[6]?.toString(16)}`);
  // Cab IR index: bounded by the cache's 0..1023 window, not the highest
  // ordinal a roundtrip happened to visit (FM9 fw 12 set 315 on hardware).
  const cabType = desc.blocks['cab']?.params['type1'];
  let cab315: number | undefined;
  let cab1024Refused = false;
  try { cab315 = cabType?.encode(315) as number; } catch { /* refused */ }
  try { cabType?.encode(1024); } catch { cab1024Refused = true; }
  check(`${desc.id} cab.type1 accepts 315 and refuses 1024`, cab315 === 315 && cab1024Refused, `315→${cab315}`);
}

// ── 2a2. Reverb-type set-by-name (write leg, capture-backed) ────────
//
// The gen-3 reverb TYPE set value = the read-roster ORDINAL (a discrete SET
// sends float32(ordinal) @ pos 12, 2026-06-08). EVERY type sets by name with no
// capture — encode resolves a name to the same ordinal decode labels with. No
// raw-id space; the old 524/529 were float32(ordinal) misread at pos 15. Read
// (decode ordinal→label) is unchanged. Shared across III/FM3/FM9 (one codec).
console.log('\nReverb-type set-by-name (read-roster ordinal = the float32 set value):');
for (const desc of [AXEFX3_DESCRIPTOR, FM3_DESCRIPTOR, FM9_DESCRIPTOR]) {
  const schema = desc.blocks['reverb']?.params['type'];
  check(
    `${desc.id} reverb.type wire_kind = discrete`,
    schema?.wire_kind === 'discrete',
    `wire_kind: ${schema?.wire_kind}`,
  );
  check(
    `${desc.id} set reverb.type "Spring, Medium" → ordinal 16`,
    encodeValue(desc, 'reverb', 'type', 'Spring, Medium') === 16,
  );
  check(
    `${desc.id} set reverb.type "Hall, Music" → ordinal 45`,
    encodeValue(desc, 'reverb', 'type', 'Hall, Music') === 45,
  );
  check(
    `${desc.id} set reverb.type "spring, medium" (case/space tolerant) → 16`,
    encodeValue(desc, 'reverb', 'type', 'spring, medium') === 16,
  );
  // AM4 arrays use "Category, Modifier" order; accept the natural reversed phrasing too.
  check(
    `${desc.id} set reverb.type "Medium Spring" (reversed order) → 16`,
    encodeValue(desc, 'reverb', 'type', 'Medium Spring') === 16,
  );
  check(
    `${desc.id} set reverb.type "Music Hall" (reversed order) → 45`,
    encodeValue(desc, 'reverb', 'type', 'Music Hall') === 45,
  );
  // Previously "capture-blocked": now sets by name like every other type.
  check(
    `${desc.id} set reverb.type "Room, Small" → ordinal 0 (was capture-blocked, now resolves)`,
    encodeValue(desc, 'reverb', 'type', 'Room, Small') === 0,
  );
  check(
    `${desc.id} set reverb.type 16 (numeric ordinal passthrough) → 16`,
    encodeValue(desc, 'reverb', 'type', 16) === 16,
  );
  // FM9 (cache-mined) and FM3 (editor UI data) carry device-true reverb rosters:
  // adjective-first labels. The III still borrows AM4 REVERB_TYPES noun-first names.
  const expRev16 = 'Medium Spring';
  check(
    `${desc.id} reverb.type decode(16) → "${expRev16}" (read leg intact)`,
    schema?.decode(16) === expRev16,
  );
}

// ── 2a-bis. FM9 device-true amp model names (per-device enum override) ──
//
// The amp roster (DISTORT_TYPE) is device-specific, so the family-shared
// overlay leaves it numeric. FM9 binds a PARTIAL device-true table captured
// from hardware (read-leg ordinals: 264=SV Bass 1, 65=SV Bass 2, 179=Texas
// Star Clean). Decode labels those ordinals, passes unknown ones through as
// numbers, and never leaks onto III/FM3 (whose amp rosters differ). The ordinal
// IS the discrete-SET value, so these set by name too (float32(ordinal)).
console.log('\nFM9 amp model names (per-device enum override, partial):');
{
  const ampSchema = FM9_DESCRIPTOR.blocks['amp']?.params['type'];
  check('FM9 amp.type schema exists', ampSchema !== undefined, `blocks.amp.params.type missing`);
  check('FM9 amp.type decode(264) → "SV Bass 1"', ampSchema?.decode(264) === 'SV Bass 1', `got ${ampSchema?.decode(264)}`);
  check('FM9 amp.type decode(65) → "SV Bass 2"', ampSchema?.decode(65) === 'SV Bass 2', `got ${ampSchema?.decode(65)}`);
  check('FM9 amp.type decode(179) → "Texas Star Clean"', ampSchema?.decode(179) === 'Texas Star Clean', `got ${ampSchema?.decode(179)}`);
  check('FM9 amp.type decode(9999) → 9999 (unknown ordinal passes through, partial table)', ampSchema?.decode(9999) === 9999, `got ${ampSchema?.decode(9999)}`);
  // P1: the shared gen-3 read roster names amps on ALL of III/FM3/FM9. The
  // amp model ordinal space is family-wide (one effect codec): every shared
  // ordinal agrees across III/FM3/FM9, and the factory-correlated base is now
  // unioned with the device-true FM9 cache roster (== Fractal wiki), so the
  // formerly-unnamed ordinals (e.g. 65="SV Bass 2") name on III/FM3 too. These
  // additions are evidence-strong (device cache + wiki agree) but untested on
  // III/FM3 hardware — community-beta, like the rest of the gen-3 amp roster.
  const iiiAmp = AXEFX3_DESCRIPTOR.blocks['amp']?.params['type'];
  check('III amp.type decode(264) → "SV Bass 1" (shared gen-3 read roster)', iiiAmp?.decode(264) === 'SV Bass 1', `got ${iiiAmp?.decode(264)}`);
  check('III amp.type decode(65) → "SV Bass 2" (complete shared gen-3 amp roster)', iiiAmp?.decode(65) === 'SV Bass 2', `got ${iiiAmp?.decode(65)}`);
  // Set-by-name now works for amps too: the read ordinal IS the set value.
  check('FM9 amp.type 264 numeric passthrough → 264', encodeValue(FM9_DESCRIPTOR, 'amp', 'type', 264) === 264);
  check('FM9 set amp.type "SV Bass 1" by name → ordinal 264 (set-by-name unblocked)',
    encodeValue(FM9_DESCRIPTOR, 'amp', 'type', 'SV Bass 1') === 264);
}

// ── 2b. Device-true paramIds (NOT reused from the III) ──────────────
//
// paramIds are firmware-specific ordinals. Reusing the III's would mis-
// address FM3 6.9% / FM9 18.6% of shared params (silent wrong-knob
// writes). These checks lock that the FM catalogs are device-true: the
// SAME (block, param) resolves to a DIFFERENT paramId than the III where
// the device's own editor binary says it should, and the wire frame
// carries the device-true id.
console.log('\nDevice-true paramIds (FM catalogs are NOT the III\'s):');
{
  const delayEffectId = resolveEffectId('delay', 1);
  // Expected delay.time paramId per device's own binary scan (III=2).
  for (const { desc, modelByte, pid } of [
    { desc: AXEFX3_DESCRIPTOR, modelByte: 0x10, pid: 2 },
    { desc: FM3_DESCRIPTOR, modelByte: 0x11, pid: 8 },
    { desc: FM9_DESCRIPTOR, modelByte: 0x12, pid: 12 },
  ]) {
    const codec = createModernFractalCodec(modelByte);
    const got = desc.writer.buildSetParam!('delay', 'time', 100);
    // delay.time is a CONTINUOUS knob → sub 52 00 + float32(wire/65534).
    const want = codec.buildSetParameterContinuous(delayEffectId, pid, 100 / 65534);
    check(
      `${desc.id} set_param(delay.time) encodes device-true paramId ${pid}`,
      JSON.stringify(got) === JSON.stringify(want),
      `got ${JSON.stringify(got)}`,
    );
  }
  // The FM frames must DIFFER from the III's paramId encoding (proves no
  // accidental III-catalog reuse). Compare param-address bytes only by
  // re-encoding the III's pid=2 under each FM model byte.
  for (const { desc, modelByte } of [
    { desc: FM3_DESCRIPTOR, modelByte: 0x11 },
    { desc: FM9_DESCRIPTOR, modelByte: 0x12 },
  ]) {
    const codec = createModernFractalCodec(modelByte);
    const got = desc.writer.buildSetParam!('delay', 'time', 100);
    const iiiReuse = codec.buildSetParameterContinuous(delayEffectId, 2, 100 / 65534); // III pid under FM model byte
    check(
      `${desc.id} set_param(delay.time) is NOT the III-reused paramId (2)`,
      JSON.stringify(got) !== JSON.stringify(iiiReuse),
    );
  }

  // Catalog-wide regression guard: many shared symbols must diverge from
  // the III. A swap back to the III catalog would drop this to ~0.
  function strip(family: string, name: string): string {
    const p = `${family}_`;
    return name.startsWith(p) ? name.slice(p.length) : name;
  }
  function divergence(
    devPBF: Readonly<Record<string, readonly Param[]>>,
  ): { shared: number; diff: number } {
    let shared = 0;
    let diff = 0;
    for (const fam of Object.keys(devPBF)) {
      const iii = PARAMS_BY_FAMILY[fam];
      if (!iii) continue;
      const iiiById = new Map(iii.map((p) => [strip(fam, p.name), p.paramId]));
      for (const p of devPBF[fam]) {
        const key = strip(fam, p.name);
        if (iiiById.has(key)) {
          shared++;
          if (iiiById.get(key) !== p.paramId) diff++;
        }
      }
    }
    return { shared, diff };
  }
  const fm3div = divergence(FM3_PARAMS_BY_FAMILY);
  const fm9div = divergence(FM9_PARAMS_BY_FAMILY);
  check(
    `FM3 catalog diverges from III on >=50 shared paramIds (got ${fm3div.diff}/${fm3div.shared})`,
    fm3div.diff >= 50,
  );
  check(
    `FM9 catalog diverges from III on >=100 shared paramIds (got ${fm9div.diff}/${fm9div.shared})`,
    fm9div.diff >= 100,
  );
}

// ── 3. Descriptor shape + support_tier ──────────────────────────────
console.log('\nDescriptor capabilities:');
const expected = [
  { desc: AXEFX3_DESCRIPTOR, id: 'axe-fx-iii', rows: 6, cols: 14 },
  { desc: FM3_DESCRIPTOR, id: 'fm3', rows: 4, cols: 12 },
  { desc: FM9_DESCRIPTOR, id: 'fm9', rows: 6, cols: 14 },
];
for (const { desc, id, rows, cols } of expected) {
  const c = desc.capabilities;
  check(`${id} id matches`, desc.id === id);
  check(`${id} support_tier = community-beta`, c.support_tier === 'community-beta', String(c.support_tier));
  check(`${id} grid ${rows}×${cols}`, c.grid?.rows === rows && c.grid?.cols === cols, JSON.stringify(c.grid));
  check(`${id} scene_count 8`, c.scene_count === 8, String(c.scene_count));
  check(`${id} channels A/B/C/D`, JSON.stringify(c.channel_names) === JSON.stringify(['A', 'B', 'C', 'D']));
  // Meaningful floor (the family has ~50 blocks; a near-empty roster means
  // the catalog failed to load). The III's exact count is pinned separately
  // by verify-axe-fx-iii-identity.
  check(`${id} block roster is substantial (>=40)`, Object.keys(desc.blocks).length >= 40, String(Object.keys(desc.blocks).length));
  check(`${id} carries a verification note`, typeof c.verification === 'string' && c.verification.length > 0);
}

// ── 4. example_spec fits the device grid ────────────────────────────
console.log('\nexample_spec slots fit the grid:');
function exampleFitsGrid(desc: DeviceDescriptor): { ok: boolean; why?: string } {
  const grid = desc.capabilities.grid;
  if (!grid || !desc.example_spec) return { ok: false, why: 'missing grid or example_spec' };
  for (const slot of desc.example_spec.slots) {
    if (typeof slot.slot !== 'object') return { ok: false, why: 'non-grid slot ref' };
    if (slot.slot.row < 1 || slot.slot.row > grid.rows) return { ok: false, why: `row ${slot.slot.row} out of 1..${grid.rows}` };
    if (slot.slot.col < 1 || slot.slot.col > grid.cols) return { ok: false, why: `col ${slot.slot.col} out of 1..${grid.cols}` };
  }
  return { ok: true };
}
for (const { desc, id } of expected) {
  const r = exampleFitsGrid(desc);
  check(`${id} example_spec within grid`, r.ok, r.why);
}

// ── 5. Central descriptor list ──────────────────────────────────────
console.log('\nMODERN_FRACTAL_DESCRIPTORS central list:');
check('lists exactly 4 devices', MODERN_FRACTAL_DESCRIPTORS.length === 4, String(MODERN_FRACTAL_DESCRIPTORS.length));
check(
  'ids = axe-fx-iii, fm3, fm9, vp4 (III first for registration order)',
  JSON.stringify(MODERN_FRACTAL_DESCRIPTORS.map((d) => d.id)) === JSON.stringify(['axe-fx-iii', 'fm3', 'fm9', 'vp4']),
  JSON.stringify(MODERN_FRACTAL_DESCRIPTORS.map((d) => d.id)),
);

// ── 6. Port routing (the AM4 catch-all collision landmine) ─────────
//
// AM4's port_match is /Fractal/i — a catch-all that ALSO matches a port
// enumerating as "Fractal Audio FM9". The modern family MUST register
// before AM4 so the narrower /fm ?9/ etc. win the registration-order
// tiebreak. A routing regression here sends FM9 commands out with AM4's
// model byte (0x15) — a silent no-op on the FM9. This locks the contract.
console.log('\nPort resolution (registered in server-all order: modern family before AM4):');
clearRegistry();
for (const d of MODERN_FRACTAL_DESCRIPTORS) registerDevice(d);
registerDevice(AXEFX2_DESCRIPTOR);
registerDevice(AM4_DESCRIPTOR);

for (const [port, expectedId] of [
  // Exact id (the path the agent normally uses).
  ['fm3', 'fm3'],
  ['fm9', 'fm9'],
  ['axe-fx-iii', 'axe-fx-iii'],
  // Raw OS port names — pattern scan, registration-order tiebreak.
  ['FM9', 'fm9'],
  ['FM3', 'fm3'],
  ['VP4', 'vp4'],
  ['Fractal Audio FM9', 'fm9'],     // must NOT fall through to AM4's /Fractal/i
  ['Fractal Audio FM3', 'fm3'],
  ['Fractal Audio VP4', 'vp4'],     // must NOT fall through to AM4's /Fractal/i
  ['Axe-Fx III', 'axe-fx-iii'],
  ['Fractal AM4', 'am4'],           // AM4 still resolves (no FM/III/VP pattern matches)
] as const) {
  const got = resolveDevice(port)?.id;
  check(`resolveDevice("${port}") → ${expectedId}`, got === expectedId, `got ${got}`);
}

// ── 7. Writer-level behavior (grid bounds, scene bounds, save gate) ─
//
// These drive the actual DeviceWriter against a fake connection. The
// fake's receiveSysExMatching rejects immediately (simulating "no device
// rejection within the window" → write accepted) so the accept paths
// don't hang; setBlock/guard paths that throw or return early never reach it.
function fakeCtx() {
  const sent: number[][] = [];
  const ctx = {
    conn: {
      send: (b: number[]) => { sent.push(b); },
      receiveSysExMatching: () => Promise.reject(new Error('mock-timeout')),
      onMessage: () => () => {},
      close: () => {},
    },
    // descriptor is unused by the paths under test.
  } as unknown as Parameters<NonNullable<DeviceDescriptor['writer']['setBlock']>>[0];
  return { ctx, sent };
}

async function writerChecks(): Promise<void> {
  console.log('\nWriter-level behavior:');

  // FM3 4x12 (wire-confirmed 4 rows; 12 cols per FM3-Edit + official specs).
  // col 14 is outside (>12) and must throw without hitting the wire; col 12 is
  // now IN-grid (it was wrongly rejected when cols was 4).
  {
    const { ctx, sent } = fakeCtx();
    let threw = false;
    try {
      await FM3_DESCRIPTOR.writer.setBlock!(ctx, { row: 1, col: 14 }, { block_type: 'reverb' });
    } catch { threw = true; }
    check('FM3 set_block {row:1,col:14} throws (outside 4x12 grid)', threw);
    check('FM3 out-of-grid set_block emits NO wire frame', sent.length === 0, `sent ${sent.length}`);

    const { ctx: ctx2 } = fakeCtx();
    let ok12 = false;
    // set_block has no positive ack; an in-grid placement that isn't rejected
    // returns unconfirmed (sent, verify on device), not acked. "Accepted" = sent
    // without a 0x64 rejection / throw.
    try { const r12 = await FM3_DESCRIPTOR.writer.setBlock!(ctx2, { row: 4, col: 12 }, { block_type: 'reverb' }); ok12 = r12.acked === true || r12.unconfirmed === true; } catch { ok12 = false; }
    check('FM3 set_block {row:4,col:12} accepted (12-col grid)', ok12);

    // FM3 (4-row) places via a sub=0x30 cell-select THEN the sub=0x32 insert —
    // the FM3 ignores the insert's cell without the prior cursor move (ForgeFX
    // live-confirmed on hardware 2026-06-27). The sub-action is payload byte 0
    // (frame index 6); both frames carry the FM3 model byte 0x11.
    // Since 2026-11-25 set_block reads the live grid (sub=0x2E) before and
    // after the insert; drop those reads so the write frames compare alone.
    const { ctx: ctx3, sent: sent3All } = fakeCtx();
    await FM3_DESCRIPTOR.writer.setBlock!(ctx3, { row: 2, col: 3 }, { block_type: 'reverb' });
    const sent3 = sent3All.filter((f) => f[6] !== 0x2e);
    check('FM3 set_block reads the grid before and after the insert', sent3All.filter((f) => f[6] === 0x2e).length === 2);
    check('FM3 set_block emits sub=0x30 select THEN sub=0x32 insert (two frames)',
      sent3.length === 2 && sent3[0][6] === 0x30 && sent3[1][6] === 0x32,
      JSON.stringify(sent3.map((f) => `0x${f[6]?.toString(16)}`)));
    check('FM3 select+insert both carry model byte 0x11', sent3.every((f) => f[4] === 0x11));
  }

  // Axe-Fx III (6-row): select THEN insert too. The FM9 fw 12 inserts at the
  // edit cursor without the select (issue #23), and the editors always send it.
  {
    const { ctx, sent: sentAll } = fakeCtx();
    try { await AXEFX3_DESCRIPTOR.writer.setBlock!(ctx, { row: 1, col: 1 }, { block_type: 'reverb' }); } catch { /* ignore */ }
    const sent = sentAll.filter((f) => f[6] !== 0x2e);
    check('III set_block emits sub=0x30 select THEN sub=0x32 insert (two frames)',
      sent.length === 2 && sent[0][6] === 0x30 && sent[1][6] === 0x32, JSON.stringify(sent.map((f) => `0x${f[6]?.toString(16)}`)));
  }

  // FM9 6x14: the same col 14 is IN-grid and must be accepted + emit model 0x12.
  {
    const { ctx, sent } = fakeCtx();
    let ok = false;
    try {
      const r = await FM9_DESCRIPTOR.writer.setBlock!(ctx, { row: 1, col: 14 }, { block_type: 'reverb' });
      ok = r.acked === true || r.unconfirmed === true; // sent, not rejected (no positive ack)
    } catch { ok = false; }
    check('FM9 set_block {row:1,col:14} accepted (within 6x14 grid)', ok);
    check('FM9 in-grid set_block emitted model-0x12 select + insert', sent.filter((f) => f[6] !== 0x2e).length === 2 && sent.every((f) => f[4] === 0x12), JSON.stringify(sent.map((f) => f.slice(0, 7))));
  }

  // apply_preset(target_location) honors save_authorization: the store envelope
  // (fn=0x01 sub=0x26) is DESTRUCTIVE flash, so it fires ONLY when options.save.
  // A target WITHOUT save is a reversible audition and must emit NO store frame.
  {
    const isStore = (f: number[]): boolean => f[5] === 0x01 && f[6] === 0x26;
    const emptySpec = { slots: [] } as Parameters<NonNullable<DeviceDescriptor['writer']['applyPreset']>>[1];

    const { ctx, sent } = fakeCtx();
    await FM9_DESCRIPTOR.writer.applyPreset!(ctx, emptySpec, 5, { save: false });
    check('FM9 apply_preset(target, save_authorized:false) = audition: NO store envelope',
      sent.filter(isStore).length === 0, `store frames: ${sent.filter(isStore).length}`);

    // A save now needs a build that verified, so this leg runs against the
    // stateful sim (a silent mock correctly never saves). Location 5 is empty.
    const sim = createGen3Sim({ modelByte: 0x12, rows: 6, cols: 14, presetNumber: 2, stored: { 5: '<EMPTY>' } });
    const saveSpec = { slots: [{ slot: { row: 2, col: 2 }, block_type: 'amp' }] } as Parameters<NonNullable<DeviceDescriptor['writer']['applyPreset']>>[1];
    await FM9_DESCRIPTOR.writer.applyPreset!(sim.ctx, saveSpec, 5, { save: true });
    const sent2 = sim.sent.map((x) => x.bytes);
    check('FM9 apply_preset(target, save_authorized:true) emits exactly one store envelope (fn=0x01 sub=0x26)',
      sent2.filter(isStore).length === 1, `store frames: ${sent2.filter(isStore).length}`);
    const { ctx: ctx3, sent: sent3 } = fakeCtx();
    await FM9_DESCRIPTOR.writer.applyPreset!(ctx3, saveSpec, 5, { save: true });
    check('FM9 apply_preset with save against a silent unit: NO store (the build never verified)',
      sent3.filter(isStore).length === 0, `store frames: ${sent3.filter(isStore).length}`);
  }

  // The gen-3 grid is 6 rows (wire-confirmed on FM9 + III over loopMIDI, and
  // visually 6x14 in both editors), NOT the 4 the config originally carried.
  // Row 6 is now IN-grid, and the cell-index stride must be 6 (the wire
  // geometry from the block-insert decode) so col>1 addresses the right cell.
  {
    const { ctx } = fakeCtx();
    let ok6 = false;
    try { const r6 = await FM9_DESCRIPTOR.writer.setBlock!(ctx, { row: 6, col: 1 }, { block_type: 'reverb' }); ok6 = r6.acked === true || r6.unconfirmed === true; } catch { ok6 = false; }
    check('FM9 set_block {row:6,col:1} accepted (6-row grid)', ok6);

    // {row:1,col:2} -> gridPos = (2-1)*6 + (1-1) = 6 (stride-6, not the old 4).
    // The block-insert op (fn=0x01 sub=0x32) carries gridPos septet-LSB at
    // envelope byte 12 (effectId is at bytes 8-9), so read byte 12.
    const { ctx: ctx2, sent: sent2 } = fakeCtx();
    let gridPos = -1;
    try { await FM9_DESCRIPTOR.writer.setBlock!(ctx2, { row: 1, col: 2 }, { block_type: 'reverb' }); gridPos = sent2.find((f) => f[6] === 0x32)?.[12] ?? -1; } catch { /* threw */ }
    check('FM9 set_block {row:1,col:2} emits gridPos=6 (6-row stride)', gridPos === 6, `gridPos=${gridPos}`);
  }

  // switchScene bounds: 8 ok (→ wire scene 7), 9 rejected, 0 rejected.
  {
    const codec = createModernFractalCodec(0x11);
    const { ctx, sent: sentAll } = fakeCtx();
    const r = await FM3_DESCRIPTOR.writer.switchScene!(ctx, 8);
    // The switch is read back (fn=0x0C GET 7F); a silent unit leaves it unconfirmed.
    const sent = sentAll.filter((f) => !(f[5] === 0x0c && f[6] === 0x7f));
    check('FM3 switchScene(8) on a silent unit: sent, unconfirmed (read-back unanswered)', r.acked === false && r.unconfirmed === true);
    check('FM3 switchScene(8) emits buildSetScene(7) with model 0x11',
      sent.length === 1 && JSON.stringify(sent[0]) === JSON.stringify(codec.buildSetScene(7)),
      JSON.stringify(sent[0]));
    for (const bad of [0, 9, 99]) {
      let threw = false;
      try { await FM3_DESCRIPTOR.writer.switchScene!(fakeCtx().ctx, bad); } catch { threw = true; }
      check(`FM3 switchScene(${bad}) throws (out of 1..8)`, threw);
    }
  }

  // Safe-edit gate: supports_save=false → save_active_first must NOT emit
  // a STORE (0x1D) at the device; it refuses and tells the user to discard.
  {
    const { ctx, sent } = fakeCtx();
    markDirty('fm9'); // simulate an edit having marked the buffer dirty
    const r = await FM9_DESCRIPTOR.writer.guardActiveBufferOrSave!(ctx, 'save_active_first');
    markClean('fm9'); // reset shared dirty state for any later checks
    check('FM9 guard save_active_first refuses (proceed=false) when save unsupported', r.proceed === false);
    check('FM9 guard emits NO STORE/wire frame in save_active_first', sent.length === 0, `sent ${sent.length}`);
  }

  // Dirty classification: the 0x74 burst that ANSWERS our own fn=0x1F poll is
  // a read, not an edit. Before this, every get_param / get_preset marked the
  // buffer dirty and the gate refused straight after a clean load (III fw 32.06).
  {
    const listeners: Array<(b: number[]) => void> = [];
    const raw = {
      send: (_b: number[]) => {},
      onMessage: (fn: (b: number[]) => void) => { listeners.push(fn); return () => {}; },
    } as unknown as Parameters<typeof wrapWithDirtyClassification>[0];
    const label = 'gen3-dirty-probe';
    const wrapped = wrapWithDirtyClassification(raw, 0x10, label);
    const deliver = (b: number[]): void => { for (const l of listeners) l(b); };
    const head = (blockId: number): number[] =>
      [0xf0, 0x00, 0x01, 0x74, 0x10, 0x74, blockId & 0x7f, (blockId >> 7) & 0x7f, 0x10, 0x00, 0x00, 0xf7];
    const codec10 = createModernFractalCodec(0x10);
    markClean(label);
    wrapped.send(codec10.buildBlockBulkReadPoll(66));
    deliver(head(66));
    check('a 0x74 burst answering OUR poll of the same block does not mark dirty', !isDirty(label));
    deliver(head(66));
    check('a second, unsolicited 0x74 burst for that block DOES mark dirty (front-panel edit)', isDirty(label));
    markClean(label);
    wrapped.send(codec10.buildBlockBulkReadPoll(66));
    deliver(head(58));
    check('a 0x74 burst for a block we did NOT poll marks dirty', isDirty(label));
    markClean(label);
  }

  // Guard is a no-op (proceed=true) when the buffer is clean.
  {
    const { ctx, sent } = fakeCtx();
    markClean('fm3');
    const r = await FM3_DESCRIPTOR.writer.guardActiveBufferOrSave!(ctx, 'warn');
    check('FM3 guard proceeds when buffer is clean', r.proceed === true);
    check('FM3 clean guard emits no frame', sent.length === 0);
  }

  // switch_preset wire shape per device. The FM3 ships the SysEx-native
  // fn=0x01 sub=0x27 switch — PC is hardware-FALSIFIED on the FM3 for presets
  // >127 (fw 12.00 ignores CC32; field test 2026-06-12) — while the III/FM9
  // keep MIDI Program Change + Bank Select, split into one send per message
  // (the WinMM long-message drop workaround). Preset 475: bank 3, PC 91.
  // Every switch is followed by ONE fn=0x0D active-preset query (the
  // read-back that turns "sent" into "confirmed"); it is asserted, then
  // filtered out so the switch frames are compared on their own.
  const isNameQuery = (m: readonly number[]): boolean => m[0] === 0xf0 && m[5] === 0x0d;
  {
    const codec11 = createModernFractalCodec(0x11);
    const { ctx, sent: sentAll } = fakeCtx();
    const r = await FM3_DESCRIPTOR.writer.switchPreset!(ctx, 475);
    check('FM3 switch_preset follows with one fn=0x0D read-back query',
      sentAll.filter(isNameQuery).length === 1, JSON.stringify(sentAll));
    check('FM3 switch_preset with a silent device says UNCONFIRMED',
      /UNCONFIRMED/.test(r.warning ?? ''), r.warning);
    const sent = sentAll.filter((m) => !isNameQuery(m));
    check('FM3 switch_preset(475) on a silent unit: unconfirmed, not acked', r.acked === false && r.unconfirmed === true);
    check('FM3 switch_preset emits exactly ONE frame', sent.length === 1, `sent ${sent.length}`);
    const f = sent[0] ?? [];
    check('FM3 switch_preset frame = SysEx model 0x11, fn=0x01, sub=0x27',
      f[0] === 0xf0 && f[4] === 0x11 && f[5] === 0x01 && f[6] === 0x27,
      JSON.stringify(f.slice(0, 8)));
    // Preset number rides as a 14-bit LE septet pair at payload pos 12
    // (475 → 5b 03; the codec golden pins the same bytes).
    check('FM3 switch_preset carries preset 475 as septet pair 5b 03 at pos 12',
      f[12] === 0x5b && f[13] === 0x03, JSON.stringify([f[12], f[13]]));
    check('FM3 switch_preset frame is byte-identical to buildSwitchPresetSysEx(475)',
      JSON.stringify(f) === JSON.stringify(codec11.buildSwitchPresetSysEx(475)), JSON.stringify(f));
  }
  // FM9: PC + Bank Select short-MIDI messages with the 'msb' encoding — the
  // FM9 reads the bank from CC0 and ignores CC32. No 0xF0-prefixed frame.
  {
    const { ctx, sent: sentAll } = fakeCtx();
    await FM9_DESCRIPTOR.writer.switchPreset!(ctx, 475);
    const sent = sentAll.filter((m) => !isNameQuery(m));
    check('FM9 switch_preset emits NO SysEx frame (PC+Bank path)',
      sent.length > 0 && sent.every((m) => m[0] !== 0xf0), JSON.stringify(sent));
    check('FM9 switch_preset(475) = CC0=3 (bank in CC0, msb mode), CC32=0, PC=91',
      JSON.stringify(sent) === JSON.stringify([[0xb0, 0x00, 3], [0xb0, 0x20, 0], [0xc0, 91]]),
      JSON.stringify(sent));
  }
  // III: the SysEx switch too. The III honours Bank MSB (CC0) and ignores
  // Bank LSB (CC32), so the spec's 'standard' PC encoding landed every preset
  // >= 128 on (location mod 128): hardware-found on a Mk I, fw 32.06, and the
  // sub=0x27 switch was confirmed on the same unit.
  {
    const codec10 = createModernFractalCodec(0x10);
    const { ctx, sent: sentAll } = fakeCtx();
    await AXEFX3_DESCRIPTOR.writer.switchPreset!(ctx, 475);
    const sent = sentAll.filter((m) => !isNameQuery(m));
    check('III switch_preset emits exactly ONE switch frame', sent.length === 1, JSON.stringify(sent));
    check('III switch_preset frame is byte-identical to buildSwitchPresetSysEx(475)',
      JSON.stringify(sent[0]) === JSON.stringify(codec10.buildSwitchPresetSysEx(475)), JSON.stringify(sent[0]));
    // 'msb' keeps any residual PC use right: bank rides CC0, CC32 stays 0.
    check('III PC builder = CC0=3, CC32=0, PC=91 (msb mode)',
      JSON.stringify(createModernFractalCodec(0x10, { bankSelect: 'msb' }).buildSwitchPresetPC(475)) ===
        JSON.stringify([0xb0, 0x00, 3, 0xb0, 0x20, 0, 0xc0, 91]));
  }
  // Read-back: a unit that reports a DIFFERENT active preset must not ack.
  {
    const codec10 = createModernFractalCodec(0x10);
    const { ctx } = fakeCtx();
    const name = Array.from('Other Preset'.padEnd(32, ' ')).map((c) => c.charCodeAt(0));
    const body = [0xf0, 0x00, 0x01, 0x74, 0x10, 0x0d, 116, 0, ...name];
    const reply = [...body, body.reduce((a, b) => a ^ b, 0) & 0x7f, 0xf7];
    (ctx.conn as { receiveSysExMatching: unknown }).receiveSysExMatching =
      async (pred: (b: number[]) => boolean) => {
        if (pred(reply)) return reply;
        throw new Error('timeout');
      };
    const r = await AXEFX3_DESCRIPTOR.writer.switchPreset!(ctx, 500);
    check('III switch_preset(500) landing on 116 is NOT acked', r.acked === false, JSON.stringify(r));
    check('III switch_preset mismatch names the preset the unit reports',
      /116/.test(r.warning ?? '') && /Other Preset/.test(r.warning ?? ''), r.warning);
    void codec10;
  }
}

await writerChecks();

// ── 7a2. Rename wiring: preset = fn=0x01 sub=0x28, scene = sub=0x2b ─
//
// The gen-3 rename op rides the EDITOR'S OWN decoded name writes
// (buildRenamePreset / buildSetSceneName, Ghidra FACT tier), replacing the
// earlier fn=0x09 II-port hypothesis, and scene rename no longer refuses.
// Byte-identity per device model byte; community-beta (hardware-unverified).
async function renameChecks(): Promise<void> {
  console.log('\nRename wiring (sub=0x28 preset / sub=0x2b scene):');
  for (const { desc, modelByte } of [
    { desc: AXEFX3_DESCRIPTOR, modelByte: 0x10 },
    { desc: FM3_DESCRIPTOR, modelByte: 0x11 },
    { desc: FM9_DESCRIPTOR, modelByte: 0x12 },
  ]) {
    {
      // The rename is read back with one fn=0x0D query; drop it to compare.
      const { ctx, sent: sentAll } = fakeCtx();
      const r = await desc.writer.rename!(ctx, 'preset', 'Test Name');
      const sent = sentAll.filter((f) => f[5] !== 0x0d);
      const want = buildRenamePreset('Test Name', modelByte);
      check(`${desc.id} rename(preset) emits buildRenamePreset byte-identical (sub=0x28, model 0x${modelByte.toString(16)})`,
        sent.length === 1 && JSON.stringify(sent[0]) === JSON.stringify(want),
        `sent ${sent.length} frame(s)`);
      check(`${desc.id} rename(preset) frame carries sub-action 0x28`,
        sent[0]?.[5] === 0x01 && sent[0]?.[6] === 0x28, `fn=${sent[0]?.[5]} sub=${sent[0]?.[6]}`);
      check(`${desc.id} rename(preset) labels the envelope honestly (sub=0x28, not 0x09)`,
        (r.warning ?? '').includes('sub=0x28') && !(r.warning ?? '').includes('0x09'), r.warning);
    }
    {
      const { ctx, sent } = fakeCtx();
      const r = await desc.writer.rename!(ctx, 'scene:3', 'Verse');
      const want = buildSetSceneName(2, 'Verse', modelByte); // display scene 3 = wire index 2
      check(`${desc.id} rename(scene:3) emits buildSetSceneName(2) byte-identical (sub=0x2b)`,
        sent.length === 1 && JSON.stringify(sent[0]) === JSON.stringify(want),
        `sent ${sent.length} frame(s)`);
      check(`${desc.id} rename(scene:3) no longer refuses (false "no envelope to port from" removed)`,
        r.op === 'rename' && r.target === 'scene:3', JSON.stringify({ op: r.op, target: r.target }));
    }
    {
      // Name-field validation still surfaces as value_out_of_range, not a wire frame.
      const { ctx, sent } = fakeCtx();
      let code: string | undefined;
      try { await desc.writer.rename!(ctx, 'preset', 'X'.repeat(33)); } catch (e) {
        code = e instanceof DispatchError ? e.code : `(non-dispatch: ${String(e)})`;
      }
      check(`${desc.id} rename(33-char name) refuses value_out_of_range with no wire frame`,
        code === 'value_out_of_range' && sent.length === 0, `code ${code}, sent ${sent.length}`);
    }
  }
}
await renameChecks();

// ── 7b. VP4 (model 0x14): serial AM4-shape + gated writes ───────────
//
// VP4 reuses the gen-3 effects codec but is AM4-SHAPE: a serial 4-slot chain,
// 4 scenes, A-D channels, A01..Z04 locations, no amp/cab. Only the fn=0x12
// mode switch is wire-confirmed, so every device-state WRITE refuses with
// capability_not_supported and emits no frame; reads work (proven in the
// reader section). This locks the serial shape, the roster exclusion, and the
// write gate together.
async function vp4Checks(): Promise<void> {
  console.log('\nVP4 (model 0x14) serial AM4-shape + gated writes:');
  const c = VP4_DESCRIPTOR.capabilities;
  check('vp4 id matches', VP4_DESCRIPTOR.id === 'vp4');
  check('vp4 slot_model = linear', c.slot_model === 'linear', String(c.slot_model));
  check('vp4 slot_count = 4', c.slot_count === 4, String(c.slot_count));
  check('vp4 has NO grid (serial, not grid)', c.grid === undefined, JSON.stringify(c.grid));
  check('vp4 scene_count = 4 (AM4-shape, not gen-3 8)', c.scene_count === 4, String(c.scene_count));
  check('vp4 channels A/B/C/D', JSON.stringify(c.channel_names) === JSON.stringify(['A', 'B', 'C', 'D']));
  check('vp4 single-instance (has_block_instances falsy)', !c.has_block_instances, String(c.has_block_instances));
  check('vp4 support_tier = community-beta', c.support_tier === 'community-beta', String(c.support_tier));
  check(
    'vp4 location format accepts A01 / Z4 (A-Z04)',
    c.preset_location_format?.test('A01') === true && c.preset_location_format?.test('Z4') === true,
    String(c.preset_location_format),
  );
  check('vp4 carries a verification note', typeof c.verification === 'string' && c.verification.length > 0);

  // No amp/cab on the physical VP4 (mined catalog carries DISTORT/CABINET from
  // the shared editor binary, but exclude_blocks drops them); effects remain.
  check('vp4 drops the amp block (exclude_blocks)', VP4_DESCRIPTOR.blocks['amp'] === undefined);
  check('vp4 drops the cab block (exclude_blocks)', VP4_DESCRIPTOR.blocks['cab'] === undefined);
  check('vp4 keeps the reverb block', VP4_DESCRIPTOR.blocks['reverb'] !== undefined);
  check('vp4 keeps the delay block', VP4_DESCRIPTOR.blocks['delay'] !== undefined);
  check('vp4 block roster is substantial (>=40)', Object.keys(VP4_DESCRIPTOR.blocks).length >= 40, String(Object.keys(VP4_DESCRIPTOR.blocks).length));

  // VP4 write codec: the pure BUILDER for a CONTINUOUS param emits a well-formed
  // model-0x14 frame (VP4-true: no sub-action, tc sub-opcode, swapped float).
  // DISCRETE param SET is intentionally unsupported on VP4 (zero captured
  // evidence) → the builder throws rather than mis-encode.
  {
    const frame = VP4_DESCRIPTOR.writer.buildSetParam!('reverb', 'time', 100);
    const r = frameIsWellFormed(frame, 0x14);
    check('vp4 buildSetParam(reverb.time continuous) → model 0x14 + valid checksum', r.ok, r.why);
  }
  {
    let threw = false;
    try { VP4_DESCRIPTOR.writer.buildSetParam!('reverb', 'type', 100); } catch { threw = true; }
    check('vp4 buildSetParam(reverb.type discrete) throws (unsupported, not mis-encoded)', threw);
  }

  // ALLOWED (decoded byte-exact, community-beta): emit a wire frame, do not refuse.
  // Continuous set_param/set_params + set_bypass + save_preset.
  async function allowed(label: string, run: () => Promise<unknown>, sent: number[][]): Promise<void> {
    let code: string | undefined;
    try { await run(); } catch (e) { code = e instanceof DispatchError ? e.code : `(non-dispatch: ${String(e)})`; }
    check(`vp4 ${label} is NOT gated`, code !== 'capability_not_supported', `code: ${code}`);
    check(`vp4 ${label} emits a wire frame`, sent.length >= 1, `sent ${sent.length}`);
  }
  { const { ctx, sent } = fakeCtx(); await allowed('set_param (continuous)', () => VP4_DESCRIPTOR.writer.setParam!(ctx, 'reverb', 'time', 32767), sent); }
  { const { ctx, sent } = fakeCtx(); await allowed('set_params (continuous)', () => VP4_DESCRIPTOR.writer.setParams!(ctx, [{ block: 'reverb', name: 'time', value: 32767 }]), sent); }
  { const { ctx, sent } = fakeCtx(); await allowed('set_bypass', () => VP4_DESCRIPTOR.writer.setBypass!(ctx, 'reverb', true), sent); }
  { const { ctx, sent } = fakeCtx(); await allowed('save_preset', () => VP4_DESCRIPTOR.writer.savePreset!(ctx, 0), sent); }

  // Every OTHER device-state write refuses with capability_not_supported and
  // emits NO wire frame (gated until decoded/confirmed).
  async function refuses(label: string, run: () => Promise<unknown>, sent: number[][]): Promise<void> {
    let code: string | undefined;
    try { await run(); } catch (e) { code = e instanceof DispatchError ? e.code : `(non-dispatch: ${String(e)})`; }
    check(`vp4 ${label} refuses (capability_not_supported)`, code === 'capability_not_supported', `code: ${code}`);
    check(`vp4 ${label} emits NO wire frame`, sent.length === 0, `sent ${sent.length}`);
  }
  // DISCRETE/enum set_param refuses (no captured evidence; must not mis-encode).
  { const { ctx, sent } = fakeCtx(); await refuses('set_param(reverb.type discrete)', () => VP4_DESCRIPTOR.writer.setParam!(ctx, 'reverb', 'type', 5), sent); }
  { const { ctx, sent } = fakeCtx(); await refuses('set_block', () => VP4_DESCRIPTOR.writer.setBlock!(ctx, 1, { block_type: 'reverb' }), sent); }
  { const { ctx, sent } = fakeCtx(); await refuses('apply_preset', () => VP4_DESCRIPTOR.writer.applyPreset!(ctx, { name: 'X', slots: [] }), sent); }
  { const { ctx, sent } = fakeCtx(); await refuses('switch_preset', () => VP4_DESCRIPTOR.writer.switchPreset!(ctx, 'A01'), sent); }
  { const { ctx, sent } = fakeCtx(); await refuses('switch_scene', () => VP4_DESCRIPTOR.writer.switchScene!(ctx, 2), sent); }
  { const { ctx, sent } = fakeCtx(); await refuses('rename', () => VP4_DESCRIPTOR.writer.rename!(ctx, 'preset', 'X'), sent); }

  // STRUCTURE READ (eid206 pid0 tc=0x1f): one blob read gives preset name,
  // scene names, current scene, and the serial 4-slot chain. Byte-decoded
  // from two fw 4.03 community captures; community-beta. Mock the device
  // with a REAL captured response frame (preset "Y1: Main Bank", post
  // scene-1→3, chain DLY/DRV/PHR/WAH) and drive get_preset end-to-end.
  {
    const hex = (b: readonly number[]) => b.map((x) => x.toString(16).padStart(2, '0')).join('');
    check(
      'vp4 structure-blob GET frame byte-exact vs capture',
      hex(buildVp4GetStructureBlob()) === 'f000017414014e0100001f000000000040f7',
      hex(buildVp4GetStructureBlob()),
    );
    const V1_STRUCTURE_FRAME = (
      'f000017414014e0100001f0000004001300000000004000000004000000218480710' +
      '49560b255c2021182d66590040201008040201004020100804020100402010080402' +
      '01000052305d64020100402010080402010040201008040201004020100804020100' +
      '4020100800053b05502022192d460b64402010080402010040201008040201004020' +
      '1008040201004000281a0c171b15642022192d460b64402010080402010040201008' +
      '0402010040201008040002114a6c305e240201004020100804020100402010080402' +
      '0100402010080402010040200011400000016c0000000b200000005e0000000037f7'
    ).match(/../g)!.map((h) => Number.parseInt(h, 16));
    const parsed = parseVp4StructureBlob(V1_STRUCTURE_FRAME);
    check('vp4 parseVp4StructureBlob decodes the captured frame',
      parsed.presetName === 'Main Bank' && parsed.currentSceneDisplay === 3,
      JSON.stringify({ name: parsed.presetName, scene: parsed.currentSceneDisplay }));

    // Reader end-to-end: a mock conn answers ONLY the structure GET with the
    // captured frame (the fn=0x1F block polls stay unanswered, as on a device
    // whose fn=0x1F support is unconfirmed — the structure fields must still
    // come through).
    let handler: ((b: number[]) => void) | undefined;
    const ctx = {
      conn: {
        send: (b: number[]) => {
          // the structure GET: fn=0x01, eid 206 (4E 01), tc=0x1f at index 10
          if (b[5] === 0x01 && b[6] === 0x4e && b[7] === 0x01 && b[10] === 0x1f && handler) {
            const h = handler;
            setTimeout(() => h(V1_STRUCTURE_FRAME), 0);
          }
        },
        receiveSysExMatching: () => Promise.reject(new Error('mock-timeout')),
        onMessage: (h: (b: number[]) => void) => { handler = h; return () => { handler = undefined; }; },
        close: () => {},
      },
    } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']['getPreset']>>[0];
    const snap = await VP4_DESCRIPTOR.reader!.getPreset!(ctx);
    check('vp4 get_preset name from the structure blob', snap.name === 'Main Bank', JSON.stringify(snap.name));
    check('vp4 get_preset active_scene = 3 (1-based display)', snap.active_scene === 3, String(snap.active_scene));
    check(
      'vp4 get_preset scene names from the structure blob',
      JSON.stringify(snap.scenes?.map((s) => s.name)) === JSON.stringify(['Raw', 'Wah Delay', 'Phaser Delay', 'Delay']),
      JSON.stringify(snap.scenes?.map((s) => s.name)),
    );
    check(
      'vp4 get_preset routing_omitted=false (the chain IS the routing)',
      snap._meta?.routing_omitted === false,
      String(snap._meta?.routing_omitted),
    );
    check(
      'vp4 get_preset warning names the structure read + the fn=0x1F audit item',
      (snap.read_warnings ?? []).some((w) => w.includes('eid206 pid0 tc=0x1f') && w.includes('fn=0x1F')),
      JSON.stringify(snap.read_warnings),
    );
  }
}
await vp4Checks();

// ── 8. Gen-3 enum READ leg + set-by-name gate (BK-093) ─────────────
//
// The effect-type selector enums label the device's broadcast/GET ordinal
// (read leg, byte-anchored for REVERB on the 2026-06-03 FM9 capture) but
// refuse set-by-name (the typed-SET raw enum id is a different, uncaptured
// encoding). This locks BOTH halves: labels present + decode; names blocked,
// numbers pass.
console.log('\nGen-3 enum read leg + set-by-name gate (BK-093):');
for (const { desc } of [
  { desc: AXEFX3_DESCRIPTOR },
  { desc: FM3_DESCRIPTOR },
  { desc: FM9_DESCRIPTOR },
]) {
  const typeSchema = desc.blocks['reverb']?.params['type'];
  // FM9/FM3 = device-true rosters (adjective-first); III = AM4-borrowed.
  const expRev16 = 'Medium Spring';
  check(`${desc.id} reverb.type carries enum_values`, typeSchema?.enum_values !== undefined);
  check(
    `${desc.id} reverb.type ordinal 16 → '${expRev16}' (byte-anchor)`,
    typeSchema?.enum_values?.[16] === expRev16,
    JSON.stringify(typeSchema?.enum_values?.[16]),
  );
  check(`${desc.id} reverb.type wire_kind = discrete`, typeSchema?.wire_kind === 'discrete');
  check(
    `${desc.id} reverb.type decode(16) labels`,
    typeSchema?.decode(16) === expRev16,
    JSON.stringify(typeSchema?.decode(16)),
  );
  check(
    `${desc.id} reverb.type decode(unknown ordinal) falls back to wire`,
    typeSchema?.decode(60000) === 60000,
  );

  // Every valid reverb type name now sets by name (the read ordinal IS the set
  // value): "Room, Small" resolves to ordinal 0 (was capture-blocked).
  check(
    `${desc.id} set_param(reverb.type, "Room, Small") → ordinal 0 (set-by-name unblocked)`,
    encodeValue(desc, 'reverb', 'type', 'Room, Small') === 0,
  );
  // Numeric wire value still passes through (raw, caller's responsibility).
  check(`${desc.id} set_param(reverb.type, 16) numeric passthrough`, encodeValue(desc, 'reverb', 'type', 16) === 16);
  check(`${desc.id} set_param(reverb.type, "16") numeric-string passthrough`, encodeValue(desc, 'reverb', 'type', '16') === 16);
}

// ── 8b. Gen-3 AMP block is unlocked (ID_DISTORT1=58, DISTORT family) ─
//
// The amp is the DISTORT family at effect IDs 58..61. set_block('amp') +
// set_param amp.gain/bass/mid/treble/... must work on all three devices.
// The amp MODEL selector (amp.type): the AM4 DRIVE/AMP_TYPES ordinal table is
// not a valid oracle for gen-3 amp ordinals, so a DRIVE_TYPES leak onto
// amp.type would fabricate wrong names. III/FM3 ship it UNLABELED (numeric
// passthrough). FM9 carries a device-true PARTIAL override (captured amp
// names), which must be the real roster, never the drive table.
console.log('\nGen-3 AMP block unlocked (ID_DISTORT1=58):');
for (const { desc } of [
  { desc: AXEFX3_DESCRIPTOR },
  { desc: FM3_DESCRIPTOR },
  { desc: FM9_DESCRIPTOR },
]) {
  check(`${desc.id} resolveEffectId('amp', 1) === 58`, resolveEffectId('amp', 1) === 58, String(resolveEffectId('amp', 1)));
  const ampBlock = desc.blocks['amp'];
  check(`${desc.id} exposes an 'amp' block`, ampBlock !== undefined);
  check(`${desc.id} amp block has >0 params`, Object.keys(ampBlock?.params ?? {}).length > 0, String(Object.keys(ampBlock?.params ?? {}).length));
  const ampType = ampBlock?.params['type'];
  const vals = ampType?.enum_values;
  // No AM4 DRIVE_TYPES leak on ANY device (the drive table's hallmark names).
  const looksLikeDriveTable = vals !== undefined
    && Object.values(vals).some((n) => /^(T808|Tube Drive|FAS Boost|Fat Rat|Esoteric)/i.test(String(n)));
  check(`${desc.id} amp.type carries no AM4 DRIVE_TYPES leak`, !looksLikeDriveTable, JSON.stringify(vals));
  // P1: every gen-3 grid device carries the shared read roster for amps
  // (SV Bass 1 @ ordinal 264). Set-by-name now works (the ordinal IS the set
  // value), so amp.type is a discrete selector like reverb/drive.
  check(`${desc.id} amp.type carries the shared gen-3 amp roster (SV Bass 1 @264)`,
    vals !== undefined && vals[264] === 'SV Bass 1', JSON.stringify(vals?.[264]));
  check(`${desc.id} amp.type wire_kind = discrete (set-by-name unblocked)`,
    ampType?.wire_kind === 'discrete', String(ampType?.wire_kind));
}

// ── 8c. Gen-3 multi-instance addressing (C8) ────────────────────────
//
// gen-3 presets routinely use a 2nd amp / 2nd reverb. The `instance` arg
// must route a write to the right block: Amp 1 = effect id 58, Amp 2 = 59
// (resolveEffectId('amp', n) = firstId + (n-1)). This drives the real
// writer and asserts the emitted SET_PARAMETER frame carries the
// instance's effect id, encoded with each device's DEVICE-TRUE drive
// paramId (III=1; FM3/FM9 differ).
async function multiInstanceChecks(): Promise<void> {
  console.log('\nGen-3 multi-instance addressing (C8):');
  for (const { desc, modelByte, pbf } of [
    { desc: AXEFX3_DESCRIPTOR, modelByte: 0x10, pbf: PARAMS_BY_FAMILY },
    { desc: FM3_DESCRIPTOR, modelByte: 0x11, pbf: FM3_PARAMS_BY_FAMILY },
    { desc: FM9_DESCRIPTOR, modelByte: 0x12, pbf: FM9_PARAMS_BY_FAMILY },
  ]) {
    const codec = createModernFractalCodec(modelByte);
    const drivePid = (pbf['DISTORT'] ?? []).find((p) => p.name === 'DISTORT_DRIVE')?.paramId;
    check(`${desc.id} DISTORT_DRIVE paramId present`, drivePid !== undefined, String(drivePid));
    if (drivePid === undefined) continue;

    // instance 1 → Amp 1 (effect id 58)
    {
      const { ctx, sent } = fakeCtx();
      await desc.writer.setParam!(ctx, 'amp', 'drive', 100, undefined, 1);
      // amp.drive is a CONTINUOUS knob → sub 52 00 + float32(wire/65534).
      const want = codec.buildSetParameterContinuous(58, drivePid, 100 / 65534);
      check(`${desc.id} set_param(amp.drive, instance:1) → Amp 1 (effect id 58)`,
        sent.length === 1 && JSON.stringify(sent[0]) === JSON.stringify(want),
        JSON.stringify(sent[0]?.slice(0, 8)));
    }
    // instance 2 → Amp 2 (effect id 59), and it MUST differ from instance 1.
    {
      const { ctx, sent } = fakeCtx();
      await desc.writer.setParam!(ctx, 'amp', 'drive', 100, undefined, 2);
      const want2 = codec.buildSetParameterContinuous(59, drivePid, 100 / 65534);
      const want1 = codec.buildSetParameterContinuous(58, drivePid, 100 / 65534);
      check(`${desc.id} set_param(amp.drive, instance:2) → Amp 2 (effect id 59)`,
        sent.length === 1 && JSON.stringify(sent[0]) === JSON.stringify(want2),
        JSON.stringify(sent[0]?.slice(0, 8)));
      check(`${desc.id} amp instance 2 frame differs from instance 1`,
        JSON.stringify(sent[0]) !== JSON.stringify(want1));
    }
    // out-of-range instance (Amp has 4) throws and emits nothing.
    {
      const { ctx, sent } = fakeCtx();
      let threw = false;
      try { await desc.writer.setParam!(ctx, 'amp', 'drive', 100, undefined, 5); } catch { threw = true; }
      check(`${desc.id} set_param(amp.drive, instance:5) throws (amp has 4 instances)`, threw);
      check(`${desc.id} out-of-range instance emits NO frame`, sent.length === 0, `sent ${sent.length}`);
    }
  }
}
await multiInstanceChecks();

// ── 8d. Multi-instance capability gate (no AM4/Hydra regression) ────
//
// The dispatcher gate refuses instance > 1 on devices that don't advertise
// has_block_instances, so AM4/Hydra never silently write the wrong instance.
// instance 1 / undefined is always allowed. Grid Fractal devices pass.
console.log('\nMulti-instance capability gate:');
check('axe-fx-iii advertises has_block_instances', AXEFX3_DESCRIPTOR.capabilities.has_block_instances === true);
check('axe-fx-ii advertises has_block_instances', AXEFX2_DESCRIPTOR.capabilities.has_block_instances === true);
check('AM4 does NOT advertise has_block_instances', !AM4_DESCRIPTOR.capabilities.has_block_instances);
for (const inst of [undefined, 1]) {
  let threw = false;
  try { assertInstanceSupported(AM4_DESCRIPTOR, inst); } catch { threw = true; }
  check(`AM4 gate allows instance ${inst}`, !threw);
}
{
  let gateErr: unknown;
  try { assertInstanceSupported(AM4_DESCRIPTOR, 2); } catch (e) { gateErr = e; }
  check('AM4 gate refuses instance 2 (capability_not_supported)',
    gateErr instanceof DispatchError && gateErr.code === 'capability_not_supported',
    gateErr instanceof DispatchError ? gateErr.code : String(gateErr));
}
for (const desc of [AXEFX3_DESCRIPTOR, FM3_DESCRIPTOR, FM9_DESCRIPTOR, AXEFX2_DESCRIPTOR]) {
  let threw = false;
  try { assertInstanceSupported(desc, 2); } catch { threw = true; }
  check(`${desc.id} gate allows instance 2`, !threw);
}

// ── 9. Gen-3 fn=0x1F bulk-read reader (S2), mock connection ─────────
//
// Drives the real DeviceReader against a mock MIDI connection that answers
// the fn=0x1F poll with a synthesized 0x74/0x75/0x76 burst. Confirms the
// poll→burst→positional-decode→enum-label path end-to-end (minus USB).
async function readerChecks(): Promise<void> {
  console.log('\nGen-3 fn=0x1F bulk-read reader (mock connection):');

  const reverbEffectId = resolveEffectId('reverb', 1);

  function broadcastFrame(model: number, fn: number, payload: number[]): number[] {
    const body = [0xf0, 0x00, 0x01, 0x74, model, fn, ...payload];
    return [...body, fractalChecksum([...body, 0, 0]), 0xf7];
  }
  // The 0x75 body is CHANNEL-BLOCKED: four contiguous copies of every paramId
  // (index = channel × stride + paramId, stride = itemCount/4). Place ordinal 16
  // at each device's OWN REVERB_TYPE paramId (III=0, FM3/FM9 differ), in EVERY
  // channel's copy, so a no-channel read returns it (channel-invariant). A
  // correct read must honor the device's paramId and the channel stride, not a
  // shared offset.
  function burstFor(model: number, typeParamId: number): number[][] {
    const enc14 = (n: number) => [n & 0x7f, (n >> 7) & 0x7f];
    const stride = typeParamId + 6; // clears the type slot
    const itemCount = stride * 4; // 4 channels A–D
    const dumpValues = Array.from({ length: itemCount }, (_, idx) =>
      idx % stride === typeParamId ? 16 : (idx * 7) & 0x7fff);
    const head = broadcastFrame(model, 0x74, [...enc14(reverbEffectId), ...enc14(itemCount), 0x07]);
    const body = broadcastFrame(model, 0x75, [0x00, 0x02, ...dumpValues.flatMap((v) => packValue16(v))]);
    const end = broadcastFrame(model, 0x76, []);
    return [head, body, end];
  }

  for (const { desc, modelByte, pbf } of [
    { desc: AXEFX3_DESCRIPTOR, modelByte: 0x10, pbf: PARAMS_BY_FAMILY },
    { desc: FM3_DESCRIPTOR, modelByte: 0x11, pbf: FM3_PARAMS_BY_FAMILY },
    { desc: FM9_DESCRIPTOR, modelByte: 0x12, pbf: FM9_PARAMS_BY_FAMILY },
    // VP4 reads are NOT gated — only writes are. The fn=0x1F block poll is
    // effect-id addressed (grid-agnostic), so the serial VP4 reads exactly
    // like its grid siblings off the same channel-blocked burst.
    { desc: VP4_DESCRIPTOR, modelByte: 0x14, pbf: VP4_PARAMS_BY_FAMILY },
  ]) {
    const typeParamId = (pbf['REVERB'] ?? []).find((p) => p.name === 'REVERB_TYPE')!.paramId;
    const conn = mockConnect({
      responder: (out) => (out[5] === 0x1f ? burstFor(modelByte, typeParamId) : []),
      ackLatencyMs: 1,
    });
    const ctx = { conn, descriptor: desc } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
    let res: Awaited<ReturnType<NonNullable<DeviceDescriptor['reader']>['getParam']>> | undefined;
    let err: unknown;
    try {
      res = await desc.reader!.getParam(ctx, 'reverb', 'type');
    } catch (e) {
      err = e;
    }
    check(`${desc.id} get_param(reverb.type) reads the fn=0x1F dump`, res !== undefined, String(err));
    check(`${desc.id} get_param(reverb.type) wire_value = 16 (device-true paramId ${typeParamId})`, res?.wire_value === 16, JSON.stringify(res?.wire_value));
    check(`${desc.id} get_param(reverb.type) display_value labels via S1 overlay`, res?.display_value === (desc.id === 'vp4' ? 'Spring, Medium' : 'Medium Spring'), JSON.stringify(res?.display_value));
  }

  // FM9 cab IR index: labeled from the bank in the same dump (FM9 fw 12
  // hardware: Factory 2 #315 = "4x12 1960A 300W 57", issue #23).
  {
    const enc14 = (n: number) => [n & 0x7f, (n >> 7) & 0x7f];
    const cabParams = FM9_PARAMS_BY_FAMILY['CABINET'] ?? [];
    const bankPid = cabParams.find((p) => p.name === 'CABINET_BANK1')!.paramId;
    const typePid = cabParams.find((p) => p.name === 'CABINET_TYPE1')!.paramId;
    const cabEffectId = resolveEffectId('cab', 1);
    const stride = Math.max(bankPid, typePid) + 4;
    const itemCount = stride * 4;
    const values = Array.from({ length: itemCount }, (_, idx) =>
      idx % stride === bankPid ? 1 : idx % stride === typePid ? 315 : 0);
    const burst = [
      broadcastFrame(0x12, 0x74, [...enc14(cabEffectId), ...enc14(itemCount), 0x07]),
      broadcastFrame(0x12, 0x75, [0x00, 0x02, ...values.flatMap((v) => packValue16(v))]),
      broadcastFrame(0x12, 0x76, []),
    ];
    const conn = mockConnect({ responder: (out) => (out[5] === 0x1f ? burst : []), ackLatencyMs: 1 });
    const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
    let res: Awaited<ReturnType<NonNullable<DeviceDescriptor['reader']>['getParam']>> | undefined;
    try { res = await FM9_DESCRIPTOR.reader!.getParam(ctx, 'cab', 'type1'); } catch { /* reported below */ }
    check('fm9 get_param(cab.type1) labels the IR from its bank', res?.wire_value === 315 && res?.display_value === '4x12 1960A 300W 57', JSON.stringify(res));
  }

  // FM3 cab IR index, same shape (issue #22: FM3-Edit on fw 13 shows Factory 2
  // #800 = "4x12 Recto 57 A" for bank 1 + ordinal 799). The User bank is the
  // owner's own IRs, so it keeps the numeric ordinal.
  for (const [bank, ordinal, want] of [[1, 799, '4x12 Recto 57 A'], [2, 5, 5]] as const) {
    const enc14 = (n: number) => [n & 0x7f, (n >> 7) & 0x7f];
    const cabParams = FM3_PARAMS_BY_FAMILY['CABINET'] ?? [];
    const bankPid = cabParams.find((p) => p.name === 'CABINET_BANK1')!.paramId;
    const typePid = cabParams.find((p) => p.name === 'CABINET_TYPE1')!.paramId;
    const cabEffectId = resolveEffectId('cab', 1);
    const stride = Math.max(bankPid, typePid) + 4;
    const itemCount = stride * 4;
    const values = Array.from({ length: itemCount }, (_, idx) =>
      idx % stride === bankPid ? bank : idx % stride === typePid ? ordinal : 0);
    const burst = [
      broadcastFrame(0x11, 0x74, [...enc14(cabEffectId), ...enc14(itemCount), 0x07]),
      broadcastFrame(0x11, 0x75, [0x00, 0x02, ...values.flatMap((v) => packValue16(v))]),
      broadcastFrame(0x11, 0x76, []),
    ];
    const conn = mockConnect({ responder: (out) => (out[5] === 0x1f ? burst : []), ackLatencyMs: 1 });
    const ctx = { conn, descriptor: FM3_DESCRIPTOR } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
    let res: Awaited<ReturnType<NonNullable<DeviceDescriptor['reader']>['getParam']>> | undefined;
    try { res = await FM3_DESCRIPTOR.reader!.getParam(ctx, 'cab', 'type1'); } catch { /* reported below */ }
    check(`fm3 get_param(cab.type1) bank ${bank} ordinal ${ordinal} reads ${JSON.stringify(want)}`, res?.wire_value === ordinal && res?.display_value === want, JSON.stringify(res));
  }

  // FM3 device-true enum labels (editor UI data + the fw 13 amp delta, issue
  // #22). A complete device roster replaces the family list rather than
  // merging over it, so the FM3's 27 delay models carry no shared tail.
  {
    const amp = FM3_DESCRIPTOR.blocks['amp']?.params['type'];
    check('fm3 amp.type ordinal 283 = "Deluxe Tweed Bright" (fw 13)', amp?.enum_values?.[283] === 'Deluxe Tweed Bright', JSON.stringify(amp?.enum_values?.[283]));
    check('fm3 amp.type ordinal 335 = "Brit JVM Crunch Red" (fw 13)', amp?.enum_values?.[335] === 'Brit JVM Crunch Red', JSON.stringify(amp?.enum_values?.[335]));
    const model = FM3_DESCRIPTOR.blocks['delay']?.params['model'];
    const n = Object.keys(model?.enum_values ?? {}).length;
    check('fm3 delay.model is the device\'s own 27-model roster (no family tail)', n === 27 && model?.enum_values?.[21] === 'Worn Tape', `${n} ${JSON.stringify(model?.enum_values?.[21])}`);
  }

  // Channel-DIVERGENT read: the four channel copies of REVERB_TYPE differ. This
  // is exactly the branch the channel-aware fix added (index = channel × stride +
  // paramId) and the one that first fires against a real FM9 dump tomorrow. A
  // no-channel read must REFUSE and list every channel; an explicit channel arg
  // must project that channel's copy (not silently return channel A).
  {
    const typeParamId = (FM9_PARAMS_BY_FAMILY['REVERB'] ?? []).find((p) => p.name === 'REVERB_TYPE')!.paramId;
    const perChannel = [16, 45, 1, 16]; // A=16, B=45, C=1, D=16 — B/C diverge from A
    const enc14 = (n: number) => [n & 0x7f, (n >> 7) & 0x7f];
    function burstDivergent(model: number): number[][] {
      const stride = typeParamId + 6;
      const itemCount = stride * 4;
      const dumpValues = Array.from({ length: itemCount }, (_, idx) => {
        const ch = Math.floor(idx / stride);
        const pid = idx % stride;
        return pid === typeParamId ? perChannel[ch] : (idx * 7) & 0x7fff;
      });
      const head = broadcastFrame(model, 0x74, [...enc14(reverbEffectId), ...enc14(itemCount), 0x07]);
      const body = broadcastFrame(model, 0x75, [0x00, 0x02, ...dumpValues.flatMap((v) => packValue16(v))]);
      const end = broadcastFrame(model, 0x76, []);
      return [head, body, end];
    }
    // (a) no channel + divergent copies → refuse with bad_channel and list channels.
    {
      const conn = mockConnect({ responder: (out) => (out[5] === 0x1f ? burstDivergent(0x12) : []), ackLatencyMs: 1 });
      const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
      let divErr: unknown;
      try { await FM9_DESCRIPTOR.reader!.getParam(ctx, 'reverb', 'type'); } catch (e) { divErr = e; }
      check(
        'FM9 get_param(reverb.type) with divergent channels and no status answer REFUSES (bad_channel)',
        divErr instanceof DispatchError && divErr.code === 'bad_channel',
        divErr instanceof DispatchError ? divErr.code : String(divErr),
      );
    }
    // (b) explicit channel B → projects channel B's copy (ordinal 45), not A's 16.
    {
      const conn = mockConnect({ responder: (out) => (out[5] === 0x1f ? burstDivergent(0x12) : []), ackLatencyMs: 1 });
      const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
      let res: Awaited<ReturnType<NonNullable<DeviceDescriptor['reader']>['getParam']>> | undefined;
      let bErr: unknown;
      try { res = await FM9_DESCRIPTOR.reader!.getParam(ctx, 'reverb', 'type', 'B'); } catch (e) { bErr = e; }
      check(
        'FM9 get_param(reverb.type, channel=B) projects channel B copy (wire 45, not channel A 16)',
        res?.wire_value === 45,
        JSON.stringify(res?.wire_value ?? String(bErr)),
      );
    }
    // Status dump (fn=0x13) frame: id-id-dd triples, dd = bypass | channel<<1 | count<<4.
    const statusFrame = (entries: { id: number; bypassed: boolean; channel: number }[]): number[] =>
      broadcastFrame(0x12, 0x13, entries.flatMap((e) => [...enc14(e.id), (e.bypassed ? 1 : 0) | (e.channel << 1) | (4 << 4)]));
    // (c) no channel + divergent copies + the status read names channel C →
    // reads channel C's copy and says so (issue #23: "omit to read the active channel").
    {
      const conn = mockConnect({
        responder: (out) => (out[5] === 0x1f ? burstDivergent(0x12) : out[5] === 0x13 ? [statusFrame([{ id: reverbEffectId, bypassed: false, channel: 2 }])] : []),
        ackLatencyMs: 1,
      });
      const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
      let res: Awaited<ReturnType<NonNullable<DeviceDescriptor['reader']>['getParam']>> | undefined;
      let cErr: unknown;
      try { res = await FM9_DESCRIPTOR.reader!.getParam(ctx, 'reverb', 'type'); } catch (e) { cErr = e; }
      check(
        'FM9 get_param(reverb.type) with no channel reads the ACTIVE channel from the status read (C = wire 1)',
        res?.wire_value === 1 && res?.channel === 'C' && typeof res?.note === 'string',
        JSON.stringify(res ?? String(cErr)),
      );
    }
    // (d) bypass comes from the status read (per scene), not the bulk param:
    // issue #23 read ENGAGED for a Drive the panel showed bypassed on scene 1.
    {
      const driveEffectId = resolveEffectId('drive', 1);
      const conn = mockConnect({
        responder: (out) => (out[5] === 0x13 ? [statusFrame([{ id: driveEffectId, bypassed: true, channel: 0 }])] : []),
        ackLatencyMs: 1,
      });
      const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
      let res: Awaited<ReturnType<NonNullable<DeviceDescriptor['reader']>['getParam']>> | undefined;
      let dErr: unknown;
      try { res = await FM9_DESCRIPTOR.reader!.getParam(ctx, 'drive', 'bypass'); } catch (e) { dErr = e; }
      check(
        'FM9 get_param(drive.bypass) reads the scene bypass from the status read (BYPASSED)',
        res?.wire_value === 1 && String(res?.display_value).toUpperCase() === 'BYPASSED',
        JSON.stringify(res ?? String(dErr)),
      );
      // get_params takes the same path.
      const conn2 = mockConnect({
        responder: (out) => (out[5] === 0x13 ? [statusFrame([{ id: driveEffectId, bypassed: true, channel: 0 }])] : []),
        ackLatencyMs: 1,
      });
      const ctx2 = { conn: conn2, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
      const batch = await FM9_DESCRIPTOR.reader!.getParams!(ctx2, [{ block: 'drive', name: 'bypass' }]);
      check(
        'FM9 get_params(drive.bypass) reads the scene bypass from the status read',
        batch.reads[0]?.wire_value === 1,
        JSON.stringify(batch),
      );
    }
  }

  // Unrelated-block broadcast (wrong blockId head) must NOT satisfy the read:
  // the responder returns a WELL-FORMED burst for a DIFFERENT block id, and the
  // reader's blockId gate must ignore it and time out with a no_ack error. (A
  // crash in the fixture would falsely satisfy a bare `threw` check, so we
  // assert the specific no_ack DispatchError the gate produces.)
  {
    const conn = mockConnect({
      responder: (out) => {
        if (out[5] !== 0x1f) return [];
        const enc14 = (n: number) => [n & 0x7f, (n >> 7) & 0x7f];
        const head = broadcastFrame(0x12, 0x74, [...enc14(reverbEffectId + 1), ...enc14(6), 0x07]);
        return [head, broadcastFrame(0x12, 0x75, [0x00, 0x02, ...packValue16(16)]), broadcastFrame(0x12, 0x76, [])];
      },
      ackLatencyMs: 1,
    });
    const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
    let gateErr: unknown;
    try { await FM9_DESCRIPTOR.reader!.getParam(ctx, 'reverb', 'type'); } catch (e) { gateErr = e; }
    check(
      'FM9 get_param ignores a broadcast for a different block (no_ack, gate exercised)',
      gateErr instanceof DispatchError && gateErr.code === 'no_ack',
      gateErr instanceof DispatchError ? gateErr.code : String(gateErr),
    );
  }

  // get_preset poll loop: the placed block (reverb) bursts; every OTHER block
  // NACKs fast (fn=0x64), so the loop finishes quickly and reports reverb.
  {
    const enc14 = (n: number) => [n & 0x7f, (n >> 7) & 0x7f];
    const conn = mockConnect({
      responder: (out) => {
        if (out[5] !== 0x1f) return [];
        const polledEffectId = (out[6] & 0x7f) | ((out[7] & 0x7f) << 7);
        if (polledEffectId !== reverbEffectId) {
          return [broadcastFrame(0x12, 0x64, [0x04])]; // multipurpose NACK: not placed
        }
        // FM9 reverb: REVERB_TYPE is paramId 10; ordinal 16 = Medium Spring (device-true).
        const vals = Array.from({ length: 11 }, (_, i) => (i === 10 ? 16 : i));
        return [
          broadcastFrame(0x12, 0x74, [...enc14(reverbEffectId), ...enc14(11), 0x07]),
          broadcastFrame(0x12, 0x75, [0x00, 0x02, ...vals.flatMap((v) => packValue16(v))]),
          broadcastFrame(0x12, 0x76, []),
        ];
      },
      ackLatencyMs: 1,
    });
    type GetPresetFn = NonNullable<DeviceDescriptor['reader']['getPreset']>;
    const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<GetPresetFn>[0];
    let snap: Awaited<ReturnType<GetPresetFn>> | undefined;
    let snapErr: unknown;
    try { snap = await FM9_DESCRIPTOR.reader!.getPreset!(ctx); } catch (e) { snapErr = e; }
    check('FM9 get_preset returns a snapshot', snap !== undefined, String(snapErr));
    const reverbSlot = snap?.slots.find((s) => s.block_type === 'reverb');
    check('FM9 get_preset finds the placed reverb block', reverbSlot !== undefined);
    check('FM9 get_preset decodes reverb.type to its label', (reverbSlot?.params as Record<string, unknown> | undefined)?.type === 'Medium Spring',
      JSON.stringify((reverbSlot?.params as Record<string, unknown> | undefined)?.type));
    check('FM9 get_preset reports only placed blocks (NACKed blocks excluded)', (snap?.slots.length ?? 0) >= 1 && (snap?.slots.length ?? 99) < 5,
      String(snap?.slots.length));
    check('FM9 get_preset carries a beta read_warning', (snap?.read_warnings?.length ?? 0) > 0);
  }

  // export_preset (dumpActivePresetBinary): fn=0x43 → 0x51 head + 0x52 body run,
  // NO tail. The reader's read-until-quiet collector concatenates verbatim.
  {
    type DumpFn = NonNullable<DeviceDescriptor['reader']['dumpActivePresetBinary']>;
    const head = broadcastFrame(0x12, 0x51, [0x00, 0x00, 0x04]);
    const conn = mockConnect({
      responder: (out) => out[5] === 0x43
        ? [head, broadcastFrame(0x12, 0x52, [0x00, 0x08, 0x00]),
           broadcastFrame(0x12, 0x52, [0x00, 0x08, 0x01]),
           broadcastFrame(0x12, 0x52, [0x00, 0x08, 0x02])]
        : [],
      ackLatencyMs: 1,
    });
    const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<DumpFn>[0];
    let dump: Awaited<ReturnType<DumpFn>> | undefined;
    let dumpErr: unknown;
    try { dump = await FM9_DESCRIPTOR.reader!.dumpActivePresetBinary!(ctx); } catch (e) { dumpErr = e; }
    check('FM9 export_preset returns a dump', dump !== undefined, String(dumpErr));
    check('FM9 export dump frame_count = 4 (head + 3 bodies)', dump?.frame_count === 4, String(dump?.frame_count));
    check('FM9 export dump byte_length == concatenated bytes', dump !== undefined && dump.byte_length === dump.bytes.length && dump.byte_length === head.length + 3 * broadcastFrame(0x12, 0x52, [0x00, 0x08, 0x00]).length,
      String(dump?.byte_length));
    check('FM9 export dump starts with the 0x51 head', !!dump && dump.bytes[0] === 0xf0 && dump.bytes[5] === 0x51, dump ? dump.bytes.slice(0, 6).join(',') : 'none');
    check('FM9 export dump format = fractal-gen3-edit-buffer-dump', dump?.format === 'fractal-gen3-edit-buffer-dump', dump?.format);
  }

  // export_preset rejects cleanly when the device answers a head with no body
  // (malformed/empty dump), rather than returning a 1-frame .syx.
  {
    type DumpFn = NonNullable<DeviceDescriptor['reader']['dumpActivePresetBinary']>;
    const conn = mockConnect({
      responder: (out) => out[5] === 0x43 ? [broadcastFrame(0x12, 0x51, [0x00, 0x00, 0x04])] : [],
      ackLatencyMs: 1,
    });
    const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<DumpFn>[0];
    let threw = false;
    try { await FM9_DESCRIPTOR.reader!.dumpActivePresetBinary!(ctx); } catch { threw = true; }
    check('FM9 export_preset rejects a head-only (no body) dump', threw);
  }

  // export_preset(location=N): the STORED-preset dump (fn=0x03 request →
  // 0x77/0x78/0x79 reply), behind export_preset's `location` arg. Exercises
  // collectStoredPresetDump, the read-until-tail collector that had no mock/e2e
  // coverage (the active-buffer dump above uses a different fn=0x43/0x51 path).
  {
    type DumpFn = NonNullable<DeviceDescriptor['reader']['dumpStoredPresetBinary']>;
    const head = broadcastFrame(0x12, 0x77, [0x00, 0x01, 0x00, 0x40, 0x00]);
    const body1 = broadcastFrame(0x12, 0x78, [0x00, 0x08, 0x01]);
    const body2 = broadcastFrame(0x12, 0x78, [0x00, 0x08, 0x02]);
    const tail = broadcastFrame(0x12, 0x79, [0x00, 0x00, 0x00]);
    const conn = mockConnect({
      responder: (out) => (out[5] === 0x03 ? [head, body1, body2, tail] : []),
      ackLatencyMs: 1,
    });
    const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<DumpFn>[1];
    let dump: Awaited<ReturnType<DumpFn>> | undefined;
    let dumpErr: unknown;
    try { dump = await FM9_DESCRIPTOR.reader!.dumpStoredPresetBinary!(0, ctx); } catch (e) { dumpErr = e; }
    check('FM9 export_preset(location) returns a stored dump', dump !== undefined, String(dumpErr));
    check('FM9 stored dump frame_count = 4 (head + 2 bodies + tail)', dump?.frame_count === 4, String(dump?.frame_count));
    check('FM9 stored dump byte_length == concatenated frames',
      dump !== undefined && dump.byte_length === head.length + body1.length + body2.length + tail.length, String(dump?.byte_length));
    check('FM9 stored dump format = fractal-gen3-stored-preset-dump', dump?.format === 'fractal-gen3-stored-preset-dump', dump?.format);
    check('FM9 stored dump starts with the 0x77 head', !!dump && dump.bytes[5] === 0x77, dump ? String(dump.bytes[5]) : 'none');
  }
  // Stored dump that answers a head but no 0x78 body (a stray non-dump frame
  // ends the burst) rejects cleanly rather than returning a head-only .syx.
  {
    type DumpFn = NonNullable<DeviceDescriptor['reader']['dumpStoredPresetBinary']>;
    const conn = mockConnect({
      responder: (out) => (out[5] === 0x03
        ? [broadcastFrame(0x12, 0x77, [0x00, 0x01, 0x00, 0x40, 0x00]), broadcastFrame(0x12, 0x76, [])]
        : []),
      ackLatencyMs: 1,
    });
    const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<DumpFn>[1];
    let threw = false;
    try { await FM9_DESCRIPTOR.reader!.dumpStoredPresetBinary!(0, ctx); } catch { threw = true; }
    check('FM9 export_preset(location) rejects a head with no body', threw);
  }

  // get_preset(location=N): the STORED-preset WHOLE-DECODE path. Synthesize a
  // CRC-valid single-chunk stored dump carrying a known preset name + scene
  // names, replay it on the fn=0x03 request, and assert the reader runs the full
  // collect -> flatten -> decodeGen3PresetDump -> snapshotFromDecoded pipeline and
  // surfaces `whole_preset`. (The decode itself is exhaustively cross-validated in
  // verify-gen3-preset-body.ts; this covers the reader wiring + snapshot mapping.)
  function buildSyntheticStoredDump(model: number, presetName: string, sceneNames: string[]): number[][] {
    // Decompressed body: scene names live at body[4 + i*32] (32 bytes each).
    const body = new Uint8Array(0x300);
    for (let i = 0; i < 8 && i < sceneNames.length; i++) {
      const s = sceneNames[i];
      for (let j = 0; j < s.length && j < 31; j++) body[4 + i * 32 + j] = s.charCodeAt(j);
    }
    const comp = huffmanCompress(body);
    // raw_patch: 1 chunk = 1024 words = 2048 bytes. Header: CRC@0x04, name@0x08,
    // decompSize@0x48, compSize@0x4A, Huffman body@0x4C.
    const rawPatch = new Uint8Array(2048);
    for (let j = 0; j < presetName.length && j < 31; j++) rawPatch[0x08 + j] = presetName.charCodeAt(j);
    rawPatch[0x48] = body.length & 0xff; rawPatch[0x49] = (body.length >> 8) & 0xff;
    rawPatch[0x4a] = comp.length & 0xff; rawPatch[0x4b] = (comp.length >> 8) & 0xff;
    rawPatch.set(comp, 0x4c);
    const crc = computeRawPatchCrc(rawPatch);
    rawPatch[0x04] = crc & 0xff; rawPatch[0x05] = (crc >> 8) & 0xff;
    const packed = encode16to3(rawPatch); // 1024 words -> 3072 packed bytes
    // chunk payload = 2-byte discriminator + 3072 packed = 3074 (CHUNK_PAYLOAD_LEN).
    const chunkPayload = [0x00, 0x00, ...Array.from(packed)];
    return [
      broadcastFrame(model, 0x77, [0x00, 0x01, 0x00, 0x40, 0x00]),
      broadcastFrame(model, 0x78, chunkPayload),
      broadcastFrame(model, 0x79, [0x00, 0x00, 0x00]),
    ];
  }
  {
    type GetPresetFn = NonNullable<DeviceDescriptor['reader']['getPreset']>;
    const sceneNames = ['Clean', 'Crunch', 'Lead', 'Solo', 'Ambient', 'Dry', 'Bass', 'Verb'];
    const frames = buildSyntheticStoredDump(0x12, 'Mock Tone', sceneNames);
    const conn = mockConnect({ responder: (out) => (out[5] === 0x03 ? frames : []), ackLatencyMs: 1 });
    const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<GetPresetFn>[0];
    let snap: Awaited<ReturnType<GetPresetFn>> | undefined;
    let err: unknown;
    try { snap = await FM9_DESCRIPTOR.reader!.getPreset!(ctx, { location: 5 }); } catch (e) { err = e; }
    check('FM9 get_preset(location) returns a snapshot', snap !== undefined, String(err));
    check('FM9 get_preset(location) name == decoded preset name', snap?.name === 'Mock Tone', String(snap?.name));
    check('FM9 get_preset(location) populates whole_preset', snap?.whole_preset !== undefined);
    check('FM9 get_preset(location) whole_preset.source = stored-dump', snap?.whole_preset?.source === 'stored-dump', String(snap?.whole_preset?.source));
    check('FM9 get_preset(location) reports crc_valid', snap?.whole_preset?.crc_valid === true);
    check('FM9 get_preset(location) decodes scene names', snap?.whole_preset?.scene_names?.[1] === 'Crunch', JSON.stringify(snap?.whole_preset?.scene_names?.slice(0, 2)));
    check('FM9 get_preset(location) scenes summary carries 8 scenes', snap?.scenes?.length === 8, String(snap?.scenes?.length));
    check('FM9 get_preset(location) model = FM9', snap?.whole_preset?.model === 'FM9', String(snap?.whole_preset?.model));
  }
  {
    type GetPresetFn = NonNullable<DeviceDescriptor['reader']['getPreset']>;
    const conn = mockConnect({ responder: () => [], ackLatencyMs: 1 });
    const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<GetPresetFn>[0];
    let threw = false;
    try { await FM9_DESCRIPTOR.reader!.getPreset!(ctx, { location: -1 }); } catch { threw = true; }
    check('FM9 get_preset(location=-1) rejects a negative location', threw);
  }
}

await readerChecks();

// ── 9b. Live grid read (fn=0x01 sub=0x2E) + amp applicability ───────
//
// Drives the real DeviceReader.getPreset (active buffer) against the parity
// mock, which now answers the sub=0x2E grid query with a coherent grid (Input
// + the placed effect IDs). Confirms get_preset returns a positioned live_grid
// AND that the grid gates the fn=0x1F poll to placed blocks. Then exercises the
// adopted amp type-knob applicability (findCompatibleTypes) on the FM9 descriptor.
async function liveGridChecks(): Promise<void> {
  console.log('\nGen-3 live grid read + amp applicability (mock connection):');

  // (0) Issue #35: a write to an UNPLACED block acked silently. The gen-3 reader
  // now exposes getBlockLayoutSnapshot (one grid read), so set_param's existing
  // phantom-param / routing-mask pre-flight fires on the III / FM3 / FM9.
  {
    for (const d of [AXEFX3_DESCRIPTOR, FM3_DESCRIPTOR, FM9_DESCRIPTOR]) {
      check(`${d.id} reader exposes getBlockLayoutSnapshot`, typeof d.reader?.getBlockLayoutSnapshot === 'function');
    }
    check('vp4 reader has no getBlockLayoutSnapshot (no grid)', VP4_DESCRIPTOR.reader?.getBlockLayoutSnapshot === undefined);
    const conn = mockConnect({
      // Amp 1 placed + cabled, Reverb 1 placed with no input cable, Delay not placed.
      responder: makeGen3BroadcastMockResponder({ modelByte: 0x10, placedEffectIds: [58, 66], uncabledEffectIds: [66] }),
      ackLatencyMs: 1,
    });
    const ctx = { conn, descriptor: AXEFX3_DESCRIPTOR } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
    const snap = await AXEFX3_DESCRIPTOR.reader!.getBlockLayoutSnapshot!(ctx);
    check('III layout: amp, reverb and input placed', snap.placedBlocks.has('amp') && snap.placedBlocks.has('reverb') && snap.placedBlocks.has('input'), [...snap.placedBlocks].join(','));
    check('III layout: delay not placed', !snap.placedBlocks.has('delay'));
    check('III layout: off-grid blocks (tuner) never reported unplaced', snap.placedBlocks.has('tuner'),[...snap.placedBlocks].join(','));
    check('III layout: uncabled reverb is unrouted, amp is not', snap.unroutedBlocks?.has('reverb') === true && snap.unroutedBlocks?.has('amp') === false, [...(snap.unroutedBlocks ?? [])].join(','));
    _resetBlockLayoutCacheForTests();
    const phantom = await collectPhantomParamWarnings(AXEFX3_DESCRIPTOR, ctx, 'delay', 'mix');
    check('III set_param to unplaced delay carries the not-placed warning', phantom.length === 1 && /no 'delay'/.test(phantom[0].info), JSON.stringify(phantom));
    const placedOk = await collectPhantomParamWarnings(AXEFX3_DESCRIPTOR, ctx, 'amp', 'gain');
    check('III set_param to placed amp carries no warning', placedOk.length === 0, JSON.stringify(placedOk));
    // Reads: an unplaced block still answers with its last stored value
    // (issues #23 / #35), so get_param says the value is not the preset's.
    const readUnplaced = await unplacedReadWarning(AXEFX3_DESCRIPTOR, ctx, 'delay');
    check('III get_param on unplaced delay carries a not-placed warning', /No 'delay' block is placed/.test(readUnplaced ?? ''), String(readUnplaced));
    const readPlaced = await unplacedReadWarning(AXEFX3_DESCRIPTOR, ctx, 'amp');
    check('III get_param on placed amp carries no warning', readPlaced === undefined, String(readPlaced));
    _resetBlockLayoutCacheForTests();
  }

  // (0b) Issue #35: short III Resonator / Looper dumps. The legacy /4 split put
  // Resonator 80 at 4 x 20 (paramIds 20..39 unreadable: the reported 20) and a
  // Looper 72 at 4 x 18 (paramIds 18..23: the reported 6). The III's own cache
  // strides (Resonator 40; Looper 24 via the shared section 50) split them
  // 2 x 40 and 3 x 24.
  {
    const conn = mockConnect({
      responder: makeGen3BroadcastMockResponder({
        modelByte: 0x10,
        placedEffectIds: [162, 166],
        itemCountFor: (eid) => (eid === 162 ? 80 : eid === 166 ? 72 : undefined),
        valueAt: (_eid, i) => i * 100,
      }),
      ackLatencyMs: 1,
    });
    const ctx = { conn, descriptor: AXEFX3_DESCRIPTOR } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
    for (const [slug, chan] of [['resonator', 'A'], ['looper', 'C']] as const) {
      const keys = Object.keys(AXEFX3_DESCRIPTOR.blocks?.[slug]?.params ?? {});
      const failed: string[] = [];
      for (const k of keys) {
        try {
          await AXEFX3_DESCRIPTOR.reader!.getParam(ctx, slug, k, chan);
        } catch (err) {
          failed.push(`${k}: ${err instanceof Error ? err.message.slice(0, 60) : String(err)}`);
        }
      }
      check(`III ${slug}: every catalog param reads from the short dump (${keys.length})`, keys.length > 0 && failed.length === 0, failed.slice(0, 3).join(' | '));
    }
    // Channel B of the Resonator is the second 40-value copy.
    const resKeys = Object.keys(AXEFX3_DESCRIPTOR.blocks?.resonator?.params ?? {});
    const a = await AXEFX3_DESCRIPTOR.reader!.getParam(ctx, 'resonator', resKeys[0], 'A');
    const b = await AXEFX3_DESCRIPTOR.reader!.getParam(ctx, 'resonator', resKeys[0], 'B');
    check('III resonator channel B reads the second 40-value copy', b.wire_value - a.wire_value === 4000, `A=${a.wire_value} B=${b.wire_value}`);
  }

  // (a) grid available → live_grid positioned, routing_omitted false.
  {
    const conn = mockConnect({
      responder: makeGen3BroadcastMockResponder({ modelByte: 0x12, placedEffectIds: [58, 66, 70] }),
      ackLatencyMs: 1,
    });
    const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
    const snap = await FM9_DESCRIPTOR.reader!.getPreset!(ctx);
    const grid = snap.live_grid ?? [];
    check('FM9 get_preset(active) returns a non-empty live_grid', grid.length > 0, `len=${grid.length}`);
    check('FM9 live_grid cells carry integer row/col positions', grid.every((c) => Number.isInteger(c.row) && Number.isInteger(c.col)), JSON.stringify(grid[0]));
    check('FM9 live_grid contains the placed Amp', grid.some((c) => typeof c.name === 'string' && c.name.startsWith('Amp')), grid.map((c) => c.name).join(','));
    check('FM9 live_grid carries Input at col 0', grid.some((c) => c.col === 0 && /Input/i.test(c.name ?? '')), grid.map((c) => `${c.name}@${c.col}`).join(','));
    check('FM9 get_preset routing_omitted=false when grid read', snap._meta.routing_omitted === false, JSON.stringify(snap._meta.routing_omitted));
    check('FM9 get_preset slots populated from placed blocks', snap.slots.length > 0, `slots=${snap.slots.length}`);
  }

  // (b) no grid reply → graceful fallback (no live_grid, routing_omitted true,
  //     slots still populated via the full poll).
  {
    const conn = mockConnect({
      // Answer only the fn=0x1F poll; ignore the sub=0x2E grid query.
      responder: (out) =>
        makeGen3BroadcastMockResponder({ modelByte: 0x12, placedEffectIds: [58, 66, 70] })(
          out[5] === 0x01 && out[6] === 0x2e ? [] : out,
        ),
      ackLatencyMs: 1,
    });
    const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
    const snap = await FM9_DESCRIPTOR.reader!.getPreset!(ctx);
    check('FM9 get_preset falls back gracefully when no grid reply (no live_grid)', snap.live_grid === undefined, JSON.stringify(snap.live_grid));
    check('FM9 get_preset fallback sets routing_omitted=true', snap._meta.routing_omitted === true, JSON.stringify(snap._meta.routing_omitted));
    check('FM9 get_preset fallback still polls placed blocks', snap.slots.length > 0, `slots=${snap.slots.length}`);
  }

  // (b2) FM9 cpu_percent on an EMPTY grid is omitted with a warning (issue #23:
  //      58 % read against a panel 14.5 %); a populated grid keeps it.
  {
    const meterSnap = async (placed: number[]) => {
      const conn = mockConnect({ responder: makeGen3BroadcastMockResponder({ modelByte: 0x12, placedEffectIds: placed }), ackLatencyMs: 1 });
      const ctx = { conn, descriptor: FM9_DESCRIPTOR } as unknown as Parameters<NonNullable<DeviceDescriptor['reader']>['getParam']>[0];
      return FM9_DESCRIPTOR.reader!.getPreset!(ctx);
    };
    const full = await meterSnap([58, 66, 70]);
    const empty = await meterSnap([]);
    const fullMeters = (full as { live_meters?: { cpu_percent?: number } }).live_meters;
    const emptyMeters = (empty as { live_meters?: { cpu_percent?: number } }).live_meters;
    check('FM9 get_preset populated grid: cpu_percent reported', typeof fullMeters?.cpu_percent === 'number', JSON.stringify(fullMeters));
    check('FM9 get_preset empty grid: live_meters still returned, cpu_percent omitted', emptyMeters !== undefined && emptyMeters.cpu_percent === undefined, JSON.stringify(emptyMeters));
    check('FM9 get_preset empty grid: a warning says why the CPU is missing', (empty.read_warnings ?? []).some((w) => /empty preset/.test(w) && /14\.5/.test(w)), JSON.stringify(empty.read_warnings));
  }

  // (c) amp type-knob applicability (adopted from ai-tone-assistant).
  {
    const fct = FM9_DESCRIPTOR.findCompatibleTypes;
    check('FM9 descriptor implements findCompatibleTypes', typeof fct === 'function');
    if (typeof fct === 'function') {
      const depth = fct({ block: 'amp', params: ['depth'] });
      check('FM9 find_compatible_types amp+depth: applicability_known', depth.applicability_known === true);
      check('FM9 find_compatible_types amp+depth: a strict subset', depth.compatible_types.length > 0 && depth.compatible_types.length < depth.total_types, `${depth.compatible_types.length}/${depth.total_types}`);
      const drive = fct({ block: 'amp', params: ['drive'] });
      // fw 12 cache: 336 amp models; the validity table covers the first 331, and
      // the 5 newer ones are named in the note as unfiltered, not dropped silently.
      check('FM9 find_compatible_types amp+drive: universal (every covered amp)', drive.compatible_types.length === 331 && drive.total_types === 336, `${drive.compatible_types.length}/${drive.total_types}`);
      check('FM9 find_compatible_types names the uncovered fw 12 amps', /not filtered: .*PVH 6160 Block Clean/.test(drive.note ?? ''), String(drive.note));
      const reverb = fct({ block: 'reverb', params: ['time'] });
      check('FM9 find_compatible_types non-amp: applicability_known false', reverb.applicability_known === false);
    }
  }
}

await liveGridChecks();

// ── 10. A6: SET value-echo → display_value, with sent-value fallback ─
//
// On accept, set_param confirms in DISPLAY units, not raw wire. When the
// device returns the synchronous fn=0x01 value-echo (normalized float), the
// writer prefers the DEVICE-quantized value; when no echo arrives (the
// common community-beta case), it falls back to decoding the value it sent.
// Both paths route through the calibration catalog.
async function setEchoChecks(): Promise<void> {
  console.log('\nA6: SET value-echo → display_value:');
  const reverbEffectId = resolveEffectId('reverb', 1);

  // float32 → LSB-first 5-septet (inverse of decode5SeptetFloat32).
  function packF32Septets(norm: number): number[] {
    const buf = new ArrayBuffer(4);
    const f = new Float32Array(buf);
    const u = new Uint32Array(buf);
    f[0] = norm;
    const v = u[0];
    return [v & 0x7f, (v >> 7) & 0x7f, (v >> 14) & 0x7f, (v >> 21) & 0x7f, (v >> 28) & 0x7f];
  }
  function valueEchoFrame(model: number, effectId: number, paramId: number, norm: number): number[] {
    const enc14 = (n: number) => [n & 0x7f, (n >> 7) & 0x7f];
    // F0 00 01 74 <model> 01 09 00 [eff] [pid] [f32 septets] <descriptor pad> cs F7
    const body = [
      0xf0, 0x00, 0x01, 0x74, model, 0x01, 0x09, 0x00,
      ...enc14(effectId), ...enc14(paramId), ...packF32Septets(norm),
      ...Array(40).fill(0),
    ];
    return [...body, fractalChecksum([...body, 0, 0]), 0xf7];
  }

  for (const { desc, modelByte, pbf } of [
    { desc: AXEFX3_DESCRIPTOR, modelByte: 0x10, pbf: PARAMS_BY_FAMILY },
    { desc: FM3_DESCRIPTOR, modelByte: 0x11, pbf: FM3_PARAMS_BY_FAMILY },
    { desc: FM9_DESCRIPTOR, modelByte: 0x12, pbf: FM9_PARAMS_BY_FAMILY },
  ]) {
    const mixPid = (pbf['REVERB'] ?? []).find((p) => p.name === 'REVERB_MIX')?.paramId;
    const schema = desc.blocks['reverb']?.params['mix'];
    check(`${desc.id} reverb.mix paramId + schema present`, mixPid !== undefined && schema !== undefined, String(mixPid));
    if (mixPid === undefined || schema === undefined) continue;

    // Echo path: device echoes normalized 0.5 → wire16 32767 → display via cal.
    {
      const conn = mockConnect({
        responder: (out) => (out[5] === 0x01 ? [valueEchoFrame(modelByte, reverbEffectId, mixPid, 0.5)] : []),
        ackLatencyMs: 1,
      });
      const ctx = { conn, descriptor: desc } as unknown as Parameters<NonNullable<DeviceDescriptor['writer']['setParam']>>[0];
      const r = await desc.writer.setParam!(ctx, 'reverb', 'mix', 100, undefined, 1);
      const expectWire = Math.round(0.5 * 65534);
      check(`${desc.id} set_param(reverb.mix) echo → wire_value ${expectWire} (device-quantized)`,
        r.wire_value === expectWire, JSON.stringify(r.wire_value));
      check(`${desc.id} set_param(reverb.mix) echo → display_value = decode(${expectWire})`,
        r.display_value === schema.decode(expectWire), JSON.stringify(r.display_value));
      check(`${desc.id} echo display_value differs from raw sent wire (100)`, r.display_value !== 100);
    }

    // Fallback path: no echo → confirm with decode(sent wire), in display units.
    {
      const conn = mockConnect({ responder: () => [], ackLatencyMs: 1 });
      const ctx = { conn, descriptor: desc } as unknown as Parameters<NonNullable<DeviceDescriptor['writer']['setParam']>>[0];
      const r = await desc.writer.setParam!(ctx, 'reverb', 'mix', 100, undefined, 1);
      check(`${desc.id} set_param(reverb.mix) no-echo → display_value = decode(100) (display units, not raw)`,
        r.display_value === schema.decode(100) && r.display_value !== 100, JSON.stringify(r.display_value));
      // Honest 2-state: a silent timeout (sent, not rejected, no device echo) is
      // NOT a confirmed write. Reporting it acked would be a wire-ack-not-audible
      // false success. It must report acked:false with an "unverified" warning
      // that is NOT a 0x64 rejection.
      check(`${desc.id} no-echo accept → acked:false (sent, unconfirmed; not a false success)`, r.acked === false);
      check(`${desc.id} no-echo accept → warning flags it unverified, not a 0x64 rejection`,
        /unverified|did not confirm/i.test(r.warning ?? '') && !/MULTIPURPOSE_RESPONSE/i.test(r.warning ?? ''),
        JSON.stringify(r.warning));
    }
  }
}
await setEchoChecks();

// ── 11. C10: enum set-by-name resolver (BK-093 write leg) ───────────
//
// name → ordinal (offline, decoded) → raw-id (capture-backed table). The
// shipped table now carries the FM9-captured REVERB_TYPE + FUZZ_TYPE write-leg
// points (REVERB ord 16→524, 45→529; FUZZ ord 15→523 Blues OD), so those names
// resolve `resolved`; a valid
// name WITHOUT a captured raw-id stays `capture_pending` (gated, no untested
// byte). More entries land as the getBlockString sweep extends the table.
console.log('\nC10: enum set-by-name resolver (name → read-roster ordinal):');
{
  // name → ordinal is fully decoded offline (case/whitespace tolerant). The
  // ordinal IS the float32 set value — no raw-id hop.
  const ord = resolveGen3EnumOrdinal('REVERB_TYPE', 'spring,  medium');
  check('resolveGen3EnumOrdinal(REVERB_TYPE, "spring,  medium") → ordinal 16 (tolerant)',
    'ordinal' in ord && ord.ordinal === 16, JSON.stringify(ord));

  // Reversed word order resolves too ("Music Hall" → the canonical "Hall, Music").
  const music = resolveGen3EnumOrdinal('REVERB_TYPE', 'Music Hall');
  check('resolveGen3EnumOrdinal(REVERB_TYPE, "Music Hall") → ordinal 45',
    'ordinal' in music && music.ordinal === 45, JSON.stringify(music));

  // FUZZ_TYPE: Blues OD resolves to ordinal 15 (the set value).
  const bluesOd = resolveGen3EnumOrdinal('FUZZ_TYPE', 'Blues OD');
  check('resolveGen3EnumOrdinal(FUZZ_TYPE, "Blues OD") → ordinal 15',
    'ordinal' in bluesOd && bluesOd.ordinal === 15, JSON.stringify(bluesOd));

  // Every valid name now resolves (no capture gate): "Room, Small" → ordinal 0.
  const roomSmall = resolveGen3EnumOrdinal('REVERB_TYPE', 'Room, Small');
  check('resolveGen3EnumOrdinal(REVERB_TYPE, "Room, Small") → ordinal 0 (no longer gated)',
    'ordinal' in roomSmall && roomSmall.ordinal === 0, JSON.stringify(roomSmall));

  // Unknown name → undefined ordinal with suggestions (no false ordinal).
  const unknown = resolveGen3EnumOrdinal('REVERB_TYPE', 'Not A Real Reverb');
  check('resolveGen3EnumOrdinal(REVERB_TYPE, bogus) → undefined ordinal + suggestions',
    'ordinal' in unknown && unknown.ordinal === undefined && unknown.suggestions.length > 0,
    JSON.stringify('ordinal' in unknown ? unknown.ordinal : unknown));

  // Non-enum param → noEnum.
  const noEnum = resolveGen3EnumOrdinal('REVERB_MIX', '50');
  check('resolveGen3EnumOrdinal(REVERB_MIX, ...) → noEnum (continuous param)',
    'noEnum' in noEnum, JSON.stringify(noEnum));
}

console.log('\nC11: 0x64 multipurpose-response reject predicate hardening:');
{
  const fm3 = createModernFractalCodec(0x11);
  // A genuine rejection: F0 00 01 74 11 64 [echoed_fn] [result_code] [cs] F7.
  const reject = [0xf0, 0x00, 0x01, 0x74, 0x11, 0x64, 0x01, 0x06, 0x00, 0xf7];
  check('reject [fn=01,code=06] is a multipurpose response', fm3.isMultipurposeResponse(reject) === true);
  const parsed = fm3.parseMultipurposeResponse(reject);
  check('reject parses → echoedFn 1, resultCode 6', parsed.echoedFn === 1 && parsed.resultCode === 6);
  check('reject matches when expectedFn echoes the sent fn (0x01)', fm3.isMultipurposeResponse(reject, 0x01) === true);
  check('reject REJECTED when expectedFn is a different op (0x0A) — echoed-fn guard',
    fm3.isMultipurposeResponse(reject, 0x0a) === false);
  // A longer 0x64 frame (e.g. an unsolicited tuner/tempo status stream) must NOT
  // be read as a reject, or its first two bytes become a garbage [fn,code].
  const stream = [0xf0, 0x00, 0x01, 0x74, 0x11, 0x64, 1, 2, 3, 4, 5, 6, 7, 8, 0x00, 0xf7];
  check('long 0x64 frame (payload>4) is NOT a reject — length guard',
    fm3.isMultipurposeResponse(stream) === false);
}

console.log('\nCache-derived enum names (III issue #13 cache fw 32.06, FM9 fw 12.0 cache):');
{
  // Each case: the device cache's label at an ordinal the family overlay used
  // to name differently, so set-by-name sent the wrong value.
  const cases: Array<[string, string, string | number, number]> = [
    ['delay', 'lfo1type', 'Log', 6],          // overlay had Smooth at 6, Log at 7 (= EXP)
    ['delay', 'lfo1type', 'Trapezoid', 8],
    ['chorus', 'lfotype', 'Astable', 9],
    ['delay', 'model', 'Zephyr', 22],         // overlay had Pan Delay at 22
    ['delay', 'model', 'Pan Delay', 24],
    ['pitch', 'tempo', '1/64 Trip', 0],       // PITCH_TEMPO has no "None": the AM4 list was one off
    ['pitch', 'tempo', '1/64', 1],
    ['amp', 'inputselect', 'SUM L+R', 2],     // overlay had L+R at 0
    ['amp', 'type', 'Deluxe Tweed Bright', 283],
    ['reverb', 'type', 'Small Room', 0],      // shipped spelling kept over "Room: Small Room"
    ['reverb', 'type', 'Asylum Hall', 36],
  ];
  for (const desc of [AXEFX3_DESCRIPTOR, FM9_DESCRIPTOR]) {
    for (const [block, key, name, ord] of cases) {
      const schema = desc.blocks[block]?.params[key];
      let got: unknown;
      try { got = schema?.encode?.(name); } catch (e) { got = (e as Error).message; }
      check(`${desc.id} ${block}.${key} "${name}" encodes ordinal ${ord}`, got === ord, String(got));
    }
    // A selector that had no names at all now has the device's own.
    const knee = desc.blocks['compressor']?.params['knee']?.enum_values;
    check(`${desc.id} compressor.knee is named from the cache`, knee?.[0] === 'HARD', JSON.stringify(knee?.[0]));
  }
}

console.log('\nC12: 5-septet float32 codec vs independent captured vectors (ForgeFX / fm3-protocol):');
{
  // ForgeFX's FractalSysex.cs pins these against the sKuhLight/fm3-protocol
  // Python ref (FM3 fw 12.0) — a DIFFERENT provenance from ours (BoodieTraps /
  // our FM9 capture), so byte agreement is genuine cross-validation of the
  // gen-3 SET value field (float32 at payload pos 12, LSB-first 5×7).
  const hex5 = (a: readonly number[]) => a.map((b) => b.toString(16).padStart(2, '0')).join('');
  check('encode5SeptetFloat32(3740.5) → 0010272b04', hex5(encode5SeptetFloat32(3740.5)) === '0010272b04', hex5(encode5SeptetFloat32(3740.5)));
  check('encode5SeptetFloat32(55.2) → 4d19731204', hex5(encode5SeptetFloat32(55.2)) === '4d19731204', hex5(encode5SeptetFloat32(55.2)));
  check('decode5SeptetFloat32(00 10 27 2b 04) → 3740.5', decode5SeptetFloat32(0x00, 0x10, 0x27, 0x2b, 0x04) === 3740.5, String(decode5SeptetFloat32(0x00, 0x10, 0x27, 0x2b, 0x04)));
}

console.log('\nC13: signed-raw-semitone decode (PITCH/PLEX/SYNTH/REVERB shift, issue #6):');
{
  // Byte-exact against a real SET->GET hardware roundtrip (FM9 fw 11.0 + III
  // fw 25.04, 2026-06-18): sentWire 0/16384/32767/49151/65534 (the standard
  // normalized-continuous sweep across displayMin=-24..displayMax=24) read
  // back as raw wire 65512/65525/0/12/24. int16(65512) = -24, matching the
  // SENT value exactly — the device's register is a native signed int16, not
  // a renormalized 0..65534 field, so the standard linear decode gets the
  // SIGN wrong at every non-zero wire value. See catalog.ts
  // SIGNED_RAW_SEMITONE_PARAMS / makeSignedRawSemitoneDecode.
  const roundtripPairs: ReadonlyArray<readonly [wire: number, display: number]> = [
    [65512, -24], [65525, -11], [0, 0], [12, 12], [24, 24],
  ];
  for (const { desc, block, key } of [
    { desc: FM9_DESCRIPTOR, block: 'pitch', key: 'shift1' },
    { desc: FM9_DESCRIPTOR, block: 'plex_delay', key: 'shift1' },
    { desc: FM9_DESCRIPTOR, block: 'synth', key: 'shift1' },
    { desc: FM9_DESCRIPTOR, block: 'reverb', key: 'shift1' },
    { desc: AXEFX3_DESCRIPTOR, block: 'pitch', key: 'shift1' },
    { desc: AXEFX3_DESCRIPTOR, block: 'plex_delay', key: 'shift1' },
    { desc: AXEFX3_DESCRIPTOR, block: 'synth', key: 'shift1' },
    { desc: AXEFX3_DESCRIPTOR, block: 'reverb', key: 'shift1' },
  ]) {
    const schema = desc.blocks[block]?.params[key];
    const id = `${desc.id} ${block}.${key}`;
    if (!schema) { check(`${id} exists`, false, 'block/param not found'); continue; }
    for (const [wire, display] of roundtripPairs) {
      check(`${id} decode(${wire}) = ${display} (captured hardware wire)`, schema.decode(wire) === display, `got ${schema.decode(wire)}`);
    }
    // SET direction: the range ends and zero are the exact linear wire.
    check(`${id} encode(-24) = 0`, schema.encode(-24) === 0, `got ${schema.encode(-24)}`);
    check(`${id} encode(24) = 65534`, schema.encode(24) === 65534, `got ${schema.encode(24)}`);
    check(`${id} encode(0) = 32767`, schema.encode(0) === 32767, `got ${schema.encode(0)}`);
    // Issue #32: the unit TRUNCATES toward zero when it rescales the wire onto
    // its integer register (the sweep above: 16384 -> -11, 49151 -> +12), so
    // the exact linear wire for +7 landed as 6 and -5 as -4. Every whole
    // semitone must survive the unit's own law, and must also survive a unit
    // that rounds instead.
    const truncated = (wire: number): number => Math.trunc((wire / 65534) * 48 - 24);
    const rounded = (wire: number): number => Math.round((wire / 65534) * 48 - 24);
    let landed = true;
    for (let st = -24; st <= 24; st++) {
      const wire = schema.encode(st);
      if (truncated(wire) !== st || rounded(wire) !== st) landed = false;
    }
    check(`${id} every semitone -24..+24 lands on itself under truncation and under rounding`, landed,
      `+7 -> wire ${schema.encode(7)} -> ${truncated(schema.encode(7))}, -5 -> wire ${schema.encode(-5)} -> ${truncated(schema.encode(-5))}`);
    check(`${id} the old exact-linear wire reproduces the report (+7 -> 6, -5 -> -4)`, truncated(42324) === 6 && truncated(25941) === -4);
  }
  // Issue #32: phaser Order is a 6-entry list of stage counts (2..12), not a
  // 1..12 count. Its display values are the stage counts; the wire is the
  // ordinal (ordinal 0 = "2", read in Axe-Edit on an Axe-Fx III).
  for (const desc of [AXEFX3_DESCRIPTOR, FM9_DESCRIPTOR]) {
    const order = desc.blocks['phaser']?.params['order'];
    const enc = (v: number | string): number | string => { try { return order!.encode(v); } catch (e) { return (e as Error).message; } };
    check(`${desc.id} phaser.order "6" stages encodes to ordinal 2`, enc('6') === 2, `got ${enc('6')}`);
    check(`${desc.id} phaser.order "12" stages encodes to ordinal 5`, enc('12') === 5, `got ${enc('12')}`);
    check(`${desc.id} phaser.order ordinal 0 decodes to "2"`, order?.decode(0) === '2', `got ${String(order?.decode(0))}`);
  }
  // Issue #32: a param the device's editor defines no range for (an all-zero
  // cache row: graphic_eq.mix on the III) refuses a write instead of sending
  // the display number as raw wire. Reads still pass through.
  {
    const mix = AXEFX3_DESCRIPTOR.blocks['graphic_eq']?.params['mix'];
    let refused = '';
    try { mix?.encode(60); } catch (e) { refused = (e as Error).message; }
    check('axe-fx-iii graphic_eq.mix write is refused, not sent as raw wire', /cannot be written/.test(refused), `got ${refused || 'no refusal'}`);
    check('axe-fx-iii graphic_eq.mix still reads', mix?.decode(1234) === 1234);
    const level = AXEFX3_DESCRIPTOR.blocks['reverb']?.params['mix'];
    check('axe-fx-iii reverb.mix (a real param) still encodes', typeof level?.encode(50) === 'number');
  }
  // FM3 shares the same firmware symbols (family-wide overlay list); no FM3
  // hardware roundtrip exists yet, but the wiring must still be live.
  const fm3Schema = FM3_DESCRIPTOR.blocks['pitch']?.params['shift1'];
  check('fm3 pitch.shift1 decode(65512) = -24 (family-wide, community-beta)', fm3Schema?.decode(65512) === -24, `got ${fm3Schema?.decode(65512)}`);
}

// ── Every advertised slug resolves through the WRITE path ──────────
//
// The defect this gate exists for: `writer.ts` resolved a placement by
// handing the descriptor SLUG to `resolveEffectId`, which matches display
// names ("Graphic EQ") and 3-letter group codes ("GEQ"), never slugs. Blocks
// whose slug happens to equal their display name worked; the other 15 per
// device did not, among them `graphic_eq`, `gate_expander`, `volume_pan`,
// `multitap_delay` and `parametric_eq`. Every one is advertised by
// describe_device and list_params, so an agent doing exactly what it was told
// got "Unknown Axe-Fx III block" naming a block the device really has, and on
// an FM9 it got the III's name in the bargain.
//
// The read paths were always correct (`resolveBlockOrThrow`), which is why
// this survived: reads and writes disagreed about what a block was called.
// So the assertion is a CROSS-CHECK, not a list: every slug the descriptor
// advertises must resolve the same way on the write path as on the read path,
// or refuse with a structured reason. A hardcoded roster would go stale; this
// cannot, because it is derived from what the device advertises.
{
  console.log('\nEvery advertised block slug resolves through the WRITE path:');
  for (const d of MODERN_FRACTAL_DESCRIPTORS) {
    const slugs = Object.keys(d.blocks);
    const broken: string[] = [];
    const refusedWithReason: string[] = [];
    for (const slug of slugs) {
      try {
        // Answer the post-write status read (an empty dump) so each slug costs
        // one round-trip instead of a read timeout.
        const conn = mockConnect({ responder: (b: number[]) => (b[5] === 0x13 ? [buildGen3StatusDumpFrame(b[4], [])] : []), ackLatencyMs: 0 });
        await d.writer.setBypass!({ conn, descriptor: d } as never, slug, true);
      } catch (err) {
        const code = err instanceof DispatchError ? err.code : '(plain Error)';
        // `unknown_block` on a slug the descriptor itself advertises is the
        // bug. `capability_not_supported` is the honest answer for a block
        // with no addressable effect id (NAM, Global Block, Shunt, the
        // FC-only ones), and a plain Error is a defect in its own right
        // because it loses the code the dispatcher routes on.
        if (code === 'unknown_block' || code === '(plain Error)') broken.push(`${slug} [${code}]`);
        else if (code === 'capability_not_supported') refusedWithReason.push(slug);
      }
    }
    check(
      `${d.id}: all ${slugs.length} advertised slugs resolve or refuse with a reason (${refusedWithReason.length} not addressable)`,
      broken.length === 0,
      broken.length > 0 ? `unresolvable: ${broken.join(', ')}` : undefined,
    );
    // Self-coverage: if the roster ever came back empty this leg would pass
    // having checked nothing, which is precisely how the original defect hid.
    check(`${d.id}: the slug roster is non-empty (this leg measured something)`, slugs.length >= 20, `got ${slugs.length}`);
  }

  // Editor-typecode tapers (community PR #24, FM3 fw 12 panel text): class 0x4X
  // rows are log10 and 0x52 rows are a 0..10 knob. Before, PEQ frequencies and
  // ~200 other wide-range knobs per device encoded linear, so "200 Hz" on a
  // 20..2000 band landed near 20 Hz. The geometric mean of a log10 window must
  // sit at mid-wire; a 0x52 knob reports 0..10 with 5 at mid-wire.
  console.log('\nEditor-typecode tapers (log10 class 0x4X, 0..10 knob 0x52):');
  {
    const midFrac = (p: { encode?: (v: number) => unknown }, a: number, z: number, m: number): number => {
      const lo = Number(p.encode!(a)), hi = Number(p.encode!(z));
      return (Number(p.encode!(m)) - lo) / (hi - lo);
    };
    for (const d of MODERN_FRACTAL_DESCRIPTORS) {
      if (d.id === 'vp4') continue;
      const peq = d.blocks.parametric_eq?.params.freq1 as { encode?: (v: number) => unknown; display_min?: number; display_max?: number } | undefined;
      check(`${d.id}: parametric_eq.freq1 is a 20..2000 Hz window`,
        peq?.display_min === 20 && peq?.display_max === 2000, `got ${peq?.display_min}..${peq?.display_max}`);
      if (peq?.encode) {
        const f = midFrac(peq, 20, 2000, 200);
        check(`${d.id}: parametric_eq.freq1 200 Hz encodes at mid-wire (log10)`, Math.abs(f - 0.5) < 0.01, `fraction ${f.toFixed(3)}`);
      }
      const drv = d.blocks.chorus?.params.drive as { encode?: (v: number) => unknown; display_min?: number; display_max?: number; unit?: string } | undefined;
      check(`${d.id}: chorus.drive is a 0..10 knob (typecode 0x52)`,
        drv?.display_min === 0 && drv?.display_max === 10 && drv?.unit === 'knob_0_10',
        `got ${drv?.unit} ${drv?.display_min}..${drv?.display_max}`);
      if (drv?.encode) {
        const f = midFrac(drv, 0, 10, 5);
        check(`${d.id}: chorus.drive 5 encodes at mid-wire (linear knob)`, Math.abs(f - 0.5) < 0.01, `fraction ${f.toFixed(3)}`);
      }
      const lowcut = d.blocks.reverb?.params.lowcut as { encode?: (v: number) => unknown; display_min?: number; display_max?: number } | undefined;
      if (lowcut?.encode && (lowcut.display_min ?? 0) > 0) {
        const a = lowcut.display_min!, z = lowcut.display_max!;
        const f = midFrac(lowcut, a, z, Math.sqrt(a * z));
        check(`${d.id}: reverb.lowcut stays log10 (the BK-096 field point)`, Math.abs(f - 0.5) < 0.01, `fraction ${f.toFixed(3)}`);
      }
    }
  }

  // Print precision from the device cache (2026-11-26): the low nibble of the
  // row's editor typecode is the decimals the panel prints. In-device on the
  // Axe-Fx II (its own cache vs its own panel text): 398 of 413. FM3 panel
  // text (PR #24): input trim "1.000" = DISTORT_TRIM 0x43.
  // (scripts/_research/review-typecode-decimals.ts)
  console.log('\nPrint precision from the editor typecode nibble:');
  {
    const row = (typecode: number | undefined, displayMin = 0, displayMax = 1000) =>
      ({ kind: 'float' as const, displayMin, displayMax, step: 1, scale: 1, typecode });
    const cases: Array<[string, number, number]> = [
      ['0x430 (delay "300 ms") -> 0', devicePrintDecimals(row(0x430)), 0],
      ['0x431 (reverb delay "12.5 ms"; a step of 1 must not make it 0) -> 1', devicePrintDecimals(row(0x431)), 1],
      ['0x562 -> 2', devicePrintDecimals(row(0x562)), 2],
      ['0x43 (FM3 input trim "1.000") -> 3', devicePrintDecimals(row(0x43, 0.1, 10)), 3],
      ['nibble 4 caps at 3', devicePrintDecimals(row(0x434)), 3],
      ['0x52 knob (window remapped to 0..10) keeps 2', devicePrintDecimals(row(0x52)), 2],
      ['0x152 knob keeps 2 even with a fine step',
        devicePrintDecimals({ kind: 'float', displayMin: 0, displayMax: 1000, step: 0.001, scale: 1, typecode: 0x152 }), 2],
      ['no typecode keeps 2', devicePrintDecimals(row(undefined)), 2],
      ['nibble 0 on a 0..1 window (2 readings) keeps 2', devicePrintDecimals(row(0x570, 0, 1)), 2],
      ['nibble 1 on a 0..1 window (10 steps) -> 1', devicePrintDecimals(row(0x571, 0, 1)), 1],
      ['0x570 mix stepping 0.1 % (II chorus.mix prints "25.2 %") -> 1',
        devicePrintDecimals({ kind: 'float', displayMin: 0, displayMax: 100, step: 0.001, scale: 100, typecode: 0x570 }), 1],
      ['a coarser step never lowers the nibble (0x431 stepping 1) -> 1',
        devicePrintDecimals({ kind: 'float', displayMin: 0, displayMax: 1000, step: 1, scale: 1, typecode: 0x431 }), 1],
      ['enum row keeps 2', devicePrintDecimals({ kind: 'enum', displayMin: 0, displayMax: 3, step: 1, scale: 1, typecode: 0x10 }), 2],
    ];
    for (const [label, got, want] of cases) check(`devicePrintDecimals ${label}`, got === want, `got ${got}`);
    for (const d of MODERN_FRACTAL_DESCRIPTORS) {
      if (d.id === 'vp4') continue;
      // Real params at each precision: the most decimals any read shows.
      const maxDec = (block: string, name: string): number | undefined => {
        const s = d.blocks[block]?.params[name];
        if (!s) return undefined;
        let m = 0;
        for (let w = 0; w <= 65534; w += 257) {
          const v = s.decode(w);
          if (typeof v === 'number') m = Math.max(m, (String(v).split('.')[1] ?? '').length);
        }
        return m;
      };
      for (const [block, name, want, why] of [
        ['amp', 'trim', 3, 'FM3 panel "1.000", typecode 0x43'],
        ['reverb', 'mix', 1, 'typecode 0x571'],
        ['delay', 'time', 0, 'FM3 panel "300 ms", typecode 0x430'],
        ['chorus', 'mix', 1, 'typecode 0x570, step 0.1 %'],
      ] as const) {
        const got = maxDec(block, name);
        check(`${d.id}: ${block}.${name} reads ${want} decimals (${why})`, got === want, `got ${got}`);
      }
      // A read must survive a write and re-read at its own precision, and the
      // decode endpoints must sit on the advertised bounds.
      let bad = 0, n = 0; const ex: string[] = [];
      for (const [slug, b] of Object.entries(d.blocks)) for (const [name, s] of Object.entries(b.params)) {
        if (s.wire_kind !== 'continuous' || s.display_min === undefined || s.enum_values) continue;
        if (SIGNED_RAW_SEMITONE_PARAMS.has((s as { parameter_name?: string }).parameter_name ?? '')) continue;
        // pass-through meters and spares refuse writes and carry no calibration
        try { s.encode(s.display_min); } catch { continue; }
        for (const w of [0, 65534]) {
          const v = (() => { try { return s.decode(w); } catch { return undefined; } })();
          if (typeof v === 'number' && v !== (w === 0 ? s.display_min : s.display_max)) { bad++; if (ex.length < 3) ex.push(`${slug}.${name} decode(${w}) ${v}`); }
        }
        for (let w = 0; w <= 65534; w += 997) {
          let v: unknown; try { v = s.decode(w); } catch { continue; }
          if (typeof v !== 'number') continue;
          let wire: number; try { wire = Number(s.encode(v)); } catch { continue; }
          n++;
          const back = s.decode(wire);
          if (back !== v) { bad++; if (ex.length < 3) ex.push(`${slug}.${name} ${v} -> ${back}`); }
        }
      }
      check(`${d.id}: every continuous read survives a write + re-read, and decodes its bounds exactly (${n} reads)`, bad === 0, ex.join('; '));
    }
  }

  // FM3 store ignores its destination and overwrites the LOADED preset
  // (community PR #24, fw 12 hardware). save_preset to another location must
  // refuse before anything but the location query goes out.
  console.log('\nFM3 save_preset refuses a target other than the loaded location:');
  {
    const fm3 = MODERN_FRACTAL_DESCRIPTORS.find((d) => d.id === 'fm3')!;
    const nameFrame = (preset: number, name: string): number[] => {
      const body = [0xf0, 0x00, 0x01, 0x74, 0x11, 0x0d, preset & 0x7f, (preset >> 7) & 0x7f,
        ...name.padEnd(32, ' ').split('').map((c) => c.charCodeAt(0))];
      return [...body, body.reduce((a, b) => a ^ b, 0) & 0x7f, 0xf7];
    };
    const run = async (target: number): Promise<{ code?: string; sent: number[][] }> => {
      const sent: number[][] = [];
      const ctx = {
        conn: {
          send: (b: number[]) => { sent.push(b); },
          receiveSysExMatching: (m: (b: number[]) => boolean) => {
            const f = nameFrame(100, 'Loaded One');
            return m(f) ? Promise.resolve(f) : Promise.reject(new Error('mock-timeout'));
          },
          onMessage: () => () => {},
          close: () => {},
        },
        descriptor: fm3,
      } as never;
      try { await fm3.writer.savePreset!(ctx, target as never, 'New Name'); return { sent }; }
      catch (e) { return { code: e instanceof DispatchError ? e.code : String(e), sent }; }
    };
    const away = await run(200);
    check('fm3: save to 200 while 100 is loaded refuses (capability_not_supported)', away.code === 'capability_not_supported', `got ${away.code}`);
    check('fm3: the refusal sent only the location query (no rename, no store)',
      away.sent.length === 1 && away.sent[0][5] === 0x0d, `sent ${away.sent.length} frame(s)`);
    const home = await run(100);
    check('fm3: save to the loaded location 100 is not refused by this guard', home.code !== 'capability_not_supported' && home.sent.length > 1,
      `got ${home.code ?? 'ok'}, sent ${home.sent.length}`);
  }

  // set_channel: fn=0x0B select, verified by a fresh fn=0x13 status read. The
  // mock device holds Amp 1 (effect 58) and moves its channel on a 0x0B frame.
  console.log('\nset_channel selects a channel and confirms it from the status dump:');
  {
    const fm3 = MODERN_FRACTAL_DESCRIPTORS.find((d) => d.id === 'fm3')!;
    const run = async (start: number, channel: string | number, block = 'amp', ignoreSelect = false) => {
      let current = start;
      const sent: number[][] = [];
      const status = (): number[] => {
        const body = [0xf0, 0x00, 0x01, 0x74, 0x11, 0x13, 58 & 0x7f, 58 >> 7, (4 << 4) | (current << 1)];
        return [...body, body.reduce((a, b) => a ^ b, 0) & 0x7f, 0xf7];
      };
      const ctx = {
        conn: {
          send: (b: number[]) => { sent.push(b); if (b[5] === 0x0b && !ignoreSelect) current = b[8]; },
          receiveSysExMatching: (m: (b: number[]) => boolean) => {
            const f = status();
            return m(f) ? Promise.resolve(f) : Promise.reject(new Error('mock-timeout'));
          },
          onMessage: () => () => {},
          close: () => {},
        },
        descriptor: fm3,
      } as never;
      try {
        const r = await fm3.writer.setChannel!(ctx, block, channel);
        return { r, sent, current };
      } catch (e) {
        return { code: e instanceof DispatchError ? e.code : String(e), sent, current };
      }
    };
    const toB = await run(0, 'B');
    check('fm3 set_channel: A -> B sends one 0x0B frame and acks on the fresh read',
      toB.r?.acked === true && toB.r?.channel === 'B' && toB.current === 1 &&
        toB.sent.filter((f) => f[5] === 0x0b).length === 1,
      JSON.stringify(toB.r));
    const same = await run(2, 'c');
    check('fm3 set_channel: already on C sends no select', same.r?.acked === true && same.sent.every((f) => f[5] !== 0x0b));
    const byIndex = await run(0, 3);
    check('fm3 set_channel: 0-based index 3 selects D', byIndex.r?.channel === 'D' && byIndex.current === 3);
    const ignored = await run(0, 'B', 'amp', true);
    check('fm3 set_channel: a select the device did not take reports acked:false',
      ignored.r?.acked === false && /reports channel A/.test(ignored.r?.warning ?? ''), JSON.stringify(ignored.r));
    const bad = await run(0, 'E');
    check('fm3 set_channel: channel E refuses with bad_channel before sending', bad.code === 'bad_channel' && bad.sent.length === 0);
    const absent = await run(0, 'B', 'reverb');
    check('fm3 set_channel: a block absent from the status dump refuses, nothing selected',
      absent.code === 'capability_not_supported' && absent.sent.every((f) => f[5] !== 0x0b), `got ${absent.code}`);
    const vp4 = MODERN_FRACTAL_DESCRIPTORS.find((d) => d.id === 'vp4')!;
    let vp4Code: string | undefined;
    try { await vp4.writer.setChannel!({ conn: {} as never, descriptor: vp4 } as never, 'drive', 'B'); }
    catch (e) { vp4Code = e instanceof DispatchError ? e.code : String(e); }
    check('vp4 set_channel: gated (not in write_allowlist)', vp4Code === 'capability_not_supported', `got ${vp4Code}`);
  }

  // A III owner's sweep tried the names a person reaches for (vol_pan, tremolo,
  // megatap, ring_mod, multi_delay, "tone match") and every one was refused,
  // though each block exists under its full catalog name. Short names now map
  // to the catalog name, and a typed name is tried in slug form.
  console.log('\nShort and typed block names reach the catalog block:');
  const iii = MODERN_FRACTAL_DESCRIPTORS.find((d) => d.id === 'axe-fx-iii')!;
  const expectations: Array<[string, string]> = [
    ['vol_pan', 'volume_pan'], ['volpan', 'volume_pan'], ['pan_trem', 'pan_tremolo'], ['tremolo', 'pan_tremolo'],
    ['megatap', 'megatap_delay'], ['ring_mod', 'ring_modulator'], ['multiband_comp', 'multiband_compressor'],
    ['multi_delay', 'multitap_delay'], ['ten_tap', 'ten_tap_delay'], ['rta', 'real_time_analyzer'],
    ['tone match', 'tone_match'], ['Tone Match', 'tone_match'], ['Vol-Pan', 'volume_pan'], ['Plex Delay', 'plex_delay'],
  ];
  const wrong = expectations.filter(([typed, want]) => {
    try { return resolveBlockName(iii, typed) !== want; } catch { return true; }
  });
  check(`axe-fx-iii: ${expectations.length} short and typed names resolve to their catalog block`,
    wrong.length === 0, wrong.map(([t, w]) => `${t} -> ${w}`).join(', '));
  let stillRefuses = false;
  try { resolveBlockName(iii, 'wobble'); } catch (e) { stillRefuses = e instanceof DispatchError && e.code === 'unknown_block'; }
  check('axe-fx-iii: a name that is no block still refuses with unknown_block', stillRefuses);
  // Issue #35: set_block took only the full catalog name while set_param /
  // set_bypass took the short one. It now resolves the same names, and a
  // non-block placement word still reaches the writer unchanged.
  const setBlockWrong = expectations.filter(([typed, want]) => resolveSetBlockType(iii, typed) !== want);
  check(`axe-fx-iii: set_block resolves the same ${expectations.length} short and typed names`,
    setBlockWrong.length === 0, setBlockWrong.map(([t, w]) => `${t} -> ${w}`).join(', '));
  check('axe-fx-iii: set_block passes "none" and "shunt" through to the writer unchanged',
    resolveSetBlockType(iii, 'none') === 'none' && resolveSetBlockType(iii, 'shunt') === 'shunt');
  for (const d of MODERN_FRACTAL_DESCRIPTORS) {
    const dangling = Object.entries(d.block_aliases ?? {}).filter(([short, full]) => !(full in d.blocks) || short in d.blocks);
    check(`${d.id}: every short name points at a block this device has, and shadows none`,
      dangling.length === 0, dangling.map(([a, b]) => `${a} -> ${b}`).join(', '));
  }

  // A shunt is NOT a cleared cell: the grid word carries block type 0x08 plus
  // a sequential index (gridLayout.ts). set_block used to advertise "shunt" as
  // a synonym for "none" in its own error text and then refuse it. It must now
  // refuse with a reason that says why, and must never quietly send blockId 0.
  let shuntCode = '(no throw)';
  let shuntMsg = '';
  try {
    const conn = mockConnect({ responder: () => [], ackLatencyMs: 0 });
    await AXEFX3_DESCRIPTOR.writer.setBlock!(
      { conn, descriptor: AXEFX3_DESCRIPTOR } as never,
      { row: 1, col: 2 } as never,
      { block_type: 'shunt' } as never,
    );
  } catch (err) {
    shuntCode = err instanceof DispatchError ? err.code : '(plain Error)';
    shuntMsg = err instanceof Error ? err.message : '';
  }
  // Since 2026-11-25 set_block PLACES a shunt (id 1024 + the lowest free
  // index from a live grid read). With no grid answer it refuses, never
  // guessing an index and never sending blockId 0.
  check('set_block "shunt" with no grid read refuses (no_ack)', shuntCode === 'no_ack', `got ${shuntCode}`);
  check('the shunt refusal says it needs a live grid read', /free shunt index from a live grid read/i.test(shuntMsg), shuntMsg.slice(0, 90));
}

console.log('');
if (failures > 0) {
  console.error(`FAIL — ${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All modern Fractal family checks passed.');
