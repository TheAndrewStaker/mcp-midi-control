/**
 * Golden: Boss RC `.RC0` codec + RC-505mk2 + RC-600 field dictionaries.
 *
 * Self-contained (no corpus needed): builds a synthetic mk2-shaped memory,
 * proves the codec round-trips byte-exact, then locks the device-confirmed
 * (2026-07-07) RC-505mk2 dictionaries — ASSIGN A..J author, TARGET
 * `H=(track-1)*11+fn`, SOURCE `C=cc+6` / CTL, NAME char codes, and the A/B
 * `<count>` version arbitration — including the hardware-confirmed Memory 1
 * scene ping-pong decode. The real-file corpus is gitignored, so this synthetic
 * golden is what runs in preflight; the codec's byte-exactness against the real
 * mk2 files is recorded in docs/manuals/other-gear/RC-505mk2-RC0-SCHEMA.md.
 *
 * A second section (2026-07-09) locks the RC-600 config added this session:
 * a synthetic RC-600-shaped memory (envelope + NAME "BasicA" byte-matching the
 * real `paulelong/RCEditor` corpus file `MEMORY001A.RC0`, see
 * `packages/boss-rc/src/codec/rc600.ts`'s module docstring), the RC-600's
 * read-only-ordinal ASSIGN decode (raw `SOURCE#n`/`TARGET#n` tokens, never a
 * guessed label), the PC-based live memory recall, and the `apply_preset`
 * gate that REFUSES to author a populated assign slot while still allowing a
 * rename / whole-table blank.
 *
 * Run via:  npx tsx scripts/verify-bossrc.ts
 */

import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parseRc0,
  serializeRc0,
  getLeaf,
  setLeaf,
  decodeCharCodes,
} from '@mcp-midi-control/boss-rc/codec/rc0.js';
import {
  authorAssign,
  authorName,
  readName,
  encodeName,
  trackTargetOrdinal,
  sourceOrdinal,
  parseCount,
  formatCount,
  readCount,
  activeSlot,
  planWrite,
  setCount,
  decodeSource,
  decodeTarget,
  readAllAssigns,
  memoryIdIn,
  sourceOrdinalFromDisplay,
  SOURCE_ENUM_VALUES,
  type AssignSpec,
} from '@mcp-midi-control/boss-rc/codec/mk2.js';
import {
  readAllAssigns as rc600ReadAllAssigns,
  clearAssign as rc600ClearAssign,
  TRACK_COUNT as RC600_TRACK_COUNT,
} from '@mcp-midi-control/boss-rc/codec/rc600.js';
import {
  memoryFilename,
  readActiveMemory,
  writeMemory,
} from '@mcp-midi-control/boss-rc/storage/memoryStore.js';
import { isRc505Root } from '@mcp-midi-control/boss-rc/storage/discovery.js';
import { readLoopSummary, loopSummaryLine } from '@mcp-midi-control/boss-rc/codec/loops.js';
import { readSystemSettings } from '@mcp-midi-control/boss-rc/storage/systemSettings.js';
import { RC_505_MK2_DESCRIPTOR, RC600_CONFIG, RC_600_DESCRIPTOR } from '@mcp-midi-control/boss-rc/descriptor.js';
import { createNullMidiConnection } from '@mcp-midi-control/core/midi/transport.js';
import type { DispatchCtx, PresetSpec } from '@mcp-midi-control/core/protocol-generic/types.js';
import { registerDevice, clearRegistry } from '@mcp-midi-control/core/protocol-generic/registry.js';
import { executeApplyPreset } from '@mcp-midi-control/core/protocol-generic/dispatcher.js';

let failures = 0;
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    console.log(`  ok    ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
function eq<T>(name: string, actual: T, expected: T): void {
  check(name, actual === expected, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}
function throws(name: string, fn: () => unknown): void {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  check(name, threw, 'expected a throw');
}
async function throwsAsync(name: string, fn: () => Promise<unknown>): Promise<void> {
  let threw = false;
  try {
    await fn();
  } catch {
    threw = true;
  }
  check(name, threw, 'expected a throw');
}

/** Build a synthetic mk2-shaped .RC0: one memory, NAME + ASSIGN1..16, trailing <count>. No final newline (mk2 form). */
function syntheticMemory(): string {
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="utf-8"?>');
  lines.push('<database name="RC-505MK2" revision="0">');
  lines.push('<mem id="0">');
  // NAME A..L, "Basic" then space-padded
  lines.push('\t<NAME>');
  const nameCodes = encodeName('Basic');
  ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'].forEach((L, i) =>
    lines.push(`\t\t<${L}>${nameCodes[i]}</${L}>`),
  );
  lines.push('\t</NAME>');
  // ASSIGN1..16, each the real-file default A0 B0 C0 D0 E0 F127 G0 H0 I0 J1
  for (let n = 1; n <= 16; n++) {
    lines.push(`\t<ASSIGN${n}>`);
    const defaults: Record<string, number> = { A: 0, B: 0, C: 0, D: 0, E: 0, F: 127, G: 0, H: 0, I: 0, J: 1 };
    for (const [L, v] of Object.entries(defaults)) lines.push(`\t\t<${L}>${v}</${L}>`);
    lines.push(`\t</ASSIGN${n}>`);
  }
  lines.push('</mem>');
  lines.push('</database>');
  lines.push('<count>0001</count>'); // no trailing newline
  return lines.join('\n');
}

console.log('boss-rc .RC0 codec + RC-505mk2 dictionary:');

// 1. Byte-exact round-trip of an unedited file.
const src = syntheticMemory();
const doc0 = parseRc0(src);
eq('round-trip byte-exact (unedited)', serializeRc0(doc0), src);
eq('NAME decodes', decodeCharCodes(doc0, 'database/mem#0/NAME'), 'Basic');
eq('trailing <count> indexed', getLeaf(doc0, 'count'), '0001');
eq('ASSIGN1 default F (ACT.HI)', getLeaf(doc0, 'database/mem#0/ASSIGN1/F'), '127');
eq('ASSIGN16 present', getLeaf(doc0, 'database/mem#0/ASSIGN16/J'), '1');

// 2. TARGET ordinal math: H = (track-1)*11 + fn. Confirmed points from the doc.
eq('TRK1 REC/PLY = 0', trackTargetOrdinal(1, 'REC/PLY'), 0);
eq('TRK2 REC/PLY = 11', trackTargetOrdinal(2, 'REC/PLY'), 11);
eq('TRK2 PLY/STP = 12', trackTargetOrdinal(2, 'PLY/STP'), 12);
eq('TRK2 STOP = 13', trackTargetOrdinal(2, 'STOP'), 13);
eq('TRK3 REC/PLY = 22', trackTargetOrdinal(3, 'REC/PLY'), 22);
eq('TRK3 PLY/STP = 23', trackTargetOrdinal(3, 'PLY/STP'), 23);
eq('TRK3 STOP = 24', trackTargetOrdinal(3, 'STOP'), 24);
eq('TRK5 LEVEL = 54', trackTargetOrdinal(5, 'LEVEL'), 54);

// 3. SOURCE ordinal: CTL fixed, CC#64-95 = cc+6, and the 34 entries between them.
eq('CTL1 source = 33', sourceOrdinal({ kind: 'ctl', n: 1 }), 33);
eq('CTL2 source = 34', sourceOrdinal({ kind: 'ctl', n: 2 }), 34);
eq('CTL3 source = 35', sourceOrdinal({ kind: 'ctl', n: 3 }), 35);
eq('CC#64 source = 70', sourceOrdinal({ kind: 'cc', cc: 64 }), 70);
eq('CC#80 source = 86', sourceOrdinal({ kind: 'cc', cc: 80 }), 86);
eq('CC#81 source = 87', sourceOrdinal({ kind: 'cc', cc: 81 }), 87);
eq('CC#82 source = 88', sourceOrdinal({ kind: 'cc', cc: 82 }), 88);
eq('CC#95 source = 101', sourceOrdinal({ kind: 'cc', cc: 95 }), 101);
eq('CTL4 source = 36', sourceOrdinal({ kind: 'ctl', n: 4 }), 36);
eq('EXP1 source = 37', sourceOrdinal({ kind: 'exp', n: 1 }), 37);
eq('EXP2 source = 38', sourceOrdinal({ kind: 'exp', n: 2 }), 38);
eq('CC#1 source = 39', sourceOrdinal({ kind: 'cc', cc: 1 }), 39);
eq('CC#31 source = 69, one below CC#64', sourceOrdinal({ kind: 'cc', cc: 31 }), 69);
throws('CC#32 source refused (the unit has no such source)', () => sourceOrdinal({ kind: 'cc', cc: 32 }));
throws('CC#96 source refused (the unit has no such source)', () => sourceOrdinal({ kind: 'cc', cc: 96 }));
// The guide's list, counted from 0, must land on every confirmed ordinal.
const SOURCE_LIST = [
  ...['REC/DB', 'PLY/STP'].flatMap((f) => [1, 2, 3, 4, 5].map((t) => `TRK${t} ${f}`)), 'SYNC ST/STP',
  ...['FX (PLY)', 'TR (PLY)', 'FX (UND)', 'TR (UND)'].flatMap((f) => [1, 2, 3, 4, 5].map((t) => `TRK${t} ${f}`)),
  'IN FX KNOB', 'TR FX KNOB', 'CTL1', 'CTL2', 'CTL3', 'CTL4', 'EXP1', 'EXP2',
  ...Array.from({ length: 31 }, (_, i) => `CC#${i + 1}`), ...Array.from({ length: 32 }, (_, i) => `CC#${i + 64}`),
];
eq('SOURCE table matches the guide list position for every author-legal source',
  Object.entries(SOURCE_ENUM_VALUES).filter(([o, label]) => SOURCE_LIST[Number(o)] !== label).length, 0);
// Author-path source labels.
eq('sourceOrdinalFromDisplay("CTL3") = 35 (author-legal)', sourceOrdinalFromDisplay('CTL3'), 35);
eq('sourceOrdinalFromDisplay("CTL4") = 36', sourceOrdinalFromDisplay('CTL4'), 36);
eq('sourceOrdinalFromDisplay("exp2") = 38', sourceOrdinalFromDisplay('exp2'), 38);
throws('sourceOrdinalFromDisplay(32) refused (TR FX KNOB is not author-legal)', () => sourceOrdinalFromDisplay(32));

// 4. authorAssign: the hardware-confirmed Memory 1 scene ping-pong.
//    CC#81 -> TRK2 PLY/STP + TRK3 STOP;  CC#82 -> TRK3 PLY/STP + TRK2 STOP.
const doc = parseRc0(src);
const pingPong: Array<{ slot: number; spec: AssignSpec; expC: number; expH: number }> = [
  { slot: 1, spec: { sw: true, source: { kind: 'cc', cc: 81 }, target: { track: 2, fn: 'PLY/STP' } }, expC: 87, expH: 12 },
  { slot: 2, spec: { sw: true, source: { kind: 'cc', cc: 81 }, target: { track: 3, fn: 'STOP' } }, expC: 87, expH: 24 },
  { slot: 3, spec: { sw: true, source: { kind: 'cc', cc: 82 }, target: { track: 3, fn: 'PLY/STP' } }, expC: 88, expH: 23 },
  { slot: 4, spec: { sw: true, source: { kind: 'cc', cc: 82 }, target: { track: 2, fn: 'STOP' } }, expC: 88, expH: 13 },
];
for (const { slot, spec, expC, expH } of pingPong) {
  authorAssign(doc, 0, slot, spec);
  const b = `database/mem#0/ASSIGN${slot}`;
  eq(`ASSIGN${slot} SW=1`, getLeaf(doc, `${b}/A`), '1');
  eq(`ASSIGN${slot} SOURCE C=${expC}`, getLeaf(doc, `${b}/C`), String(expC));
  eq(`ASSIGN${slot} TARGET H=${expH}`, getLeaf(doc, `${b}/H`), String(expH));
  eq(`ASSIGN${slot} MODE=MOMENT (B=0)`, getLeaf(doc, `${b}/B`), '0');
  eq(`ASSIGN${slot} ACT.HI F=127`, getLeaf(doc, `${b}/F`), '127');
}
throws('authorAssign refuses a missing memory/block', () =>
  authorAssign(doc, 9, 1, { sw: true, source: { kind: 'ctl', n: 1 }, target: { track: 1, fn: 'REC/PLY' } }),
);
throws('authorAssign refuses slot out of 1..16', () =>
  authorAssign(doc, 0, 17, { sw: true, source: { kind: 'ctl', n: 1 }, target: { track: 1, fn: 'REC/PLY' } }),
);

// 5. Surgical write preserves every other byte: only the intended lines changed.
const before = src.split('\n');
const after = serializeRc0(doc).split('\n');
const changed = before.reduce((n, line, i) => n + (line === after[i] ? 0 : 1), 0);
// 4 assigns × (A,B,C,D,E,F,G,H,I,J) = 40 leaf lines, but defaults that match (D,E,G,I unchanged=0;
// F unchanged=127; for the STOP/PLY-STP specs J default=1 unchanged, A changes 0->1). Count precisely by diffing.
check('surgical edit changed only ASSIGN1-4 leaf lines', changed > 0 && changed <= 40, `changed=${changed}`);
check('line count preserved (no structural drift)', before.length === after.length, `${before.length} vs ${after.length}`);

// 6. NAME author + read round-trip.
eq('encodeName pads to 12', encodeName('MCP TEST').length, 12);
eq('encodeName "MCP" first code = M(77)', encodeName('MCP TEST')[0], 77);
throws('encodeName rejects non-ASCII', () => encodeName('café'));
const doc2 = parseRc0(src);
authorName(doc2, 0, 'MCP TEST');
eq('authorName + readName round-trip', readName(doc2, 0), 'MCP TEST');

// 7. A/B <count> arbitration.
eq('parseCount 001F = 31', parseCount('001F'), 31);
eq('formatCount 3 = 0003', formatCount(3), '0003');
eq('formatCount 11 = 000B', formatCount(11), '000B');
eq('readCount of synthetic = 1', readCount(doc0), 1);
eq('activeSlot(1,2) = B', activeSlot(1, 2), 'B');
eq('activeSlot(0x0B,0x0A) = A', activeSlot(0x0b, 0x0a), 'A');
// Hardware case: A=0001,B=0002 -> write A, bump to 0003 (above B).
check('planWrite(1,2) -> write A @ 3', JSON.stringify(planWrite(1, 2)) === JSON.stringify({ writeSlot: 'A', count: 3 }));
check('planWrite(0x0B,0x0A) -> write B @ 12', JSON.stringify(planWrite(0x0b, 0x0a)) === JSON.stringify({ writeSlot: 'B', count: 12 }));
const doc3 = parseRc0(src);
setCount(doc3, 3);
eq('setCount stamps 0003', getLeaf(doc3, 'count'), '0003');
eq('setCount preserves byte-exactness elsewhere', serializeRc0(doc3), src.replace('<count>0001</count>', '<count>0003</count>'));

// 8. Read-path inverse decoders (ordinal -> label).
eq('decodeSource(0) = (none)', decodeSource(0), '(none)');
eq('decodeSource(33) = CTL1', decodeSource(33), 'CTL1');
eq('decodeSource(35) = CTL3', decodeSource(35), 'CTL3');
eq('decodeSource(87) = CC#81', decodeSource(87), 'CC#81');
eq('decodeSource(999) = SOURCE#999 (un-decoded)', decodeSource(999), 'SOURCE#999');
eq('decodeTarget(0) = TRK1 REC/PLY', decodeTarget(0), 'TRK1 REC/PLY');
eq('decodeTarget(12) = TRK2 PLY/STP', decodeTarget(12), 'TRK2 PLY/STP');
eq('decodeTarget(24) = TRK3 STOP', decodeTarget(24), 'TRK3 STOP');
eq('decodeTarget(99) = TARGET#99 (non-per-track, un-decoded)', decodeTarget(99), 'TARGET#99');
eq('decodeTarget(870) = MIDI CC#80 (device-confirmed)', decodeTarget(870), 'MIDI CC#80');
eq('decodeTarget(854) = MIDI CC#64 (range start, real file)', decodeTarget(854), 'MIDI CC#64');
eq('decodeTarget(917) = MIDI CC#127 (range end)', decodeTarget(917), 'MIDI CC#127');
eq('decodeTarget(853) stays raw (CC#01-31 unsampled)', decodeTarget(853), 'TARGET#853');

// 9. Storage layer (A/B <count> memory store) + hybrid descriptor, driven against
//    a synthetic mounted ROLAND/DATA tree in a temp dir (self-contained, no corpus).
await (async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), 'rc505-'));
  mkdirSync(join(root, 'DATA'), { recursive: true });

  // MEMORY001A = base (count 0001); MEMORY001B = base + one enabled assign (count 0002, the live copy).
  const baseA = src; // count 0001 synthetic "Basic"
  const docB = parseRc0(src);
  authorAssign(docB, 0, 1, { sw: true, source: { kind: 'cc', cc: 81 }, target: { track: 2, fn: 'PLY/STP' } });
  setCount(docB, 2);
  const baseB = serializeRc0(docB);
  writeFileSync(join(root, 'DATA', memoryFilename(1, 'A')), baseA, 'latin1');
  writeFileSync(join(root, 'DATA', memoryFilename(1, 'B')), baseB, 'latin1');

  check('isRc505Root recognizes a ROLAND root with DATA/MEMORY*.RC0', isRc505Root(root));
  check('isRc505Root rejects a bare temp dir', !isRc505Root(join(root, 'DATA')));

  // readActiveMemory picks the higher-count slot (B).
  const active = readActiveMemory(root, 1);
  eq('readActiveMemory picks slot B (count 2)', active.slot, 'B');
  eq('active memory id resolves', memoryIdIn(active.doc), '0');
  const assigns = readAllAssigns(active.doc, memoryIdIn(active.doc)!);
  eq('active memory decodes 16 assign slots', assigns.length, 16);
  eq('slot 1 source decodes to CC#81', assigns[0].source, 'CC#81');
  eq('slot 1 target decodes to TRK2 PLY/STP', assigns[0].target, 'TRK2 PLY/STP');
  eq('slot 1 enabled', assigns[0].sw, true);
  eq('slot 2 disabled (blank)', assigns[1].sw, false);

  // Hybrid descriptor: storage reads.
  const storageCtx = { conn: createNullMidiConnection('rc'), storage: { root }, descriptor: RC_505_MK2_DESCRIPTOR } as DispatchCtx;
  const snap = await RC_505_MK2_DESCRIPTOR.reader.getPreset!(storageCtx, { location: 1 });
  eq('descriptor.getPreset name = Basic', snap.name, 'Basic');
  eq('descriptor.getPreset slot 1 is an enabled assign', snap.slots[0].block_type, 'assign');
  eq('descriptor.getPreset slot 1 source param', snap.slots[0].params?.source as string, 'CC#81');
  eq('descriptor.getPreset slot 2 is none (blank)', snap.slots[1].block_type, 'none');

  const scan = await RC_505_MK2_DESCRIPTOR.reader.scanLocations!(storageCtx, 1, 2);
  eq('scan memory 1 name', scan.scanned[0].name, 'Basic');
  eq('scan memory 1 not empty', scan.scanned[0].is_empty, false);
  eq('scan memory 2 (absent) is empty', scan.scanned[1].is_empty, true);
  eq('scan memory 1 carries a loop summary', typeof scan.scanned[0].summary, 'string');

  // Loop summary: values as stored in a real memory (122.0 BPM, track 3 one
  // measure, track 4 two measures), where each length equalled the frame count
  // of the WAV the unit keeps for that track.
  const trk = (n: number, w: number, x: number): string =>
    `<TRACK${n}>\n\t<A>0</A>\n\t<B>0</B>\n\t<C>${n === 4 ? 30 : 50}</C>\n\t<D>100</D>\n\t<L>1</L>\n\t<M>0</M>\n\t<R>${n === 4 ? 2 : 1}</R>\n\t<S>${n === 4 ? 2 : 0}</S>\n\t<V>86751</V>\n\t<W>${w}</W>\n\t<X>${x}</X>\n</TRACK${n}>`;
  const loopDoc = parseRc0(
    ['<?xml version="1.0" encoding="utf-8"?>', '<database name="RC-505MK2" revision="0">', '<mem id="0">',
      trk(1, 0, 0), trk(2, 0, 0), trk(3, 1, 86751), trk(4, 1, 173502), trk(5, 0, 0),
      '<MASTER>\n\t<A>1220</A>\n</MASTER>', '</mem>', '</database>'].join('\n'),
  );
  const loops = readLoopSummary(loopDoc, '0', 5);
  eq('loop summary tempo', loops.tempo_bpm, 122);
  eq('loop summary recorded tracks', loops.recorded_count, 2);
  eq('loop summary track 3 is one measure', loops.tracks[2].measures, 1);
  eq('loop summary track 4 is two measures', loops.tracks[3].measures, 2);
  eq('loop summary track 4 seconds', loops.tracks[3].seconds, 3.93);
  eq('loop summary track 1 is not recorded', loops.tracks[0].recorded, false);
  eq('loop summary line', loopSummaryLine(loops), '2 loops, 122 BPM');
  eq('a recorded track reports its settings', JSON.stringify(loops.tracks[3]), JSON.stringify({
    track: 4, recorded: true, measures: 2, seconds: 3.93, level: 100, pan: 'L20', reverse: false, one_shot: false,
    loop_sync: true, tempo_sync: false, measure: 2,
  }));
  eq('an unrecorded track still reports its settings', JSON.stringify(loops.tracks[0]), JSON.stringify({
    track: 1, recorded: false, level: 100, pan: 'CENTER', reverse: false, one_shot: false, loop_sync: true,
    tempo_sync: false, measure: 'FREE',
  }));

  // RX CTL channel: read off the drive's system file and reported in a storage
  // read; never remembered. Stored 0-indexed (4 = channel 5), as on the real unit.
  const priorCtl = process.env.MCP_RC505_CTL_CHANNEL;
  delete process.env.MCP_RC505_CTL_CHANNEL;
  const ctlCtx = { conn: { ...createNullMidiConnection('rc'), send: (): void => {} }, descriptor: RC_505_MK2_DESCRIPTOR } as DispatchCtx;
  eq('no system file on the drive reads as undefined', readSystemSettings(root), undefined);
  writeFileSync(
    join(root, 'DATA', 'SYSTEM1.RC0'),
    ['<?xml version="1.0" encoding="utf-8"?>', '<database name="RC-505MK2" revision="0">', '<sys>',
      '<MIDI>\n\t<A>4</A>\n\t<C>10</C>\n\t<D>11</D>\n\t<E>16</E>\n\t<F>0</F>\n\t<G>0</G>\n\t<H>2</H>\n\t<I>1</I>\n\t<J>3</J>\n\t<K>0</K>\n</MIDI>', '</sys>', '</database>'].join('\n'),
    'latin1',
  );
  eq('system file RX CTL channel decodes to 5', readSystemSettings(root)?.rx_ctl_channel, 5);
  // The MIDI section exactly as stored on the real unit.
  eq('system MIDI menu decodes as the panel words it', JSON.stringify(readSystemSettings(root)?.midi), JSON.stringify({
    rx_ctl_channel: 5, rx_rhythm_channel: 11, rx_voice_channel: 12, tx_channel: 'RX CTL', sync_clock: 'AUTO',
    clock_out: 'OFF', start_sync: 'RHYTHM', pc_out: 'ON', thru: 'USB & MIDI',
  }));
  const withCh = await RC_505_MK2_DESCRIPTOR.reader.getPreset!(storageCtx, { location: 1 });
  eq('a storage read reports the unit control channel', withCh.looper?.control_channel, 5);
  eq('a drive read teaches the recall nothing: still the default channel', RC_505_MK2_DESCRIPTOR.writer.buildSwitchPreset!(12)[0], 0xc0);
  const recall = await RC_505_MK2_DESCRIPTOR.writer.switchPreset!(ctlCtx, 12);
  check('recall says the channel is the default, not read, and where to read it',
    /ch1 is the factory default/.test(recall.info ?? '') && /looper\.control_channel/.test(recall.info ?? ''));
  process.env.MCP_RC505_CTL_CHANNEL = '9';
  eq('the env override wins', RC_505_MK2_DESCRIPTOR.writer.buildSwitchPreset!(12)[0], 0xc8);
  if (priorCtl === undefined) delete process.env.MCP_RC505_CTL_CHANNEL; else process.env.MCP_RC505_CTL_CHANNEL = priorCtl;
  rmSync(join(root, 'DATA', 'SYSTEM1.RC0'));

  const dump = await RC_505_MK2_DESCRIPTOR.reader.dumpStoredPresetBinary!(1, storageCtx);
  eq('export_preset dumps the live (B) copy', dump.byte_length, Buffer.byteLength(baseB, 'latin1'));
  eq('export_preset format', dump.format, 'boss-rc-memory');

  // Hybrid descriptor: live-MIDI switch_preset (memory M -> PC M-1 on the RX CTL channel).
  eq('buildSwitchPreset(9) = [0xC0, 8] (ch1 default)', JSON.stringify(RC_505_MK2_DESCRIPTOR.writer.buildSwitchPreset!(9)), JSON.stringify([0xc0, 8]));
  const sent: number[][] = [];
  const capConn = { ...createNullMidiConnection('rc'), send: (b: number[]): void => { sent.push(b); } };
  const midiCtx = { conn: capConn, descriptor: RC_505_MK2_DESCRIPTOR } as DispatchCtx;
  const sw = await RC_505_MK2_DESCRIPTOR.writer.switchPreset!(midiCtx, 5);
  check('switch_preset acked + unconfirmed (no readback)', sw.acked === true && sw.unconfirmed === true);
  eq('switch_preset sent PC 4 on ch1', JSON.stringify(sent[0]), JSON.stringify([0xc0, 4]));

  // Surface guards: storage verb on the MIDI surface, and MIDI verb on the storage surface, both refuse.
  await throwsAsync('getPreset refuses on the MIDI surface (no storage)', () => RC_505_MK2_DESCRIPTOR.reader.getPreset!(midiCtx, { location: 1 }));
  await throwsAsync('switchPreset refuses on the storage surface', () => RC_505_MK2_DESCRIPTOR.writer.switchPreset!(storageCtx, 1));

  // Storage write: author a name into the live copy; it lands in the inactive slot with count+1.
  const wr = writeMemory(root, 1, (doc) => authorName(doc, memoryIdIn(doc) ?? 0, 'PINGPONG'));
  eq('writeMemory targets the inactive slot A', wr.writeSlot, 'A');
  eq('writeMemory stamps count 3 (above B=2)', wr.count, 3);
  check('writeMemory backed up the overwritten slot', wr.backedUp !== undefined && existsSync(wr.backedUp));
  const active2 = readActiveMemory(root, 1);
  eq('after write, slot A is now live', active2.slot, 'A');
  eq('after write, name reads back PINGPONG', readName(active2.doc, memoryIdIn(active2.doc)!), 'PINGPONG');
  // The inactive B copy is untouched (still the old assign + name).
  const bStill = parseRc0(readFileSync(join(root, 'DATA', memoryFilename(1, 'B')), 'latin1'));
  eq('sibling B untouched (still Basic)', readName(bStill, 0), 'Basic');

  // 10. FULL apply_preset -> writer.applyPreset chain through the dispatcher
  //     (preflight validation + storage write), driven against a fresh mounted tree.
  const root2 = mkdtempSync(join(tmpdir(), 'rc505i-'));
  mkdirSync(join(root2, 'DATA'), { recursive: true });
  writeFileSync(join(root2, 'DATA', memoryFilename(5, 'A')), src, 'latin1'); // "Basic", count 1, slot A only
  process.env.MCP_RC505_ROOT = root2; // openCtx resolves the hybrid storage surface here
  registerDevice(RC_505_MK2_DESCRIPTOR);

  const pingPongSpec: PresetSpec = {
    name: 'ScenePP',
    slots: [
      { slot: 1, block_type: 'assign', params: { source: 'CC#81', target: 'TRK2 PLY/STP' } },
      { slot: 2, block_type: 'assign', params: { source: 'CC#81', target: 'TRK3 STOP' } },
      { slot: 3, block_type: 'assign', params: { source: 'CC#82', target: 'TRK3 PLY/STP' } },
      { slot: 4, block_type: 'assign', params: { source: 'CC#82', target: 'TRK2 STOP' } },
    ],
  };

  // Preview: save_authorized off -> validates, writes nothing.
  const preview = await executeApplyPreset({ port: 'rc-505mk2', spec: pingPongSpec, target_location: 5, save_authorized: false });
  check('apply_preset preview ok=true', preview.ok === true);
  eq('apply_preset preview saved=false', preview.saved, false);
  check('apply_preset preview wrote nothing (no B slot)', !existsSync(join(root2, 'DATA', memoryFilename(5, 'B'))));

  // Write: save_authorized on -> authors the .RC0 (inactive slot B, count 2).
  const wrote = await executeApplyPreset({ port: 'rc-505mk2', spec: pingPongSpec, target_location: 5, save_authorized: true });
  check('apply_preset write ok=true', wrote.ok === true);
  eq('apply_preset write saved=true', wrote.saved, true);
  check('apply_preset wrote inactive slot B', existsSync(join(root2, 'DATA', memoryFilename(5, 'B'))));

  // Round-trip: the authored memory decodes the 4 assigns + name.
  const authored = readActiveMemory(root2, 5);
  const aId = memoryIdIn(authored.doc)!;
  const enabledAfter = readAllAssigns(authored.doc, aId).filter((a) => a.sw);
  eq('4 assigns authored', enabledAfter.length, 4);
  eq('assign 1 = CC#81 -> TRK2 PLY/STP', `${enabledAfter[0].source} -> ${enabledAfter[0].target}`, 'CC#81 -> TRK2 PLY/STP');
  eq('assign 2 = CC#81 -> TRK3 STOP', `${enabledAfter[1].source} -> ${enabledAfter[1].target}`, 'CC#81 -> TRK3 STOP');
  eq('assign 4 = CC#82 -> TRK2 STOP', `${enabledAfter[3].source} -> ${enabledAfter[3].target}`, 'CC#82 -> TRK2 STOP');
  eq('memory name authored', readName(authored.doc, aId), 'ScenePP');

  // CTL3 round-trip (read -> author): a get_preset of a 3-pedal ASSIGN layout
  // emits source 'CTL3' (ordinal 35, device-confirmed 2026-07-19), and the
  // author path must accept the exact label the read emits, or the documented
  // read-inverts-author contract breaks. Author it, then read it back.
  const ctl3Spec: PresetSpec = {
    name: 'CTL3RT',
    slots: [{ slot: 1, block_type: 'assign', params: { source: 'CTL3', target: 'TRK1 REC/PLY' } }],
  };
  const ctl3Wrote = await executeApplyPreset({ port: 'rc-505mk2', spec: ctl3Spec, target_location: 5, save_authorized: true });
  check('apply_preset accepts CTL3 (author-legal)', ctl3Wrote.ok === true && ctl3Wrote.saved === true);
  const ctl3Mem = readActiveMemory(root2, 5);
  const ctl3Id = memoryIdIn(ctl3Mem.doc)!;
  eq('CTL3 authored leaf C=35 (the device-confirmed ordinal)', getLeaf(ctl3Mem.doc, `database/mem#${ctl3Id}/ASSIGN1/C`), '35');
  const ctl3Assigns = readAllAssigns(ctl3Mem.doc, ctl3Id).filter((a) => a.sw);
  eq('CTL3 reads back as the label that was authored (read-inverts-author)', `${ctl3Assigns[0]?.source} -> ${ctl3Assigns[0]?.target}`, 'CTL3 -> TRK1 REC/PLY');

  // MIDI CC transmit target (device-confirmed 2026-11-04: CC#80 = H 870, CC#82 = H 872,
  // panel-authored). Author CTL3 -> MIDI CC#80 plus a CC relay, read back, and check
  // TARGET MAX defaults to 127 (a CC target sends 0..127, not on/off).
  const ccSpec: PresetSpec = {
    name: 'CCOUT',
    slots: [
      { slot: 1, block_type: 'assign', params: { source: 'CTL3', target: 'MIDI CC#80' } },
      { slot: 2, block_type: 'assign', params: { source: 'CC#81', target: 'MIDI CC#82' } },
    ],
  };
  const ccWrote = await executeApplyPreset({ port: 'rc-505mk2', spec: ccSpec, target_location: 5, save_authorized: true });
  check('apply_preset accepts a MIDI CC target', ccWrote.ok === true && ccWrote.saved === true);
  const ccMem = readActiveMemory(root2, 5);
  const ccId = memoryIdIn(ccMem.doc)!;
  eq('MIDI CC#80 authored leaf H=870 (device-confirmed)', getLeaf(ccMem.doc, `database/mem#${ccId}/ASSIGN1/H`), '870');
  eq('MIDI CC#82 authored leaf H=872 (device-confirmed)', getLeaf(ccMem.doc, `database/mem#${ccId}/ASSIGN2/H`), '872');
  eq('MIDI CC target TARGET MAX defaults to 127', getLeaf(ccMem.doc, `database/mem#${ccId}/ASSIGN1/J`), '127');
  const ccAssigns = readAllAssigns(ccMem.doc, ccId).filter((a) => a.sw);
  eq('CC relay reads back (read-inverts-author)', `${ccAssigns[1]?.source} -> ${ccAssigns[1]?.target}`, 'CC#81 -> MIDI CC#82');
  const cc20Refused = await executeApplyPreset({
    port: 'rc-505mk2', target_location: 5, save_authorized: true,
    spec: { slots: [{ slot: 1, block_type: 'assign', params: { source: 'CTL3', target: 'MIDI CC#20' } }] },
  });
  check('apply_preset refuses the unsampled MIDI CC#01-31 target range', cc20Refused.ok === false);

  // The sources placed by counting go through the file and read back by name.
  const countedSources = ['CTL4', 'EXP1', 'EXP2', 'CC#1', 'CC#31'];
  const counted = await executeApplyPreset({
    port: 'rc-505mk2', target_location: 5, save_authorized: true,
    spec: { slots: countedSources.map((source, i) => ({ slot: i + 1, block_type: 'assign', params: { source, target: 'TRK1 REC/PLY' } })) },
  });
  check('apply_preset accepts CTL4, EXP1-2 and CC#1-31 sources', counted.ok === true && counted.saved === true);
  const countedMem = readActiveMemory(root2, 5);
  eq('those sources read back by name',
    readAllAssigns(countedMem.doc, memoryIdIn(countedMem.doc)!).filter((a) => a.sw).map((a) => a.source).join(','), countedSources.join(','));

  // Preflight rejects an author-illegal source (the unit has no CC#40 source), so no write fires.
  const badSrc = await executeApplyPreset({
    port: 'rc-505mk2', target_location: 5, save_authorized: true,
    spec: { slots: [{ slot: 1, block_type: 'assign', params: { source: 'CC#40', target: 'TRK2 PLY/STP' } }] },
  });
  check('apply_preset rejects illegal source CC#40 (ok=false, validation_errors)', badSrc.ok === false && (badSrc.validation_errors?.length ?? 0) > 0);

  // validatePreset rejects a missing target_location (authoring needs a memory).
  const noTarget = await executeApplyPreset({
    port: 'rc-505mk2', save_authorized: true,
    spec: { slots: [{ slot: 1, block_type: 'assign', params: { source: 'CC#81', target: 'TRK2 PLY/STP' } }] },
  });
  check('apply_preset without target_location rejected', noTarget.ok === false);

  // Duplicate assign slot in one spec is rejected (last-write-wins would be silent otherwise).
  const dupSlot = await executeApplyPreset({
    port: 'rc-505mk2', target_location: 5, save_authorized: true,
    spec: { slots: [
      { slot: 3, block_type: 'assign', params: { source: 'CC#81', target: 'TRK2 PLY/STP' } },
      { slot: 3, block_type: 'assign', params: { source: 'CC#82', target: 'TRK3 STOP' } },
    ] },
  });
  check('apply_preset rejects a duplicate assign slot', dupSlot.ok === false && (dupSlot.validation_errors?.length ?? 0) > 0);

  clearRegistry();
  delete process.env.MCP_RC505_ROOT;
})();

// ─────────────────────────────────────────────────────────────────────────────
// RC-600 config (added 2026-07-09). Structure (envelope, NAME, ASSIGN slot
// count/shape) is byte-confirmed against the real paulelong/RCEditor corpus
// (see codec/rc600.ts's module docstring); source/target ordinals are NOT
// decoded, so the read path must report raw tokens and the write path must
// refuse a populated assign slot. These goldens lock both halves of that
// contract, plus the live PC-recall surface and the per-device CTL-channel
// env separation from the mk2.
// ─────────────────────────────────────────────────────────────────────────────

console.log('');
console.log('Boss RC-600 config (added 2026-07-09):');

/**
 * Build a synthetic RC-600-shaped .RC0: one memory, NAME "BasicA" (the EXACT
 * byte values of the real paulelong/RCEditor corpus file `MEMORY001A.RC0`:
 * 66,97,115,105,99,65 then six space(32) pads) + ASSIGN1..16 at the real
 * files' confirmed blank-default pattern, trailing `<count>`. No final
 * newline (matches the real files' form).
 */
function syntheticRc600Memory(): string {
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="utf-8"?>');
  lines.push('<database name="RC-600" revision="0">');
  lines.push('<mem id="0">');
  lines.push('\t<NAME>');
  const nameCodes = encodeName('BasicA');
  ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'].forEach((L, i) =>
    lines.push(`\t\t<${L}>${nameCodes[i]}</${L}>`),
  );
  lines.push('\t</NAME>');
  for (let n = 1; n <= 16; n++) {
    lines.push(`\t<ASSIGN${n}>`);
    const defaults: Record<string, number> = { A: 0, B: 0, C: 0, D: 0, E: 0, F: 127, G: 0, H: 0, I: 0, J: 1 };
    for (const [L, v] of Object.entries(defaults)) lines.push(`\t\t<${L}>${v}</${L}>`);
    lines.push(`\t</ASSIGN${n}>`);
  }
  lines.push('</mem>');
  lines.push('</database>');
  lines.push('<count>0001</count>');
  return lines.join('\n');
}

// 11. Envelope + NAME byte-match the real corpus file; track-count constant.
const rc600Src = syntheticRc600Memory();
const rc600Doc0 = parseRc0(rc600Src);
eq('RC-600 round-trip byte-exact (unedited)', serializeRc0(rc600Doc0), rc600Src);
eq('RC-600 NAME decodes to "BasicA" (matches the real MEMORY001A.RC0 corpus file)', decodeCharCodes(rc600Doc0, 'database/mem#0/NAME'), 'BasicA');
eq('RC-600 track count constant', RC600_TRACK_COUNT, 6);

// 12. Blank ASSIGN read path: all 16 slots disabled, raw '(none)' tokens.
const rc600Assigns0 = rc600ReadAllAssigns(rc600Doc0, 0);
eq('RC-600 decodes 16 assign slots', rc600Assigns0.length, 16);
check('RC-600 all 16 blank slots disabled', rc600Assigns0.every((a) => a.sw === false));
check('RC-600 all 16 blank slots source=(none)', rc600Assigns0.every((a) => a.source === '(none)'));
check('RC-600 all 16 blank slots target=(none)', rc600Assigns0.every((a) => a.target === '(none)'));

// 13. Populate one slot's raw bytes directly (neither real corpus file has a
//     populated assign) and confirm the read path reports a RAW ordinal
//     token, never a guessed label: the exact evidence-bar behavior
//     codec/rc600.ts exists to enforce. The SAME raw values (87, 12) would
//     decode as "CC#81" / "TRK2 PLY/STP" under the mk2's dictionary; the
//     RC-600 binding must NOT reuse that mapping.
const rc600Doc1 = parseRc0(rc600Src);
setLeaf(rc600Doc1, 'database/mem#0/ASSIGN1/A', 1);
setLeaf(rc600Doc1, 'database/mem#0/ASSIGN1/B', 87);
setLeaf(rc600Doc1, 'database/mem#0/ASSIGN1/G', 12);
const rc600Assigns1 = rc600ReadAllAssigns(rc600Doc1, 0);
eq('RC-600 populated slot 1 SW=true', rc600Assigns1[0].sw, true);
eq('RC-600 populated slot reports RAW source token (no label guess)', rc600Assigns1[0].source, 'SOURCE#87');
eq('RC-600 populated slot reports RAW target token (no label guess)', rc600Assigns1[0].target, 'TARGET#12');

// 14. clearAssign restores the real-file-confirmed blank pattern.
// The leaf values of two enabled slots in a populated RC-600 memory file: the
// source sits in B and the target in G, not in the mk2's C and H.
for (const [leaves, want] of [
  [{ A: 1, B: 50, C: 0, D: 0, E: 0, F: 127, G: 771, H: 0, I: 2, J: 2 }, 'SOURCE#50 TARGET#771 act 0..127 value 2..2'],
  [{ A: 1, B: 26, C: 0, D: 0, E: 1, F: 2, G: 86, H: 0, I: 0, J: 1 }, 'SOURCE#26 TARGET#86 act 1..2 value 0..1'],
] as const) {
  const doc = parseRc0(rc600Src);
  for (const [leaf, v] of Object.entries(leaves)) setLeaf(doc, `database/mem#0/ASSIGN2/${leaf}`, v);
  const a = rc600ReadAllAssigns(doc, 0)[1];
  eq(`RC-600 populated file slot reads as ${want}`, `${a.source} ${a.target} act ${a.actLo}..${a.actHi} value ${a.targetMin}..${a.targetMax}`, want);
}
rc600ClearAssign(rc600Doc1, 0, 1);
eq('RC-600 clearAssign restores blank SW', getLeaf(rc600Doc1, 'database/mem#0/ASSIGN1/A'), '0');
eq('RC-600 clearAssign restores blank SOURCE', getLeaf(rc600Doc1, 'database/mem#0/ASSIGN1/B'), '0');
eq('RC-600 clearAssign restores blank TARGET', getLeaf(rc600Doc1, 'database/mem#0/ASSIGN1/G'), '0');
eq('RC-600 clearAssign restores blank ACT.HI default', getLeaf(rc600Doc1, 'database/mem#0/ASSIGN1/F'), '127');

// 15. Live surface: switch_preset (memory M -> PC M-1), and its OWN CTL-channel
//     env var (does not collide with the mk2's MCP_RC505_CTL_CHANNEL).
eq('RC-600 ctl_channel_env is its own variable', RC600_CONFIG.ctl_channel_env, 'MCP_RC600_CTL_CHANNEL');
eq('RC-600 buildSwitchPreset(9) = [0xC0, 8] (ch1 default)', JSON.stringify(RC_600_DESCRIPTOR.writer.buildSwitchPreset!(9)), JSON.stringify([0xc0, 8]));
process.env.MCP_RC600_CTL_CHANNEL = '5';
eq('RC-600 buildSwitchPreset honors MCP_RC600_CTL_CHANNEL override (ch5)', JSON.stringify(RC_600_DESCRIPTOR.writer.buildSwitchPreset!(1)), JSON.stringify([0xc4, 0]));
eq('RC-505mk2 buildSwitchPreset unaffected by MCP_RC600_CTL_CHANNEL (still ch1 default)', JSON.stringify(RC_505_MK2_DESCRIPTOR.writer.buildSwitchPreset!(1)), JSON.stringify([0xc0, 0]));
delete process.env.MCP_RC600_CTL_CHANNEL;
const rc600Sent: number[][] = [];
const rc600CapConn = { ...createNullMidiConnection('rc600'), send: (b: number[]): void => { rc600Sent.push(b); } };
const rc600MidiCtx = { conn: rc600CapConn, descriptor: RC_600_DESCRIPTOR } as DispatchCtx;
const rc600Sw = await RC_600_DESCRIPTOR.writer.switchPreset!(rc600MidiCtx, 5);
check('RC-600 switch_preset acked + unconfirmed (no readback)', rc600Sw.acked === true && rc600Sw.unconfirmed === true);
eq('RC-600 switch_preset sent PC 4 on ch1', JSON.stringify(rc600Sent[0]), JSON.stringify([0xc0, 4]));

// 16. Storage reads + the apply_preset rename/refuse contract, driven against a
//     synthetic mounted tree (RC-600 shares the mk2's generic MEMORY###A/B.RC0
//     + MCP_RC505_ROOT discovery; both are dialect-agnostic; see descriptor.ts).
await (async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), 'rc600-'));
  mkdirSync(join(root, 'DATA'), { recursive: true });
  writeFileSync(join(root, 'DATA', memoryFilename(1, 'A')), rc600Src, 'latin1');

  const storageCtx = { conn: createNullMidiConnection('rc600'), storage: { root }, descriptor: RC_600_DESCRIPTOR } as DispatchCtx;
  const snap = await RC_600_DESCRIPTOR.reader.getPreset!(storageCtx, { location: 1 });
  eq('RC-600 descriptor.getPreset name = BasicA', snap.name, 'BasicA');
  check('RC-600 descriptor.getPreset all 16 slots blank (none)', snap.slots.every((s) => s.block_type === 'none'));

  const scan = await RC_600_DESCRIPTOR.reader.scanLocations!(storageCtx, 1, 2);
  eq('RC-600 scan memory 1 name', scan.scanned[0].name, 'BasicA');
  eq('RC-600 scan memory 2 (absent) is empty', scan.scanned[1].is_empty, true);

  process.env.MCP_RC505_ROOT = root; // openCtx resolves the hybrid storage surface here
  registerDevice(RC_600_DESCRIPTOR);

  // 17. apply_preset RENAME-ONLY works (spec.name, empty slots blanks the
  //     whole table via the confirmed-safe blank pattern; no ordinal risk).
  const renameSpec: PresetSpec = { name: 'MyLoop', slots: [] };
  const renamed = await executeApplyPreset({ port: 'rc-600', spec: renameSpec, target_location: 1, save_authorized: true });
  check('RC-600 apply_preset rename-only ok=true', renamed.ok === true);
  eq('RC-600 apply_preset rename-only saved=true', renamed.saved, true);
  const afterRename = readActiveMemory(root, 1);
  eq('RC-600 memory renamed to MyLoop', readName(afterRename.doc, memoryIdIn(afterRename.doc)!), 'MyLoop');

  // 18. apply_preset REFUSES to author a populated assign slot: the block
  //     schema's source/target `encode` always throws, so the generic BK-059
  //     preflight rejects it with validation_errors BEFORE any file write;
  //     this is the load-bearing "never ship a guessed ordinal" gate.
  const populatedSpec: PresetSpec = {
    slots: [{ slot: 1, block_type: 'assign', params: { source: 'CC#81', target: 'TRK2 PLY/STP' } }],
  };
  const refused = await executeApplyPreset({ port: 'rc-600', spec: populatedSpec, target_location: 1, save_authorized: true });
  check('RC-600 apply_preset refuses a populated assign slot (ok=false, validation_errors)', refused.ok === false && (refused.validation_errors?.length ?? 0) > 0);

  clearRegistry();
  delete process.env.MCP_RC505_ROOT;
})();

console.log('');
if (failures > 0) {
  console.log(`verify-bossrc: ${failures} check(s) FAILED`);
  process.exit(1);
}
console.log('verify-bossrc: all checks passed (codec byte-exact + RC-505mk2 + RC-600 dictionaries + storage/descriptor)');
