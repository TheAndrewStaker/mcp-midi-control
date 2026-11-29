// Golden + invariant checks for the Akai MPC descriptor.
//
// The Program Change numbering golden is the bench-proven fact (PC N-1 selects
// sequence N on a One G2, MPC OS 3.9), not something this encoder invented.
//
// Run: npx tsx scripts/verify-akai-mpc.ts

import { MPC_ONE_G2_DESCRIPTOR, resolveChannel } from '@mcp-midi-control/akai-mpc/descriptor.js';
import { MPC_ONE_G2 } from '@mcp-midi-control/akai-mpc/devices/mpcOneG2.js';
import type { DispatchCtx } from '@mcp-midi-control/core/protocol-generic/types.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { projectUnitsIn } from '@mcp-midi-control/akai-mpc/storage/projectTrees.js';
import { envKnob, envSeconds, keygroupTrack, keygroupTrackFile, velocityBands, type Keygroup, type KeygroupLayer, type KeygroupProgram } from '@mcp-midi-control/akai-mpc/codec/keygroupTrack.js';
import { keygroupsFromSamples, parseSampleName, type KeygroupMode, type SampleFile } from '@mcp-midi-control/akai-mpc/codec/keygroupLayout.js';
import { parseTrackFile, serializeTrackFile, trackFileText } from '@mcp-midi-control/akai-mpc/codec/trackFile.js';
import { DRUM_TRACK_TEMPLATE_3101 } from '@mcp-midi-control/akai-mpc/codec/data/drumTrackTemplate3101.js';
import { drumTrack, drumTrackFile } from '@mcp-midi-control/akai-mpc/codec/drumTrack.js';
import { KEYGROUP_TRACK_TEMPLATE_3101 } from '@mcp-midi-control/akai-mpc/codec/data/keygroupTrackTemplate3101.js';
import { dumpsPyJson, nodeAt, parsePyJson, PyFloat, type PyJson, type PyObject } from '@mcp-midi-control/akai-mpc/codec/pyJson.js';
import { PyRandom } from '@mcp-midi-control/akai-mpc/codec/pyRandom.js';
import { formatTreeManifest, parseTreeManifest } from '@mcp-midi-control/core/storage/treeBackup.js';
import { executeBackupDevice, executeListBackups } from '@mcp-midi-control/core/protocol-generic/dispatcher/backupSweep.js';
import { registerDevice } from '@mcp-midi-control/core/protocol-generic/registry.js';
import { executeAuthorKit } from '@mcp-midi-control/core/protocol-generic/dispatcher/uploads.js';
import { safeReplaceFile } from '@mcp-midi-control/core/storage/safeReplace.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findCardProject, isMpcCardRoot, listCardProjects, listMpcProjects, readCardProject, MPC_CARD_ROOT_ENV, resolveMpcCardRoot } from '@mcp-midi-control/akai-mpc/storage/card.js';
import { createLazyMidiConnection } from '@mcp-midi-control/core/midi/transport.js';
import {
  drumProgram,
  dbToXpmVolume,
  xpmPadNotes,
  xpmVolumeToDb,
  XPM_UNITY_VOLUME,
  type XpmPad,
} from '@mcp-midi-control/akai-mpc/codec/drumProgram.js';
import { PAD_COLOUR, padColour, programPads, programPadsElement, type PadRole } from '@mcp-midi-control/akai-mpc/codec/padColour.js';
import { expansionXml, formatSha256Sums, parseSha256Sums } from '@mcp-midi-control/akai-mpc/codec/expansion.js';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describeTracks, parseXpj, programVolumeDb, programVolumeFromDb, sequenceTitle, summarizeXpj } from '@mcp-midi-control/akai-mpc/codec/project.js';

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (!ok) {
    failures++;
    console.log(`FAIL: ${label}${detail ? `\n  ${detail}` : ''}`);
  }
}
const eq = (a: readonly number[], b: readonly number[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const d = MPC_ONE_G2_DESCRIPTOR;
const matches = (name: string): boolean => d.port_match.some((m) =>
  typeof m.pattern === 'string' ? name.toLowerCase().includes(m.pattern.toLowerCase()) : m.pattern.test(name));

// Port match: only the engine port, never the forwarded DIN jacks.
// Names as enumerated on a One G2: standalone, then Controller Mode.
check('matches the standalone sequencer output', matches('MPC One USB-C Out 1'));
check('matches the standalone sequencer input', matches('MPC One USB-C In 1'));
check('does not match the second USB pair', !matches('MPC One USB-C Out 2') && !matches('MPC One USB-C In 2'));
check('does not match the DAW port', !matches('MPC One USB-C DAW'));
check('matches the Public port', matches('MPC One Public'));
check('matches a numbered Public port', matches('MPC One G2 Public 1'));
check('the Public port marks Controller Mode, and is not the sequencer',
  MPC_ONE_G2.controller_mode_port.test('MPC One Public') && !MPC_ONE_G2.engine_ports.output.test('MPC One Public'));
check('does not match the forwarded DIN in', !matches('MPC One MIDI In 1'));
check('does not match the forwarded DIN out', !matches('MPC One MIDI Out A'));

// Program Change numbering: sequence N -> PC N-1, channel 1 by default.
delete process.env.MCP_MPC_CHANNEL;
check('sequence 1 -> C0 00', eq(d.writer.buildSwitchPreset!(1), [0xc0, 0x00]));
check('sequence 128 -> C0 7F', eq(d.writer.buildSwitchPreset!('128'), [0xc0, 0x7f]));
process.env.MCP_MPC_CHANNEL = '15';
check('channel env is honoured', eq(d.writer.buildSwitchPreset!(4), [0xce, 0x03]));
process.env.MCP_MPC_CHANNEL = '17';
check('out-of-range channel falls back', resolveChannel('MCP_MPC_CHANNEL', 1) === 1);
delete process.env.MCP_MPC_CHANNEL;

for (const bad of [0, 129, 'A01', 1.5]) {
  let threw = false;
  try {
    d.writer.buildSwitchPreset!(bad as number);
  } catch {
    threw = true;
  }
  check(`sequence ${String(bad)} refuses`, threw);
}

// switchPreset sends exactly the built frame and claims no readback.
const sent: number[][] = [];
const ctx = { conn: { send: (b: number[]) => sent.push([...b]) } } as unknown as DispatchCtx;
const res = await d.writer.switchPreset!(ctx, 3);
check('switchPreset sends one PC frame', sent.length === 1 && eq(sent[0], [0xc0, 0x02]));
check('receipt names the sequence', res.target === 'sequence 3');
check('receipt says there is no readback', /No readback/.test(res.info ?? ''));
check('receipt explains queued-while-playing', /queued/.test(res.info ?? ''));

// No parameter surface: reads and param writes refuse instead of guessing.
let refused = false;
try {
  await d.reader.getParam(ctx, 'amp', 'gain');
} catch (e) {
  refused = /no parameters over MIDI/.test((e as Error).message);
}
check('getParam refuses with the reason', refused);
refused = false;
try {
  d.writer.buildSetParam('amp', 'gain', 1);
} catch {
  refused = true;
}
check('buildSetParam refuses', refused);

// Capabilities stay honest.
const caps = d.capabilities;
check('tier is generic-only', caps.support_tier === 'generic-only');
check('no save over MIDI', caps.supports_save === false);
check('live_stream is the only realizer', eq(
  (caps.pattern_realizers ?? []).map((r) => r.length),
  ['live_stream'.length],
) && caps.pattern_realizers?.[0] === 'live_stream');
const vm = caps.voice_map as Record<string, { channel: number; note: number }>;
check('GM kick / snare / hat notes', vm.kick.note === 36 && vm.snare.note === 38 && vm.hat.note === 42);
check('drums default to channel 10', vm.kick.channel === 10);
check('preset is called a sequence', d.canonical_terms.preset === 'sequence');

// ── codec: the drum .xpm writer, byte-identical to the reference writer ──
//
// Each golden is the sha256 + length of the program the reference Python
// writer produced from the same spec (scripts/fixtures/akai-mpc). A drum
// program is 2.2 MB of XML, so the hash is committed, not the file.
const GOLDEN: Record<string, { sha256: string; bytes: number }> = {
  'velocity-basic': { sha256: '7ef655a8c1c7d8970c58414763a04378490664998db25ce6eb4646d6c1aea988', bytes: 2204991 },
  'cycle-notes-colours': { sha256: 'fc15765eef73c2ecf6ed123509d5bcb4153dd3708a9f063d28d3d6b3bf60d059', bytes: 2204959 },
  articulation: { sha256: 'a395b4c5a7b6430d9750b564cb565cb2cbb6252baa74100a1c8c994058f1c7f2', bytes: 2207628 },
};
interface SpecPad {
  layers?: Array<[string, number, [number, number], number?]>;
  note?: number; zone_play?: number; mute_group?: number; mono?: boolean; polyphony?: number;
  volume?: number; pan?: number; velocity_sensitivity?: number;
  articulation?: { type: number; speed?: number; dynamics?: number; stereo?: number; scaling?: number };
  role?: PadRole; colour?: number;
}
const specs = JSON.parse(readFileSync('scripts/fixtures/akai-mpc/drum-program-specs.json', 'utf8')) as {
  programs: Array<{ id: string; name: string; platform?: string; pads: Record<string, SpecPad> }>;
};
const sha = (text: string): { sha256: string; bytes: number } => {
  const buf = Buffer.from(text, 'utf8');
  return { sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length };
};
const toPads = (pads: Record<string, SpecPad>): Map<number, XpmPad> => new Map(
  Object.entries(pads).map(([num, sp]) => [Number(num), {
    ...(sp.layers !== undefined
      ? { layers: sp.layers.map(([sample, frames, velocity, volume]) => ({ sample, frames, velocity, ...(volume !== undefined ? { volume } : {}) })) }
      : {}),
    ...(sp.note !== undefined ? { note: sp.note } : {}),
    ...(sp.zone_play !== undefined ? { zonePlay: sp.zone_play } : {}),
    ...(sp.mute_group !== undefined ? { muteGroup: sp.mute_group } : {}),
    ...(sp.mono !== undefined ? { mono: sp.mono } : {}),
    ...(sp.polyphony !== undefined ? { polyphony: sp.polyphony } : {}),
    ...(sp.volume !== undefined ? { volume: sp.volume } : {}),
    ...(sp.pan !== undefined ? { pan: sp.pan } : {}),
    ...(sp.velocity_sensitivity !== undefined ? { velocitySensitivity: sp.velocity_sensitivity } : {}),
    ...(sp.articulation !== undefined ? { articulation: sp.articulation } : {}),
    ...(sp.role !== undefined ? { role: sp.role } : {}),
    ...(sp.colour !== undefined ? { colour: sp.colour } : {}),
  } satisfies XpmPad]),
);
for (const prog of specs.programs) {
  const text = drumProgram(prog.name, toPads(prog.pads), prog.platform !== undefined ? { platform: prog.platform } : {});
  const got = sha(text);
  const want = GOLDEN[prog.id];
  check(`xpm "${prog.id}" is byte-identical to the reference writer`,
    want !== undefined && got.sha256 === want.sha256 && got.bytes === want.bytes,
    `got ${got.bytes} bytes ${got.sha256.slice(0, 12)}, want ${want?.bytes} ${want?.sha256.slice(0, 12)}`);
}
{
  const basic = specs.programs[0];
  const text = drumProgram(basic.name, toPads(basic.pads));
  check('xpm: all 128 instruments are written', (text.match(/<Instrument number="/g) ?? []).length === 128);
  check('xpm: 8 layers per instrument', (text.match(/<Layer number="/g) ?? []).length === 128 * 8);
  check('xpm: a sample name is XML-escaped', text.includes('<SampleName>TK_Tom &amp; Rim &lt;A&gt;</SampleName>'));
  check('xpm: SliceEnd is frames - 1', text.includes('<SliceEnd>22049</SliceEnd>'));
  check('xpm: pad 1 answers note 36 by default', /<PadNote number="1">\s*<Note>36<\/Note>/.test(text));
  check('xpm: a plain program carries the plain header', text.includes('<Application_Version>3.5.0.54</Application_Version>'));
  const art = specs.programs[2];
  check('xpm: an articulation switches to the 3.7 header',
    drumProgram(art.name, toPads(art.pads)).includes('<Application_Version>3.7.1.34</Application_Version>'));
}
{
  const threw = (fn: () => unknown, re: RegExp): boolean => {
    try { fn(); return false; } catch (e) { return re.test((e as Error).message); }
  };
  check('xpm: two pads on one note refuse',
    threw(() => drumProgram('x', new Map([[1, { note: 40 }], [2, { note: 40 }]])), /same MIDI note/));
  check('xpm: pad 129 refuses', threw(() => drumProgram('x', new Map([[129, {}]])), /out of range/));
  check('xpm: nine layers refuse',
    threw(() => drumProgram('x', new Map([[1, { layers: Array.from({ length: 9 }, () => ({ sample: 's', frames: 1 })) }]])), /9 layers/));
  const notes = xpmPadNotes(new Map([[1, { note: 37 }]]));
  check('notes: an unlisted pad whose default is taken moves to a free note', notes.get(1) === 37 && notes.get(2) === 0);
  check('notes: a pad whose default is free keeps it', notes.get(3) === 38 && notes.get(92) === 127);
  check('notes: all 128 pads end on distinct notes', new Set(notes.values()).size === 128);
}
check('colour: role table matches the factory scheme',
  padColour('kick') === 0xff0000 && padColour('clap') === 0xffff00 && padColour('808') === 0x00ff00 && padColour('hat_open') === 0x5f3300);
check('colour: an explicit colour wins over the role', padColour('kick', 0x123456) === 0x123456);
check('colour: no role is the unknown teal', padColour() === PAD_COLOUR.perc);
{
  const el = programPadsElement(programPads(new Map([[1, 0xff0000]])));
  check('colour: the element is escaped JSON with quotes as entities',
    el.startsWith('<ProgramPads-v2.10>{\n    &quot;ProgramPads-v2.10&quot;: {') && el.includes('&quot;value0&quot;: 16711680'));
}
check('fader: unity is 0 dB', Math.abs(xpmVolumeToDb(XPM_UNITY_VOLUME)) < 1e-9);
check('fader: +6 dB round-trips', Math.abs(xpmVolumeToDb(dbToXpmVolume(6)) - 6) < 1e-9);
check('fader: 1.0 is +6 dB (the 40 log10 law)', Math.abs(xpmVolumeToDb(1.0) - 6.0) < 0.01, String(xpmVolumeToDb(1.0)));
{
  const exp = sha(expansionXml({ identifier: 'com.example.test & co', title: 'Test <Kit>', manufacturer: 'Maker', description: 'A & B', img: 'cover.jpg' }));
  check('expansion: Expansion.xml is byte-identical to the reference writer',
    exp.sha256 === '352cd955a6596db7772bab418c73615adda365f76ae1924b75bc84c33c4dcb5a' && exp.bytes === 407, `${exp.bytes} ${exp.sha256.slice(0, 12)}`);
  const h = 'A'.repeat(64);
  const sums = parseSha256Sums(`${h}  Kit/One.xpm\r\n\n${h} *Kit/Two.wav\n`);
  check('sums: both sha256sum layouts parse, hashes lowercased',
    sums.get('Kit/One.xpm') === h.toLowerCase() && sums.get('Kit/Two.wav') === h.toLowerCase() && sums.size === 2);
  check('sums: format round-trips', parseSha256Sums(formatSha256Sums(sums)).get('Kit/Two.wav') === h.toLowerCase());
  let bad = false;
  try { parseSha256Sums('nope'); } catch (e) { bad = /line 1/.test((e as Error).message); }
  check('sums: a malformed line throws, naming it', bad);
}

// ── codec: the .xpj project reader ──
//
// The container is built here in the shape read off real projects (5-line
// header, then JSON; sequences as { key, value }, playlist items keyed
// "item.sequenceIndex" / "item.repeats"), with fills interleaved the way a
// real song project has them.
{
  const body = {
    data: {
      masterTempo: 108,
      currentSequence: 0,
      sequences: [
        { key: 2, value: { name: '02b Verse 1 Fill', bpm: 108, lengthBars: 1 } },
        { key: 0, value: { name: '01 Intro', bpm: 108, lengthBars: 8 } },
        { key: 1, value: { name: '02 Verse 1', bpm: 108, lengthBars: 16 } },
        { key: 3, value: { name: '03 Heavy Part', bpm: 108, lengthBars: 4 } },
        { key: 4, value: { name: 'c01 Intro', bpm: 108 } },
      ],
      songs: [
        { name: 'Test', items: [{ 'item.sequenceIndex': 0, 'item.repeats': 1 }, { 'item.sequenceIndex': 1, 'item.repeats': 2 }, { 'item.sequenceIndex': 3, 'item.repeats': 1 }] },
        { name: '', items: [] },
      ],
      tracks: [{ name: 'Drums' }, { name: '' }, { name: 'Bass' }],
    },
  };
  const pack = (header: string[], json: string, eol = '\n'): Buffer => gzipSync(Buffer.from(`${header.join(eol)}${eol}${json}`, 'utf8'));
  const header = ['ACVS', '3.7.0.56', 'SerialisableProjectData', 'json', 'Linux'];
  const sum = summarizeXpj(parseXpj(pack(header, JSON.stringify(body))));
  check('xpj: header version and platform are read', sum.appVersion === '3.7.0.56' && sum.platform === 'Linux');
  check('xpj: sequences come back in index order', sum.sequences.map((q) => q.index).join() === '0,1,2,3,4');
  check('xpj: sequence number is index + 1 (Heavy Part is 4, not 3)',
    sum.sequences.find((q) => q.name === '03 Heavy Part')?.number === 4);
  check('xpj: bpm and length are carried, and left out when absent',
    sum.sequences[1].bpm === 108 && sum.sequences[1].lengthBars === 16 && sum.sequences[4].lengthBars === undefined);
  check('xpj: the playlist keeps order and repeats',
    sum.songs[0].items.map((i) => `${i.sequenceIndex}x${i.repeats}`).join(' ') === '0x1 1x2 3x1' && sum.songs[1].items.length === 0);
  check('xpj: unnamed tracks are dropped', sum.tracks.join() === 'Drums,Bass');
  check('xpj: master tempo and opening sequence are read', sum.masterTempo === 108 && sum.currentSequence === 0);
  check('xpj: CRLF header lines parse the same',
    summarizeXpj(parseXpj(pack(header, JSON.stringify(body), '\r\n'))).sequences.length === 5);
  check('title: an ordering prefix is stripped',
    sequenceTitle('06 Heavy Part') === 'Heavy Part' && sequenceTitle('02b Verse 1 Fill') === 'Verse 1 Fill' && sequenceTitle('c01 Intro') === 'Intro');
  check('title: a name with no prefix is unchanged', sequenceTitle('Verse 2') === 'Verse 2' && sequenceTitle('808 Break') === 'Break');
  const refuses = (bytes: Uint8Array, re: RegExp): boolean => {
    try { parseXpj(bytes); return false; } catch (e) { return re.test((e as Error).message); }
  };
  check('xpj: a file that is not gzip refuses', refuses(Buffer.from('plain text'), /not gzip/));
  check('xpj: a wrong header refuses, quoting it', refuses(pack(['RIFF', '1', 'x', 'json', 'Linux'], '{}'), /header is/));
  check('xpj: a body that is not JSON refuses', refuses(pack(header, 'nope'), /not JSON/));
  check('xpj: a document with no data refuses', refuses(pack(header, '{"other":1}'), /no "data"/));

  // Per-track mix state. Field paths and type codes are the ones read from
  // the 87 projects on a One G2 card (2026-11-15).
  const insert = (index: number, name: string) => ({ index, plugin: { description: { name } } });
  const strip = (name: string, type: number, mixable: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    name, volume: 1, program: { name, type, mixable: { volume: 0.707946, pan: 0.5, mute: false, sends: [0, 0, 0, 0], inserts: { insertsEnabled: true, effects: [] }, ...mixable }, ...extra },
  });
  const mixDoc = {
    data: {
      mixer: { outputs: [strip('Outputs 1/2', 9, { inserts: { insertsEnabled: true, effects: [insert(0, 'AIR Kill EQ')] } }).program, strip('Outputs 3/4', 9, {}).program] },
      tracks: [
        strip('Kit', 0, { volume: 0.5, pan: 0.25, sends: [0.4, 0, 0, 0], inserts: { insertsEnabled: true, effects: [insert(1, 'Compressor'), insert(0, 'EQ')] } }),
        strip('Lead', 3, { mute: true }, { plugin: { plugin: { description: { name: 'Jura' }, presetName: 'Shimmer' } } }),
        { ...strip('Ext', 4, { volume: 0 }), midiOutputRoute: { outputPort: { deviceName: 'Hydrasynth' }, outputChannel: 2 } },
        strip('Return 1', 7, {}),
        strip('Submix 1', 8, {}),
        strip('Outputs 1/2', 9, {}),
        strip('Outputs 3/4', 9, {}),
      ],
    },
  };
  const mix = describeTracks({ header, doc: mixDoc as never });
  const byName = (n: string) => mix.tracks.find((t) => t.name === n);
  check('xpj mix: program volume reads as mixer dB (0.5 -> -6 dB, unity -> 0)',
    programVolumeDb(0.707946) === 0 && byName('Kit')?.level_db === -6 && programVolumeDb(0) === '-inf', JSON.stringify(byName('Kit')));
  check('xpj mix: kind from the type code, pan on the panel scale -50..50, inserts in slot order, sends name the return',
    byName('Kit')?.kind === 'drum' && byName('Kit')?.pan === -25 &&byName('Kit')?.inserts?.join() === 'EQ,Compressor'
      && byName('Kit')?.sends_to?.join() === 'Return 1');
  check('xpj mix: plugin instrument and preset, mute',
    byName('Lead')?.kind === 'plugin' && byName('Lead')?.instrument === 'Jura' && byName('Lead')?.preset === 'Shimmer' && byName('Lead')?.muted === true);
  check('xpj mix: MIDI track reports its out device and 1-based channel, a closed fader reads -inf',
    byName('Ext')?.kind === 'midi' && byName('Ext')?.midi_out?.device === 'Hydrasynth' && byName('Ext')?.midi_out?.channel === 3
      && byName('Ext')?.level_db === '-inf');
  check('xpj mix: default bus strips are left out and counted',
    byName('Return 1') === undefined && byName('Submix 1') === undefined && byName('Outputs 3/4') === undefined && mix.omitted_default_buses === 3,
    `omitted ${mix.omitted_default_buses}`);
  check('xpj mix: an outputs strip whose mixer copy carries other inserts is kept and flagged',
    byName('Outputs 1/2')?.inserts_differ_from_mixer_copy?.join() === 'AIR Kill EQ');
  check('xpj mix: includeDefaultBuses lists every strip',
    describeTracks({ header, doc: mixDoc as never }, true).tracks.length === 7);
}

// ── the card surface: project list + one project's sequences, read-only ──
//
// A throwaway folder laid out like the card: Projects/ and Expansions/ at the
// top, song projects one group folder down, each with its sample folder
// beside it, plus a loose project directly under Projects/.
{
  const card = mkdtempSync(join(tmpdir(), 'mpc-card-'));
  const xpj = (names: string[]): Buffer => gzipSync(Buffer.from(
    ['ACVS', '3.9.1.1', 'SerialisableProjectData', 'json', 'Linux', JSON.stringify({
      data: {
        masterTempo: 96,
        sequences: names.map((name, key) => ({ key, value: { name, bpm: 96, lengthBars: 8 } })),
        songs: [{ name: 'Night Drive', items: [{ 'item.sequenceIndex': 0, 'item.repeats': 1 }, { 'item.sequenceIndex': 3, 'item.repeats': 2 }] }],
        tracks: [],
      },
    })].join('\n'), 'utf8'));
  const put = (rel: string, bytes: Buffer): void => {
    mkdirSync(join(card, rel, '..'), { recursive: true });
    writeFileSync(join(card, rel), bytes);
  };
  const prior = process.env[MPC_CARD_ROOT_ENV];
  try {
    mkdirSync(join(card, 'Expansions'), { recursive: true });
    put('Projects/Songs/Night Drive (Nobody)/Night Drive.xpj', xpj(['01 Intro', '02 Verse', '02b Verse Fill', '03 Chorus']));
    mkdirSync(join(card, 'Projects/Songs/Night Drive (Nobody)/Night Drive_[ProjectData]'), { recursive: true });
    put('Projects/Songs/Slow Tide (Nobody)/Slow Tide.xpj', xpj(['01 Intro']));
    put('Projects/Loose Jam/Loose Jam.xpj', xpj(['01 A']));
    put('Projects/_Tests/One.xpj', xpj(['01 A']));
    put('Projects/_Tests/Two.xpj', xpj(['01 A']));
    put('Projects/Songs/Broken (Nobody)/Broken.xpj', Buffer.from('not a project'));
    put('Projects/Too/Deep/Down/Hidden/Hidden.xpj', xpj(['01 A']));

    check('card: a root needs both Projects and Expansions', isMpcCardRoot(card) && !isMpcCardRoot(join(card, 'Projects')));
    process.env[MPC_CARD_ROOT_ENV] = card;
    check('card: the env var names the root', resolveMpcCardRoot() === card);
    process.env[MPC_CARD_ROOT_ENV] = join(card, 'Projects');
    check('card: an env var pointing at a folder that is not a card resolves to nothing', resolveMpcCardRoot() === undefined);
    process.env[MPC_CARD_ROOT_ENV] = card;

    const projects = listCardProjects(card);
    check('card: projects are listed by folder path (a folder of loose project files lists each), sample and too-deep folders left out',
      projects.map((x) => x.location).join('|') === 'Loose Jam|Songs/Broken (Nobody)|Songs/Night Drive (Nobody)|Songs/Slow Tide (Nobody)|_Tests/One|_Tests/Two',
      projects.map((x) => x.location).join('|'));
    const pick = (q: string | number): string => {
      const r = findCardProject(projects, q);
      return 'candidates' in r ? `? ${r.candidates.length}` : r.location;
    };
    check('card: a project is found by path, by name, by a partial name and by list position',
      pick('Songs/Night Drive (Nobody)') === 'Songs/Night Drive (Nobody)' && pick('night drive') === 'Songs/Night Drive (Nobody)'
      && pick('slow') === 'Songs/Slow Tide (Nobody)' && pick(1) === 'Loose Jam' && pick('Songs\\Night Drive (Nobody)\\Night Drive.xpj') === 'Songs/Night Drive (Nobody)');
    check('card: a path given from below Projects/ (as a song book names it) matches as a path tail',
      pick('Night Drive (Nobody)/Night Drive') === 'Songs/Night Drive (Nobody)' && pick('Night Drive (Nobody)') === 'Songs/Night Drive (Nobody)');
    check('card: an ambiguous or unknown name returns candidates, never a guess', pick('nobody') === '? 3' && pick('zzz') === '? 6' && pick('_Tests/Two') === '_Tests/Two');

    const d = MPC_ONE_G2_DESCRIPTOR;
    check('card: the descriptor is hybrid with both surfaces at once',
      d.transport?.kind === 'hybrid' && d.transport.concurrent === true && d.transport.resolveRoot?.() === card);
    const sent: number[][] = [];
    let opened = 0;
    const conn = createLazyMidiConnection(() => { opened++; return { send: (b: number[]) => { sent.push(b); } } as never; });
    const ctx = { conn, storage: { root: card }, descriptor: d } as unknown as DispatchCtx;
    const scan = await d.reader.scanLocations!(ctx, 1, 99);
    check('card: a range wider than 200 projects is refused up front, naming how to page',
      /at most 200 projects per call/.test(await (async () => { try { await d.reader.scanLocations!(ctx, 1, 500); return ''; } catch (e) { return (e as Error).message; } })()));
    // The dispatcher's handle-health check reads lastSendError after ANY error.
    // On an unopened port that must answer "none" without opening it; when it
    // opened, the failed open replaced the card's own refusal with "no MIDI
    // port" (found by live-regression against the real card).
    check('card: a health check after a card error does not open the MIDI port',
      (conn as { lastSendError?: unknown }).lastSendError === undefined && opened === 0);
    check('card: scan_locations lists the projects and clamps the range',
      scan.scanned.length === 6 && scan.scanned[2].location === 'Songs/Night Drive (Nobody)' && scan.scanned[2].name === 'Night Drive');
    const snap = await d.reader.getPreset!(ctx, { location: 'night drive' });
    check('card: get_preset lists the sequences by number (the chorus is 4, not 3)',
      snap.name === 'Night Drive' && snap.slots.length === 4
      && snap.slots[3].slot === 4 && snap.slots[3].params?.name === '03 Chorus' && snap.slots[3].params?.bpm === 96 && snap.slots[3].params?.bars === 8,
      JSON.stringify(snap.slots[3]));
    check('card: the read says it came from the file and gives the playlist in sequence numbers',
      /on the SD card, not from the MPC's memory/.test(snap.read_warnings?.[0] ?? '') && /"Night Drive": 1 4x2/.test(snap.read_warnings?.[1] ?? ''),
      JSON.stringify(snap.read_warnings));
    check('card: a card read opens no MIDI port', opened === 0);
    check('card: a small project is not cut for size', snap.mpc_project?.detail_omitted_from_track === undefined
      && !(snap.read_warnings ?? []).some((w) => w.startsWith('Response size')));

    // Internal storage: the same two folders one level down, in "MPC Documents",
    // with projects saved straight into Projects/ as the MPC does by default.
    put('MPC Documents/Expansions/keep.txt', Buffer.from(''));
    put('MPC Documents/Projects/FX Template.xpj', xpj(['01 A']));
    put('MPC Documents/Projects/BnB.xpj', xpj(['01 Verse', '02 Chorus']));
    put('MPC Documents/Projects/BnB_[ProjectData]/kick.wav', Buffer.from(''));
    put('MPC Documents/Projects/Sets/Live Set/Live Set.xpj', xpj(['01 A']));
    const internalRoot = join(card, 'MPC Documents');
    const internal = listCardProjects(internalRoot, 'internal');
    check('internal: loose projects in Projects/ and grouped ones are listed, each marked internal',
      internal.map((x) => x.location).join('|') === 'internal:BnB|internal:FX Template|internal:Sets/Live Set'
      && internal.every((x) => x.volume === 'internal' && x.root === internalRoot),
      internal.map((x) => x.location).join('|'));
    const both = listMpcProjects([{ root: card, volume: 'card' }, { root: internalRoot, volume: 'internal' }]);
    check('internal: both volumes list together, the card first so its positions do not move',
      both.length === projects.length + 3 && both[0].location === 'Loose Jam' && both[projects.length].location === 'internal:BnB');
    const hit = findCardProject(both, 'bnb');
    check('internal: a project is found by name across volumes and read from its own volume',
      !('candidates' in hit) && hit.volume === 'internal' && readCardProject(card, hit).sequences.length === 2);
    check('internal: a card project still lists as before (loose files at the top of Projects/ aside)',
      listCardProjects(card).every((x) => x.volume === 'card' && !x.location.startsWith('internal:')));
    const refusal = async (fn: () => Promise<unknown>): Promise<string> => { try { await fn(); return ''; } catch (e) { return (e as Error).message; } };
    check('card: an unknown project names the ones that exist',
      /Songs\/Slow Tide/.test(await refusal(() => d.reader.getPreset!(ctx, { location: 'zzz' }))));
    check('card: a file that is not a project refuses, naming the file',
      /Broken\.xpj could not be read/.test(await refusal(() => d.reader.getPreset!(ctx, { location: 'Broken' }))));
    check('card: get_preset with no location says the MPC reports nothing about its loaded project',
      /reports nothing/.test(await refusal(() => d.reader.getPreset!(ctx))));
    await d.writer.switchPreset!(ctx, 4);
    check('card: with the card mounted, switch_preset still reaches the MPC (port opened on first send)',
      opened === 1 && sent.length === 1 && sent[0][1] === 3);
    const midiOnly = { conn, descriptor: d } as unknown as DispatchCtx;
    check('card: with no card mounted, a card read says how to mount it',
      /card mounted on this computer/.test(await refusal(() => d.reader.scanLocations!(midiOnly, 1, 5))));
  } finally {
    if (prior === undefined) delete process.env[MPC_CARD_ROOT_ENV]; else process.env[MPC_CARD_ROOT_ENV] = prior;
    rmSync(card, { recursive: true, force: true });
  }
}

// ── project edits: apply_preset(target_location) on a card project ──
//
// The JSON is written by hand in the unit's own style (doubles keep ".0"),
// since a parse-and-stringify rewrite would drop those and change every
// line. The edit must leave every byte outside the edited values as it was.
{
  const card = mkdtempSync(join(tmpdir(), 'mpc-edit-'));
  const home = mkdtempSync(join(tmpdir(), 'mpc-home-'));
  const priorCard = process.env[MPC_CARD_ROOT_ENV];
  const priorBackups = process.env.MCP_MIDI_BACKUP_DIR;
  const outputsStrip = (fx: string): string =>
    `{"name":"Outputs 1/2","type":9,"mixable":{"volume":0.707946,"pan":0.5,"mute":false,"sends":[0.0,0.0,0.0,0.0],"inserts":{"insertsEnabled":true,"effects":[${fx}]}}}`;
  const body = '{"version":28,"data":{"masterTempo":120.0,'
    + '"sequences":[{"key":0,"value":{"name":"01 Intro","bpm":120.0,"lengthBars":8}},{"key":1,"value":{"name":"02 Verse","bpm":120.0,"lengthBars":16}}],'
    + '"mixer":{"outputs":[' + outputsStrip('') + ']},'
    + '"tracks":['
    + '{"name":"Kit","volume":1,"program":{"name":"Kit","type":0,"mixable":{"volume":0.707946,"pan":0.5,"mute":false,"controlValue":0.0}}},'
    + '{"name":"Bass","volume":1,"program":{"name":"Bass","type":1,"mixable":{"volume":0.5,"pan":0.5,"mute":true,"controlValue":0.0}}},'
    + '{"name":"Outputs 1/2","volume":1,"program":' + outputsStrip('') + '}'
    + ']}}';
  const head = 'ACVS\n3.9.1.1\nSerialisableProjectData\njson\nLinux\n';
  const file = join(card, 'Projects', '_Tests', 'Edit Me', 'Edit Me.xpj');
  const textOf = (): string => (gunzipSync(readFileSync(file)).toString('utf8'));
  const refusal = async (fn: () => Promise<unknown>): Promise<string> => { try { await fn(); return ''; } catch (e) { return (e as Error).message; } };
  try {
    mkdirSync(join(card, 'Expansions'), { recursive: true });
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, gzipSync(Buffer.from(head + body, 'utf8')));
    process.env[MPC_CARD_ROOT_ENV] = card;
    process.env.MCP_MIDI_BACKUP_DIR = join(home, 'mcp-midi-backups');
    const d = MPC_ONE_G2_DESCRIPTOR;
    const ctx = { conn: createLazyMidiConnection(() => { throw new Error('no MIDI in an edit'); }), storage: { root: card }, descriptor: d } as unknown as DispatchCtx;
    const spec = {
      slots: [
        { slot: 1, block_type: 'track', params: { level_db: -3, pan: -20 } },
        { slot: 2, block_type: 'track', params: { mute: 'off' } },
        { slot: 3, block_type: 'track', params: { level_db: 6 } },
        { slot: 2, block_type: 'sequence', params: { name: '02 Verse A', bpm: 98, bars: 16 } },
      ],
    };
    const original = readFileSync(file);

    const validate = (s: unknown, target?: string | number): string => { try { d.writer.validatePreset!(s as never, target); return ''; } catch (e) { return (e as Error).message; } };
    check('edit: no target_location refuses (there is no buffer to build into)', /pass target_location/.test(validate(spec)));
    check('edit: a list position as target refuses (positions move)', /not its list position/.test(validate(spec, 3)));
    check('edit: a project rename in spec.name refuses', /renaming a project/.test(validate({ ...spec, name: 'X' }, 'Edit Me')));
    check('edit: an unknown row kind refuses', /"track" or "sequence"/.test(validate({ slots: [{ slot: 1, block_type: 'amp', params: {} }] }, 'Edit Me')));

    const preview = await d.writer.applyPreset!(ctx, spec as never, '_Tests/Edit Me', { save: false });
    check('edit: a preview lists every change and writes nothing',
      preview.saved === false && /PREVIEW only/.test(preview.warning ?? '') && preview.file_edit?.changes.length === 6
      && Buffer.compare(readFileSync(file), original) === 0, JSON.stringify(preview.file_edit));
    check('edit: the change lines read in display units',
      preview.file_edit?.changes.some((c) => /track 1 "Kit": level 0\.0 dB -> -3\.0 dB/.test(c)) === true
      && preview.file_edit?.changes.some((c) => /tempo 120 -> 98 BPM/.test(c)) === true, JSON.stringify(preview.file_edit?.changes));

    const saved = await d.writer.applyPreset!(ctx, spec as never, 'Edit Me', { save: true });
    const after = textOf();
    const expectBody = body
      .replace('"name":"Kit","type":0,"mixable":{"volume":0.707946,"pan":0.5,', `"name":"Kit","type":0,"mixable":{"volume":${String(Number(programVolumeFromDb(-3).toPrecision(9)))},"pan":0.3,`)
      .replace('"name":"Bass","type":1,"mixable":{"volume":0.5,"pan":0.5,"mute":true', '"name":"Bass","type":1,"mixable":{"volume":0.5,"pan":0.5,"mute":false')
      .replace('"name":"02 Verse","bpm":120.0', '"name":"02 Verse A","bpm":98.0')
      .split(outputsStrip('')).join(outputsStrip('').replace('"volume":0.707946', '"volume":1.0'));
    check('edit: the saved text differs from the original only at the edited values (".0" doubles kept)',
      saved.saved === true && after === head + expectBody, after.length !== (head + expectBody).length ? `${after.length} vs ${(head + expectBody).length}` : after.slice(0, 400));
    check('edit: an outputs strip edit lands on both copies (the track and mixer.outputs)',
      (after.match(/"name":"Outputs 1\/2","type":9,"mixable":\{"volume":1\.0,/g) ?? []).length === 2);
    const r = saved.file_edit?.receipt;
    check('edit: the receipt carries both hashes and a backup that holds the old bytes',
      r !== undefined && r.sha256_before === createHash('sha256').update(original).digest('hex')
      && r.sha256_after === createHash('sha256').update(readFileSync(file)).digest('hex')
      && Buffer.compare(readFileSync(r.backup_path), original) === 0 && r.backup_path.startsWith(join(home, 'mcp-midi-backups')));
    check('edit: the backup is indexed for list_backups',
      /"tool":"apply_preset"/.test(readFileSync(join(home, 'mcp-midi-backups', 'index.jsonl'), 'utf8')));
    check('edit: the edited project reads back with the new values',
      (() => {
        const mix = describeTracks(parseXpj(readFileSync(file)), true).tracks;
        return mix[0].level_db === -3 && mix[0].pan === -20 && mix[1].muted === undefined && mix[2].level_db === 6;
      })());
    check('edit: the receipt tells the user to reload before saving on the unit', /reload it there/.test(saved.info ?? ''));
    check('edit: no temporary file is left beside the project',
      readdirSync(join(file, '..')).every((n) => !n.endsWith('.tmp')));

    const again = await d.writer.applyPreset!(ctx, spec as never, 'Edit Me', { save: true });
    check('edit: asking again for the values already there writes nothing',
      again.file_edit?.receipt === undefined && /Nothing was written/.test(again.info ?? '') && (again.file_edit?.unchanged?.length ?? 0) === 6);

    const bytesBefore = readFileSync(file);
    check('edit: changing a sequence length refuses, naming the length',
      /length is 16 bars/.test(await refusal(() => d.writer.applyPreset!(ctx, { slots: [{ slot: 2, block_type: 'sequence', params: { bars: 4 } }] } as never, 'Edit Me', { save: true }))));
    check('edit: a track past the end refuses, with the track count',
      /has 3 tracks/.test(await refusal(() => d.writer.applyPreset!(ctx, { slots: [{ slot: 9, block_type: 'track', params: { pan: 0 } }] } as never, 'Edit Me', { save: true }))));
    check('edit: a level above +6 dB refuses',
      /above the fader's top/.test(await refusal(() => d.writer.applyPreset!(ctx, { slots: [{ slot: 1, block_type: 'track', params: { level_db: 7 } }] } as never, 'Edit Me', { save: true }))));
    check('edit: refused edits leave the file as it was', Buffer.compare(readFileSync(file), bytesBefore) === 0);

    // A write from somewhere else between the read and the replace.
    const conflictBytes = gzipSync(Buffer.from(head + body.replace('"masterTempo":120.0', '"masterTempo":121.0'), 'utf8'));
    let conflict = '';
    try {
      safeReplaceFile({
        path: file,
        bytes: conflictBytes,
        expectSha256: createHash('sha256').update(original).digest('hex'),
        backup: { device: 'test', device_id: 'test', unit: 'project', location: 'Edit Me', tool: 'verify' },
      });
    } catch (e) { conflict = (e as Error).message; }
    check('safe replace: a file that changed since it was read is not written', /changed on disk after it was read/.test(conflict)
      && Buffer.compare(readFileSync(file), bytesBefore) === 0);
    let verifyFail = '';
    try {
      safeReplaceFile({
        path: file,
        bytes: Buffer.from('not a project'),
        expectSha256: createHash('sha256').update(bytesBefore).digest('hex'),
        backup: { device: 'test', device_id: 'test', unit: 'project', location: 'Edit Me', tool: 'verify' },
        verify: (w) => { parseXpj(w); },
      });
    } catch (e) { verifyFail = (e as Error).message; }
    check('safe replace: bytes that fail the device check are not renamed into place, and the temp file is removed',
      /not gzip/.test(verifyFail) && Buffer.compare(readFileSync(file), bytesBefore) === 0
      && readdirSync(join(file, '..')).every((n) => !n.endsWith('.tmp')));
    check('save_preset on the MPC refuses and points at apply_preset',
      /apply_preset\(target_location/.test(await refusal(() => d.writer.savePreset!(ctx, 'Edit Me'))));
  } finally {
    if (priorCard === undefined) delete process.env[MPC_CARD_ROOT_ENV]; else process.env[MPC_CARD_ROOT_ENV] = priorCard;
    if (priorBackups === undefined) delete process.env.MCP_MIDI_BACKUP_DIR; else process.env.MCP_MIDI_BACKUP_DIR = priorBackups;
    rmSync(card, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

// ── response size: get_preset at the widest project the unit allows ──
//
// The widest project on the owner's card measures about 5,400 characters
// (13 mixer rows, 24 sequences). The unit allows 128 sequences; give every
// one a long name, add 128 busy tracks, and the response must still fit the
// 40,000-character page budget under the 50,000 delivery limit.
{
  const card = mkdtempSync(join(tmpdir(), 'mpc-wide-'));
  const priorCard = process.env[MPC_CARD_ROOT_ENV];
  try {
    mkdirSync(join(card, 'Expansions'), { recursive: true });
    mkdirSync(join(card, 'Projects', 'Wide'), { recursive: true });
    const long = (s: string): string => `${s} ${'x'.repeat(40 - s.length)}`;
    const fx = (k: number) => ({ index: k, plugin: { description: { name: long(`Insert ${k}`) } } });
    const wide = {
      data: {
        masterTempo: 120,
        sequences: Array.from({ length: 128 }, (_x, key) => ({ key, value: { name: long(`${key + 1} Section`), bpm: 120, lengthBars: 16 } })),
        songs: [{ name: 'Set', items: Array.from({ length: 128 }, (_x, k) => ({ 'item.sequenceIndex': k, 'item.repeats': 2 })) }],
        tracks: Array.from({ length: 128 }, (_x, k) => ({
          name: long(`Track ${k + 1}`),
          program: {
            name: long(`Track ${k + 1}`), type: 3,
            plugin: { plugin: { description: { name: long('Plugin') }, presetName: long('Preset') } },
            mixable: { volume: 0.5, pan: 0.2, mute: true, sends: [0.3, 0.3, 0.3, 0.3], inserts: { effects: [fx(0), fx(1), fx(2), fx(3)] } },
          },
          midiOutputRoute: { outputPort: { deviceName: long('Device') }, outputChannel: 3 },
        })),
      },
    };
    writeFileSync(join(card, 'Projects', 'Wide', 'Wide.xpj'),
      gzipSync(Buffer.from(`ACVS\n3.9.1.1\nSerialisableProjectData\njson\nLinux\n${JSON.stringify(wide)}`, 'utf8')));
    process.env[MPC_CARD_ROOT_ENV] = card;
    const d = MPC_ONE_G2_DESCRIPTOR;
    const ctx = { conn: createLazyMidiConnection(() => { throw new Error('no MIDI'); }), storage: { root: card }, descriptor: d } as unknown as DispatchCtx;
    const snap = await d.reader.getPreset!(ctx, { location: 'Wide' });
    const size = JSON.stringify(snap).length;
    check('budget: get_preset on a 128-sequence, 128-track project fits 40,000 characters', size <= 40_000, `${size} characters`);
    const rows = snap.mpc_project?.tracks ?? [];
    const from = snap.mpc_project?.detail_omitted_from_track;
    check('budget: every track is still listed, the cut says where detail stops, and rows before it keep their detail',
      rows.length === 128 && from !== undefined && from > 1
      && rows[from - 2].inserts?.length === 4 && rows[from - 1].inserts === undefined && rows[127].level_db === -6
      && (snap.read_warnings ?? []).some((w) => w.includes(`from track ${from} on`)), `from ${from}`);
  } finally {
    if (priorCard === undefined) delete process.env[MPC_CARD_ROOT_ENV]; else process.env[MPC_CARD_ROOT_ENV] = priorCard;
    rmSync(card, { recursive: true, force: true });
  }
}

// ── codec: the keygroup track (.xty) ──
//
// The track is the unit's own new keygroup track (MPC OS 3.10.1) with a named
// set of fields written over it. Two checks hold that: the output differs from
// the template in the listed fields and no others, and the text inside the
// gzip (header lines + JSON) is pinned by hash. gzip bytes differ between zlib
// builds, so the text is what is hashed.
{
  const cases = JSON.parse(readFileSync('scripts/fixtures/akai-mpc/keygroup-specs.json', 'utf8')) as
    { id: string; name: string; keygroups: Keygroup[]; options?: Partial<KeygroupProgram> }[];
  const want: Record<string, string> = {
    'velocity-two-notes': '0ea7a0e64930cb841e4427b7ee3bb4eb814ef379e66bd4948a8921f976854d2d',
    'cycle-mono-bass': '813a23df33686cc5ef26e1a78bf841ff10a19a7109d69bcb38c6462e5ec93dc8',
    'eight-layers-random': '00f924a7f39a817638f7224221b425bbcc1ea5f4b1d1ca18346940ec39e3c0da',
  };
  const tpl = parsePyJson(KEYGROUP_TRACK_TEMPLATE_3101) as unknown as { track: PyObject; instrument: PyObject; layer: PyObject };
  const leaf = (v: unknown): boolean => v === null || typeof v !== 'object' || v instanceof PyFloat || Array.isArray(v);
  // Leaves of `node` that differ from `base`, as dotted paths. A list is one leaf.
  const changed = (node: unknown, base: unknown, at = '', out: string[] = []): string[] => {
    if (leaf(node) || leaf(base)) {
      if (node === undefined || base === undefined || dumpsPyJson(node as PyJson) !== dumpsPyJson(base as PyJson)) out.push(at);
      return out;
    }
    const keys = new Set([...Object.keys(node as object), ...Object.keys(base as object)]);
    for (const k of keys) changed((node as Record<string, unknown>)[k], (base as Record<string, unknown>)[k], at === '' ? k : `${at}.${k}`, out);
    return out;
  };
  const SOUND_PROGRAM = [
    'unisonProcessor.voices', 'unisonProcessor.detuneAmount', 'unisonProcessor.stereoSpread',
    'harmoniserProcessor.voicesData.value1.voiceData.shift', 'harmoniserProcessor.voicesData.value2.voiceData.shift',
    'harmoniserProcessor.voicesData.value3.voiceData.shift',
    'synthSection.filterData.value0.filterType', 'synthSection.filterData.value0.filterKeytrack', 'synthSection.filterData.value0.filterVelocity',
    'synthSection.filterData.value1.filterType', 'synthSection.filterData.value1.filterKeytrack',
    'synthSection.filterEnvelope.Decay.value0', 'synthSection.filterEnvelope.Sustain.value0', 'synthSection.filterEnvelope.Release.value0',
    'synthSection.auxEnvelope.Decay.value0', 'synthSection.auxEnvelope.Sustain.value0',
    'synthSection.ampEnvelope.Attack.value0', 'synthSection.ampEnvelope.Decay.value0',
    'synthSection.lfoData.value0.lfoPitch', 'synthSection.lfoData.value0.lfoLevel', 'synthSection.lfoData.value0.lfoRate',
    'synthSection.lfoData.value1.lfoRate', 'synthSection.pitchEnvelopeAmount',
  ].map((k) => `program.keygroup.${k}`);
  const TRACK_MAY = new Set(['name', 'program.name', 'program.samples', 'program.drum.instruments', 'program.drum.monophonic', 'program.drum.poliphony',
    'program.keygroup.numKeygroups', 'program.keygroup.pitchBendPositiveRange', 'program.keygroup.pitchBendNegativeRange',
    'program.keygroup.synthSection.ampEnvelope.Release.value0', 'program.keygroup.synthSection.velocitySensitivity', 'program.mixable.volume',
    'arrangementClipMap', 'recordArm', ...SOUND_PROGRAM]);
  const INSTRUMENT_MAY = new Set(['layersv', 'randomPlaySeed', 'lowNote', 'highNote', 'zonePlayTime', 'polyphony', 'monophonic',
    'synthSection.ampEnvelope.Release.value0', 'synthSection.ampEnvelope.Attack.value0', 'articulations.value0.articulationDynamics',
    'synthSection.lfoData.value0.lfoReset', 'synthSection.velocitySensitivity']);
  const LAYER_MAY = new Set(['sampleName', 'sampleFile', 'velocityStart', 'velocityEnd', 'rootNote', 'volume.gainCoefficient', 'volume.controlValue',
    'volume.law', 'sliceInfo.End', 'sliceInfo.LoopCrossfadeLength', 'sliceIncrementRngSeed']);
  const outside = (node: unknown, base: unknown, may: Set<string>): string[] => changed(node, base).filter((path) => !may.has(path));
  const text = (node: PyObject, path: string): string => dumpsPyJson(nodeAt(node, path));
  for (const c of cases) {
    const { track, samples } = keygroupTrackFile({ name: c.name, keygroups: c.keygroups, ...(c.options ?? {}) });
    const got = createHash('sha256').update(trackFileText(track)).digest('hex');
    check(`xty: ${c.id} is the pinned text`, got === want[c.id], got);
    const stray = outside(track, tpl.track, TRACK_MAY);
    for (const ins of nodeAt(track, 'program.drum.instruments') as PyObject[]) {
      stray.push(...outside(ins, tpl.instrument, INSTRUMENT_MAY).map((x) => `instrument.${x}`));
      for (const lay of ins.layersv as PyObject[]) stray.push(...outside(lay, tpl.layer, LAYER_MAY).map((x) => `layer.${x}`));
    }
    check(`xty: ${c.id} differs from the unit's own track only in the listed fields`, stray.length === 0, [...new Set(stray)].join(', '));
    const kg = nodeAt(track, 'program.keygroup') as PyObject;
    check(`xty: ${c.id} is a plain sample player (no unison, filter, pitch LFO or harmoniser shift)`,
      text(kg, 'unisonProcessor.voices') === '0' && text(kg, 'synthSection.filterData.value0.filterType') === '0'
      && text(kg, 'synthSection.filterData.value1.filterType') === '0' && text(kg, 'synthSection.lfoData.value0.lfoPitch') === '0.0'
      && (nodeAt(kg, 'harmoniserProcessor.voicesData.value1') as PyObject)['voiceData.shift'] === 0
      && (nodeAt(kg, 'harmoniserProcessor.voicesData.value3') as PyObject)['voiceData.shift'] === 0
      && text(kg, 'synthSection.ampEnvelope.Sustain.value0') === '1.0'
      && text(kg, 'synthSection.auxEnvelope.Decay.value0') === '0.04724409431219101');
    const back = parseTrackFile(serializeTrackFile(track));
    check(`xty: ${c.id} survives a write and a read`,
      dumpsPyJson(back.track) === dumpsPyJson(track) && back.header.join('/') === 'ACVS/3.10.1.12/SerialisableTrackData/json/Linux');
    const names = new Set(c.keygroups.flatMap((k) => k.layers.map((l) => l.sample)));
    check(`xty: ${c.id} pools each sample once`, samples.length === names.size && samples.every((s) => s.path === `${s.name}.wav`), `${samples.length} of ${names.size}`);
  }
  const one = (over: Partial<KeygroupProgram> = {}, layer: Partial<KeygroupLayer> = {}): unknown =>
    keygroupTrack({ name: 'X', keygroups: [{ low: 0, high: 127, layers: [{ sample: 'a', frames: 10, root: 60, ...layer }] }], ...over });
  const refuses = (fn: () => unknown): boolean => { try { fn(); return false; } catch (e) { return e instanceof RangeError; } };
  check('xty: refuses what the unit cannot hold',
    refuses(() => one({ keygroups: [] })) && refuses(() => one({ release: 1.5 })) && refuses(() => one({ polyphony: 0 }))
    && refuses(() => one({}, { root: 128 })) && refuses(() => one({}, { vel: [90, 10] })) && refuses(() => one({}, { frames: 0 }))
    && refuses(() => keygroupTrack({ name: 'X', keygroups: [{ low: 61, high: 60, layers: [{ sample: 'a', frames: 1, root: 60 }] }] }))
    && refuses(() => keygroupTrack({ name: 'X', keygroups: [{ low: 0, high: 1, layers: Array.from({ length: 9 }, () => ({ sample: 'a', frames: 1, root: 60 })) }] })));
  const proj = keygroupTrack({ name: 'X', keygroups: [{ low: 0, high: 127, layers: [{ sample: 'a', frames: 10, root: 60, file: 'a.wav' }] }] });
  check('xty: a project track carries no clips, and a layer can name its own file',
    (proj.track.arrangementClipMap as unknown[]).length === 0 && proj.samples[0].path === 'a.wav');
  check('xty: envelope knob is the measured 1 ms .. 30 s log scale',
    Math.abs(envSeconds(0.695424) - 1.3) < 0.005 && Math.abs(envKnob(30) - 1) < 1e-12 && envKnob(0) === 0 && Math.abs(envKnob(envSeconds(0.4)) - 0.4) < 1e-12);
  check('xty: velocity bands split 1..127 evenly',
    JSON.stringify(velocityBands(1)) === '[[1,127]]' && JSON.stringify(velocityBands(2)) === '[[1,64],[65,127]]' && JSON.stringify(velocityBands(4)) === '[[1,32],[33,64],[65,95],[96,127]]',
    JSON.stringify(velocityBands(4)));

  // ── codec: the drum track (.xtd) ──
  //
  // Same two holds as the keygroup track: the listed fields and no others, and
  // pinned text. The descriptions are the `.xpm` writer's fixtures, so one kit
  // description is shown to give both files.
  {
    const dtpl = parsePyJson(DRUM_TRACK_TEMPLATE_3101) as unknown as { track: PyObject; instrument: PyObject; layer: PyObject };
    const pinned: Record<string, string> = {
      'velocity-basic': '175f3d03ea00514f7519b6b01b7ea30a9e01e63fcd86f492c73881a1bd428ddd',
      'cycle-notes-colours': '99d4ed0d8264942560ffb01b4f6309c2caf01223e3d4688483d948e6d0ec0a41',
      articulation: '1335dcdb5e4edd78305bff93f1ba3bb27ad6413b101b81f05897736c60ad28ac',
    };
    const DRUM_TRACK_MAY = new Set(['name', 'program.name', 'program.samples', 'program.drum.instruments', 'arrangementClipMap', 'recordArm']);
    const PAD_MAY = new Set(['layersv', 'randomPlaySeed', 'zonePlayTime', 'whichMuteGroup', 'monophonic', 'polyphony',
      'mixable.volume', 'mixable.pan', 'synthSection.velocitySensitivity', 'articulationUseXY',
      ...[0, 1, 2, 3].flatMap((q) => ['Type', 'Speed', 'Dynamics', 'Stereo', 'SpeedScaling'].map((f) => `articulations.value${q}.articulation${f}`))]);
    const DRUM_LAYER_MAY = new Set(['sampleName', 'sampleFile', 'velocityStart', 'velocityEnd', 'volume.gainCoefficient', 'volume.controlValue',
      'sliceInfo.End', 'sliceIncrementRngSeed']);
    const perPad = /^program\.(padNoteMap\.noteForPad|programPads\.pads)\.value\d+$/;
    for (const prog of specs.programs) {
      const pads = toPads(prog.pads);
      const { track, samples } = drumTrackFile(prog.name, pads);
      const got = createHash('sha256').update(trackFileText(track)).digest('hex');
      check(`xtd: ${prog.id} is the pinned text`, got === pinned[prog.id], got);
      const stray = outside(track, dtpl.track, DRUM_TRACK_MAY).filter((path) => !perPad.test(path));
      const instruments = nodeAt(track, 'program.drum.instruments') as PyObject[];
      let untouched = 0;
      instruments.forEach((ins, k) => {
        const diff = outside(ins, dtpl.instrument, PAD_MAY).map((x) => `pad.${x}`);
        for (const lay of ins.layersv as PyObject[]) diff.push(...outside(lay, dtpl.layer, DRUM_LAYER_MAY).map((x) => `layer.${x}`));
        stray.push(...diff);
        // A pad the description leaves out is the unit's unused pad, seeds apart.
        if (!pads.has(k + 1) && changed(ins, dtpl.instrument).every((x) => x === 'layersv' || x === 'randomPlaySeed')
          && (ins.layersv as PyObject[]).every((lay) => changed(lay, dtpl.layer).every((x) => x === 'sliceIncrementRngSeed'))) untouched++;
      });
      check(`xtd: ${prog.id} differs from the unit's own track only in the listed fields`, stray.length === 0, [...new Set(stray)].join(', '));
      check(`xtd: ${prog.id} has 128 pads of 8 layers, and every pad left out is the unit's unused pad`,
        instruments.length === 128 && instruments.every((ins) => (ins.layersv as unknown[]).length === 8) && untouched === 128 - pads.size, `${untouched} of ${128 - pads.size}`);
      const sampled = new Set([...pads.values()].flatMap((pad) => (pad.layers ?? []).map((l) => l.sample)).filter((x) => x !== ''));
      check(`xtd: ${prog.id} pools each sample once, as <name>.wav`,
        samples.length === sampled.size && samples.every((x) => x.path === `${x.name}.wav`), `${samples.length} of ${sampled.size}`);
      const back = parseTrackFile(serializeTrackFile(track));
      check(`xtd: ${prog.id} survives a write and a read`, dumpsPyJson(back.track) === dumpsPyJson(track));
    }
    const basic = specs.programs[0];
    const basicPads = toPads(basic.pads);
    const { track } = drumTrack(basic.name, basicPads);
    const first = [...basicPads.entries()].find(([, pad]) => (pad.layers?.length ?? 0) > 0)!;
    const ins = (nodeAt(track, 'program.drum.instruments') as PyObject[])[first[0] - 1];
    const lay = (ins.layersv as PyObject[])[0];
    check('xtd: a sampled layer names its file, ends on its last frame and keeps the pad loop crossfade (0)',
      lay.sampleName === first[1].layers![0].sample && lay.sampleFile === `${first[1].layers![0].sample}.wav`
      && text(lay, 'sliceInfo.End') === String(first[1].layers![0].frames - 1) && text(lay, 'sliceInfo.LoopCrossfadeLength') === '0');
    check('xtd: a sampled pad is coloured and answers its note; a project track carries no clips',
      text(track, `program.programPads.pads.value${first[0] - 1}`) !== '0'
      && text(track, `program.padNoteMap.noteForPad.value${first[0] - 1}`) === String(first[1].note ?? 35 + first[0])
      && (track.arrangementClipMap as unknown[]).length === 0);
    const bad = (fn: () => unknown): boolean => { try { fn(); return false; } catch (e) { return e instanceof RangeError; } };
    check('xtd: refuses what the unit cannot hold',
      bad(() => drumTrack('', new Map())) && bad(() => drumTrack('x', new Map([[129, {}]])))
      && bad(() => drumTrack('x', new Map([[1, { note: 40 }], [2, { note: 40 }]])))
      && bad(() => drumTrack('x', new Map([[1, { layers: Array.from({ length: 9 }, () => ({ sample: 's', frames: 1 })) }]])))
      && bad(() => drumTrack('x', new Map([[1, { layers: [{ sample: 's', frames: 0 }] }]])))
      && bad(() => drumTrack('x', new Map([[1, { zonePlay: 5 }]]))) && bad(() => drumTrack('x', new Map([[1, { pan: 2 }]])))
      && bad(() => drumTrack('x', new Map([[1, { layers: [{ sample: 's', frames: 1, file: 'a.wav' }, { sample: 's', frames: 1, file: 'b.wav' }] }]]))));
  }

  // Samples named by the convention, laid out as keygroups: same layouts as the reference's.
  {
    const files: SampleFile[] = [];
    for (const note of [36, 43, 48, 60, 61, 72, 96]) for (const v of [1, 2, 3]) for (const rr of [1, 2, 3]) {
      if (note === 61 && v === 3) continue;
      const nnn = String(note).padStart(3, '0');
      if (note < 48) { if (rr === 1) files.push({ name: `Pno_${nnn}_v${v}`, frames: 0 }); } else files.push({ name: `Pno_${nnn}_v${v}_rr${rr}`, frames: 0 });
    }
    files.forEach((f, k) => { f.frames = 1000 + k; });
    const shape = (kgs: readonly Keygroup[]): string => createHash('sha256').update(JSON.stringify(
      kgs.map((k) => ({ low: k.low, high: k.high, zonePlay: k.zonePlay, layers: k.layers.map((l) => ({ sample: l.sample, frames: l.frames, root: l.root, vel: l.vel })) })))).digest('hex');
    const layout = (mode: KeygroupMode, extend: number, list: readonly SampleFile[] = files): string => shape(keygroupsFromSamples(list, { mode, extend }).keygroups);
    check('layout: velocity mode matches the reference', layout('velocity', 0) === 'bae3ee431003014cab5cb6bb65a7941eaa6e94861802dcee27dff2f87fe8f11f', layout('velocity', 0));
    check('layout: cycle mode matches the reference', layout('cycle', 5) === 'cf35fe6258195e194dd12f503b7a3df1ddd2c32c695329184cc9f850597f56d0', layout('cycle', 5));
    const twoTakes = files.filter((f) => !f.name.endsWith('_rr3'));
    check('layout: velcycle mode matches the reference', layout('velcycle', 12, twoTakes) === '7ede3e2b9f5febc0becafca7c21badd9af696dfd400e8413fe54acdd2b3cb498', layout('velcycle', 12, twoTakes));
    let msg = '';
    try { layout('velcycle', 0); } catch (e) { msg = (e as Error).message; }
    check('layout: more takes than a keygroup has layers is refused', /note 48: 9 takes/.test(msg), msg);
    const mixed = keygroupsFromSamples([{ name: 'Bass_040_V2_RR1', frames: 5, file: 'Bass_040_V2_RR1.wav' }, { name: 'room tone', frames: 9 }, { name: 'Lead_040_v1', frames: 9 }], { prefix: 'bass' });
    check('layout: other names are reported, not dropped silently; a file keeps its own name',
      mixed.skipped.join() === 'room tone,Lead_040_v1' && mixed.keygroups.length === 1 && mixed.keygroups[0].layers[0].file === 'Bass_040_V2_RR1.wav'
      && mixed.keygroups[0].low === 40 && mixed.keygroups[0].high === 40);
    msg = '';
    try { keygroupsFromSamples([{ name: 'a_060_v1', frames: 1 }, { name: 'A_060_v1_rr1', frames: 1 }]); } catch (e) { msg = (e as Error).message; }
    check('layout: two files for the same note, layer and take are refused', /are both note 60/.test(msg), msg);
    msg = '';
    try { keygroupsFromSamples([{ name: 'kick', frames: 1 }]); } catch (e) { msg = (e as Error).message; }
    check('layout: no conforming sample is refused with the convention', /<prefix>_<nnn>_v<k>/.test(msg), msg);
    check('layout: a note above 127 is not a sample name', parseSampleName('x_128_v1') === undefined && parseSampleName('x_127_v1')?.note === 127);
  }

  // The two pieces the byte identity rests on, against values printed by Python itself.
  const draw = (seed: string): number[] => { const r = new PyRandom(seed); return [r.randrange(1, 1_000_000), r.randrange(1, 1_000_000), r.randrange(1, 1_000_000)]; };
  check('pyRandom: a string seed draws what Python draws',
    draw('Test Keys Velocity').join() === '808129,795340,81134' && draw('').join() === '476560,624335,216937'
    && draw('a').join() === '285244,530750,70608' && draw('Ünïcode ✓').join() === '61910,849510,460080', draw('a').join());
  const py = '[0.30000000000000004,1e-05,1e+16,1.2345678901234568e+17,1.0,-0.0,0.05000000074505806,0.0001,9999000000000000.0,1.5e-07,9223372036854775807,'
    + '"\\u00e9\\u2713\\u007f\\u0001\\"\\ud83d\\ude00",{"a":0,"b":0.0,"c":[true,null]}]';
  check('pyJson: floats, big whole numbers and escapes print as Python prints them', dumpsPyJson(parsePyJson(py)) === py, dumpsPyJson(parsePyJson(py)));
  check('pyJson: a whole number and a float stay different', dumpsPyJson(parsePyJson('{"a":1,"b":1.0}')) === '{"a":1,"b":1.0}');
  let reorder = '';
  try { parsePyJson('{"b":1,"0":2}'); } catch (e) { reorder = (e as Error).message; }
  check('pyJson: a key JavaScript would reorder is refused', /reordered/.test(reorder), reorder);
}

// ── listing: a project folder beside loose projects is still found ──
{
  const card = mkdtempSync(join(tmpdir(), 'mpc-loose-'));
  try {
    mkdirSync(join(card, 'Expansions'), { recursive: true });
    for (const rel of ['Group/A.xpj', 'Group/B.xpj', 'Group/Inner/Inner.xpj']) {
      mkdirSync(join(card, 'Projects', rel, '..'), { recursive: true });
      writeFileSync(join(card, 'Projects', rel), '');
    }
    const locs = listCardProjects(card).map((p) => p.location);
    check('listing: loose projects do not hide a project folder beside them',
      JSON.stringify(locs) === JSON.stringify(['Group/A', 'Group/B', 'Group/Inner']), locs.join(' | '));
  } finally {
    rmSync(card, { recursive: true, force: true });
  }
}

// ── backup_device: a project is a folder, copied only when it changed ──
//
// Run through the real dispatcher (registry, endpoint lock, the duration gate)
// on a temporary card. `directory` is passed, so the history root is that
// folder itself, the layout a history started elsewhere can be continued in.
{
  const card = mkdtempSync(join(tmpdir(), 'mpc-backup-card-'));
  const hist = mkdtempSync(join(tmpdir(), 'mpc-backup-hist-'));
  const priorCard = process.env[MPC_CARD_ROOT_ENV];
  const put = (rel: string, bytes: Buffer | string): void => {
    const f = join(card, 'Projects', ...rel.split('/'));
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, bytes);
  };
  const xpj = (name: string): Buffer => gzipSync(Buffer.from(
    `ACVS\n3.9.1.1\nSerialisableProjectData\njson\nLinux\n{"version":28,"data":{"masterTempo":120.0,"sequences":[{"key":0,"value":{"name":"${name}","bpm":120.0,"lengthBars":4}}],"tracks":[]}}`, 'utf8'));
  try {
    mkdirSync(join(card, 'Expansions'), { recursive: true });
    // A song folder with one project: the whole folder is the unit.
    put('Songs/Alpha/Alpha.xpj', xpj('A'));
    put('Songs/Alpha/Alpha_[ProjectData]/kick.wav', Buffer.alloc(3000, 1));
    put('Songs/Alpha/MIDI/song.json', '{"sections":[]}');
    // Two projects sharing a folder: each is its .xpj plus its own data folder.
    put('Shared/One.xpj', xpj('One'));
    put('Shared/One_[ProjectData]/a.wav', Buffer.alloc(1000, 2));
    put('Shared/Two.xpj', xpj('Two'));
    put('Shared/notes.txt', 'belongs to neither unit');
    // A project directly in Projects/, and one deeper than scan_locations lists.
    put('Loose.xpj', xpj('Loose'));
    put('Deep/A/B/Deep.xpj', xpj('Deep'));

    const units = projectUnitsIn(join(card, 'Projects'));
    const byKey = Object.fromEntries(units.map((u) => [u.key, u.files.map((f) => f.slice(u.base.length + 1).split('\\').join('/'))]));
    check('backup units: one per project at any depth, keyed folder/name',
      JSON.stringify(Object.keys(byKey).sort()) === JSON.stringify(['Deep/A/B/Deep', 'Loose', 'Shared/One', 'Shared/Two', 'Songs/Alpha/Alpha']), Object.keys(byKey).join(' | '));
    check('backup units: a project alone in its folder takes the whole folder',
      JSON.stringify(byKey['Songs/Alpha/Alpha']) === JSON.stringify(['Alpha.xpj', 'Alpha_[ProjectData]/kick.wav', 'MIDI/song.json']), JSON.stringify(byKey['Songs/Alpha/Alpha']));
    check('backup units: projects sharing a folder take only their .xpj and data folder',
      JSON.stringify(byKey['Shared/One']) === JSON.stringify(['One.xpj', 'One_[ProjectData]/a.wav']) && JSON.stringify(byKey['Shared/Two']) === JSON.stringify(['Two.xpj']),
      `${JSON.stringify(byKey['Shared/One'])} ${JSON.stringify(byKey['Shared/Two'])}`);

    const big = '123456789012345678';
    const round = parseTreeManifest(formatTreeManifest({ unit: 'k', stamp: 's', files: { 'a b.wav': [5, big, 'ab'] } }));
    check('manifest: a 18-digit modified time survives a write and a read exactly', round.files['a b.wav'][1] === big && round.files['a b.wav'][0] === 5);
    check('manifest: reads the reference writer\'s layout',
      parseTreeManifest('{\n "unit": "k",\n "stamp": "s",\n "files": {\n  "x.xpj": [\n   12,\n   1762300000123456700,\n   "ff"\n  ]\n }\n}').files['x.xpj'][1] === '1762300000123456700');

    process.env[MPC_CARD_ROOT_ENV] = card;
    registerDevice(MPC_ONE_G2_DESCRIPTOR);
    const run = (extra: Record<string, unknown> = {}) => executeBackupDevice({ port: 'mpc-one-g2', directory: hist, ...extra });

    const first = await run();
    check('backup: first run copies every project', first.ok && first.saved === 5 && first.unchanged === 0 && first.failed === 0, `${first.saved}/${first.unchanged}/${first.failed}`);
    const stamp = readdirSync(join(hist, 'Songs', 'Alpha', 'Alpha')).find((n) => n !== 'latest.json') ?? '';
    check('backup: the copy is a dated folder holding the whole unit, byte for byte',
      /^\d{4}-\d\d-\d\d \d{4}$/.test(stamp)
      && readFileSync(join(hist, 'Songs', 'Alpha', 'Alpha', stamp, 'Alpha_[ProjectData]', 'kick.wav')).equals(Buffer.alloc(3000, 1))
      && readFileSync(join(hist, 'Songs', 'Alpha', 'Alpha', stamp, 'MIDI', 'song.json'), 'utf8') === '{"sections":[]}', stamp);
    const latest = parseTreeManifest(readFileSync(join(hist, 'Songs', 'Alpha', 'Alpha', 'latest.json'), 'utf8'));
    check('backup: latest.json records size, modified time and sha256 per file',
      latest.unit === 'Songs/Alpha/Alpha' && latest.files['Alpha_[ProjectData]/kick.wav'][0] === 3000
      && latest.files['Alpha_[ProjectData]/kick.wav'][2] === createHash('sha256').update(Buffer.alloc(3000, 1)).digest('hex'));
    check('backup: no .partial folder is left behind', !readdirSync(join(hist, 'Songs', 'Alpha', 'Alpha')).some((n) => n.endsWith('.partial')));
    check('backup: the card was not written', !readdirSync(join(card, 'Projects', 'Songs', 'Alpha')).some((n) => n.includes('latest') || n.includes('partial')));

    const second = await run();
    check('backup: a second run with nothing changed copies nothing', second.ok && second.saved === 0 && second.unchanged === 5, `${second.saved}/${second.unchanged}`);

    put('Shared/One_[ProjectData]/b.wav', Buffer.alloc(10, 3));
    // A changed unit needs a new stamp; the stamp is minute-resolution, so the
    // earlier copy of this unit is moved aside as an older run would be.
    const oneDir = join(hist, 'Shared', 'One');
    const oneStamp = readdirSync(oneDir).find((n) => n !== 'latest.json') ?? '';
    renameSync(join(oneDir, oneStamp), join(oneDir, '2020-01-01 0000'));
    const third = await run();
    check('backup: only the project that gained a file is copied again',
      third.saved === 1 && third.unchanged === 4 && third.items.length === 1 && third.items[0].name === 'One' && third.items[0].reason === 'changed',
      JSON.stringify(third.items));
    check('backup: the older copy is kept beside the new one',
      readdirSync(oneDir).includes('2020-01-01 0000') && readdirSync(oneDir).filter((n) => n !== 'latest.json').length === 2, readdirSync(oneDir).join(' | '));

    const ranged = await executeBackupDevice({ port: 'mpc-one-g2', directory: mkdtempSync(join(tmpdir(), 'mpc-backup-range-')), from: 1, to: 1 });
    check('backup: from/to narrows to listed projects (position 1 only)', ranged.saved === 1 && ranged.unchanged === 0, `${ranged.saved} ${JSON.stringify(ranged.items.map((i) => i.name))}`);

    // The duration gate quotes by bytes. 60 MB at the declared 7 MB/s is past 5 s.
    put('Big/Big.xpj', xpj('Big'));
    put('Big/Big_[ProjectData]/long.wav', Buffer.alloc(60_000_000, 7));
    let gate = '';
    try { await run(); } catch (e) { gate = (e as Error).message; }
    check('backup: a long copy refuses until the user has been quoted it',
      /60\.0 MB/.test(gate) && /acknowledge_duration/.test(gate) && /Big/.test(gate) && /1 of 6/.test(gate), gate.slice(0, 200));
    check('backup: the refusal copied nothing', !existsSync(join(hist, 'Big')));
    const agreed = await run({ acknowledge_duration: true });
    check('backup: with the acknowledgement it runs', agreed.saved === 1 && agreed.bytes_copied !== undefined && agreed.bytes_copied > 60_000_000, `${agreed.saved} ${agreed.bytes_copied}`);

    let active = '';
    try { await run({ scope: 'active' }); } catch (e) { active = (e as Error).message; }
    check('backup: scope "active" refuses (no working buffer to read)', /no working buffer/.test(active), active.slice(0, 120));

    const listed = executeListBackups({ directory: hist, device: 'mpc' });
    // 5 first copies + One again + Big = 7 index lines; One's first copy was
    // renamed above, so its line points at nothing and is left out.
    check('backup: list_backups finds the copies that still exist', listed.total === 6 &&listed.backups.every((b) => b.unit === 'project'), `${listed.total}`);
  } finally {
    if (priorCard === undefined) delete process.env[MPC_CARD_ROOT_ENV]; else process.env[MPC_CARD_ROOT_ENV] = priorCard;
    rmSync(card, { recursive: true, force: true });
    rmSync(hist, { recursive: true, force: true });
  }
}

// ── author_kit: a folder of WAVs becomes a track file on the card ──────────
{
  const card = mkdtempSync(join(tmpdir(), 'mpc-kit-card-'));
  const src = mkdtempSync(join(tmpdir(), 'mpc-kit-src-'));
  const hist = mkdtempSync(join(tmpdir(), 'mpc-kit-hist-'));
  mkdirSync(join(card, 'Projects'));
  mkdirSync(join(card, 'Expansions'));
  /** A 16-bit mono WAV of `frames` frames; `junk` puts a chunk ahead of the audio. */
  const wav = (frames: number, junk = false): Buffer => {
    const extra = junk ? Buffer.concat([Buffer.from('JUNK'), Buffer.from([5, 0, 0, 0]), Buffer.alloc(6)]) : Buffer.alloc(0);
    const head = Buffer.alloc(36);
    head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(36 + extra.length + 8 + frames * 2 - 8, 4); head.write('WAVE', 8, 'latin1');
    head.write('fmt ', 12, 'latin1'); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
    head.writeUInt32LE(44100, 24); head.writeUInt32LE(88200, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
    const data = Buffer.alloc(8 + frames * 2, 3);
    data.write('data', 0, 'latin1'); data.writeUInt32LE(frames * 2, 4);
    return Buffer.concat([head, extra, data]);
  };
  const folder = (name: string, files: Record<string, Buffer>): string => {
    const dir = join(src, name);
    mkdirSync(dir);
    for (const [f, b] of Object.entries(files)) writeFileSync(join(dir, f), b);
    return dir;
  };
  const drums = folder('drums', {
    'Kick_v1.wav': wav(100), 'Kick_v2.wav': wav(200), 'Snare.WAV': wav(300, true),
    'Hat_rr1.wav': wav(40), 'Hat_rr2.wav': wav(50), 'notes.txt': Buffer.from('x'),
  });
  const bass = folder('bass', {
    'Bass_036_v1.wav': wav(10), 'Bass_036_v2.wav': wav(20), 'Bass_048_v1.wav': wav(30), 'Bass_048_v2.wav': wav(40),
  });
  const priorCard = process.env[MPC_CARD_ROOT_ENV];
  const priorHist = process.env.MCP_MIDI_BACKUP_DIR;
  try {
    process.env[MPC_CARD_ROOT_ENV] = card;
    process.env.MCP_MIDI_BACKUP_DIR = hist;
    registerDevice(MPC_ONE_G2_DESCRIPTOR);
    const run = (extra: Record<string, unknown>) => executeAuthorKit({ port: 'mpc-one-g2', location: 'Expansions/Test Pack', name: 'Kit A', ...extra } as Parameters<typeof executeAuthorKit>[0]);
    const refusal = async (extra: Record<string, unknown>): Promise<string> => {
      try { await run(extra); } catch (e) { return (e as Error).message; }
      return '';
    };
    const kitFile = join(card, 'Expansions', 'Test Pack', 'Kit A.xtd');
    const kitData = join(card, 'Expansions', 'Test Pack', 'Kit A_[TrackData]');

    const dry = await run({ folder: drums, dry_run: true });
    check('author_kit: a dry run reports the kit and writes nothing',
      dry.dry_run && dry.kind === 'drum' && dry.assigned === 3 && dry.samples === 5 && dry.location === 'Expansions/Test Pack/Kit A.xtd' && !existsSync(join(card, 'Expansions', 'Test Pack')),
      JSON.stringify(dry).slice(0, 300));

    const made = await run({ folder: drums });
    check('author_kit: a folder of loose names is a drum kit, one pad per base name', made.ok && !made.dry_run && made.kind === 'drum' && made.assigned === 3 && made.samples === 5, JSON.stringify(made).slice(0, 300));
    check('author_kit: the samples sit beside the track file under their own names',
      existsSync(kitFile) && readdirSync(kitData).sort().join() === 'Hat_rr1.wav,Hat_rr2.wav,Kick_v1.wav,Kick_v2.wav,Snare.WAV' && !existsSync(`${kitFile}.partial`));
    check('author_kit: a copied sample is the source byte for byte', readFileSync(join(kitData, 'Snare.WAV')).equals(readFileSync(join(drums, 'Snare.WAV'))));
    const kit = parseTrackFile(readFileSync(kitFile)).track;
    const padOf = (t: PyObject, n: number): PyObject => (nodeAt(t, 'program.drum.instruments') as PyObject[])[n - 1];
    const layerOf = (t: PyObject, n: number, k: number): PyObject => (nodeAt(padOf(t, n), 'layersv') as PyObject[])[k - 1];
    check('author_kit: pads follow the names in order (Hat, Kick, Snare)',
      [1, 2, 3].map((n) => layerOf(kit, n, 1).sampleName).join() === 'Hat_rr1,Kick_v1,Snare' && layerOf(kit, 4, 1).sampleName === '');
    check('author_kit: _rr takes play in turn, _v layers switch on velocity',
      padOf(kit, 1).zonePlayTime === 0 && layerOf(kit, 1, 2).sampleName === 'Hat_rr2'
      && padOf(kit, 2).zonePlayTime === 1 && layerOf(kit, 2, 1).velocityStart === 0 && layerOf(kit, 2, 1).velocityEnd === 64
      && layerOf(kit, 2, 2).velocityStart === 65 && layerOf(kit, 2, 2).velocityEnd === 127,
      `${padOf(kit, 1).zonePlayTime} ${layerOf(kit, 2, 1).velocityEnd} ${layerOf(kit, 2, 2).velocityStart}`);
    check('author_kit: a layer ends on its last frame, read past a chunk ahead of the audio, and names the real file',
      nodeAt(layerOf(kit, 3, 1), 'sliceInfo.End') === 299 && layerOf(kit, 3, 1).sampleFile === 'Snare.WAV' && nodeAt(layerOf(kit, 2, 2), 'sliceInfo.End') === 199,
      `${String(nodeAt(layerOf(kit, 3, 1), 'sliceInfo.End'))} ${String(layerOf(kit, 3, 1).sampleFile)}`);

    const again = await refusal({ folder: drums });
    check('author_kit: an existing kit is refused without confirm_overwrite', /already exists/.test(again) && /confirm_overwrite/.test(again), again.slice(0, 160));

    const picked = await run({
      folder: drums, confirm_overwrite: true,
      pads: [{ wave: 'Kick', role: 'kick' }, 'empty', { wave: 'Hat_rr1.wav', mute_group: 1, voice: 'mono', note: 42 }],
    });
    const kit2 = parseTrackFile(readFileSync(kitFile)).track;
    check('author_kit: an overwrite copies the old kit to the backup folder first',
      picked.backed_up !== undefined && existsSync(join(picked.backed_up, 'Kit A.xtd')) && readdirSync(join(picked.backed_up, 'Kit A_[TrackData]')).length === 5
      && readdirSync(kitData).sort().join() === 'Hat_rr1.wav,Hat_rr2.wav,Kick_v1.wav,Kick_v2.wav', String(picked.backed_up));
    check('author_kit: pads asked for by name land in the order asked, with their settings',
      layerOf(kit2, 1, 1).sampleName === 'Kick_v1' && layerOf(kit2, 2, 1).sampleName === '' && layerOf(kit2, 3, 2).sampleName === 'Hat_rr2'
      && padOf(kit2, 3).whichMuteGroup === 1 && padOf(kit2, 3).monophonic === true
      && nodeAt(kit2, 'program.padNoteMap.noteForPad.value2') === 42
      && nodeAt(kit2, 'program.programPads.pads.value0') === padColour('kick'),
      `${String(padOf(kit2, 3).whichMuteGroup)} ${String(nodeAt(kit2, 'program.padNoteMap.noteForPad.value2'))}`);
    check('author_kit: a sample no pad asks for is reported', (picked.skipped ?? []).some((x) => x.startsWith('Snare')), JSON.stringify(picked.skipped));

    const keys = await run({ folder: bass, name: 'Bass' });
    const kg = parseTrackFile(readFileSync(join(card, 'Expansions', 'Test Pack', 'Bass.xty'))).track;
    check('author_kit: a folder named <prefix>_<nnn>_v<k> is a keygroup', keys.kind === 'keygroup' && keys.assigned === 2 && keys.samples === 4 && /velocity layers/.test(keys.info), keys.info);
    check('author_kit: the keygroup file holds both notes', nodeAt(kg, 'program.keygroup.numKeygroups') === 2);
    const relOf = (file: string): number => envSeconds((nodeAt(parseTrackFile(readFileSync(join(card, ...file.split('/')))).track, 'program.keygroup.synthSection.ampEnvelope.Release.value0') as PyFloat).value);
    check('author_kit: a keygroup named Bass takes the stock bass release', /release 0\.09 s \(median of Akai\'s 39 stock Bass keygroups, rounded\)/.test(keys.info) && Math.abs(relOf('Expansions/Test Pack/Bass.xty') - 0.09) < 0.001, `${keys.info} / ${relOf('Expansions/Test Pack/Bass.xty')}`);
    const longKeys = await run({ folder: bass, name: 'Bass Long', release: 2 });
    {
      const { stockRelease } = await import('@mcp-midi-control/akai-mpc/codec/keygroupFamily.js');
      const of = (n: string): string => `${stockRelease(n).release}|${stockRelease(n).family ?? '-'}`;
      check('stock release: Akai\'s Family-Name prefix decides', of('Keys-Grand Piano') === '0.1|keys' && of('Pad-Warm Strings') === '0.65|pad' && of('String-Bass Section') === '0.15|string');
      check('stock release: a family word in the name is enough', of('Noire Felt Piano') === '0.1|keys' && of('KFL2 Strings Ensemble') === '0.15|string' && of('MODO Bass') === '0.09|bass');
      check('stock release: an instrument Akai ships none of takes the nearest family and says so',
        of('Mallet Flux Marimba') === '0.4|pluck' && /nearest stock family to "mallet"/.test(stockRelease('Mallet Flux Marimba').basis) && of('Choir Aahs') === '0.65|pad');
      check('stock release: a name with no family takes the median of all stock keygroups', of('MCP Keys Tool Test') === '0.1|keys' && of('Test Tones') === '0.1|-');
    }
    check('author_kit: release is taken in seconds', /release 2 s \(as asked\)/.test(longKeys.info) && Math.abs(relOf('Expansions/Test Pack/Bass Long.xty') - 2) < 0.001, longKeys.info);

    for (const [what, extra, want] of [
      ['a number as the location', { folder: drums, location: 3 }, /folder on the card/],
      ['no folder', { pads: ['Kick'] }, /folder/],
      ['a wave index', { folder: drums, name: 'B', pads: [2] }, /file name/],
      ['a location outside the volume', { folder: drums, location: 'Expansions/../../x' }, /not a folder path/],
      ['a name no file has', { folder: drums, name: 'B', pads: ['Tom'] }, /no sample is named "Tom".*Hat, Kick, Snare/],
      ['a per-pad level', { folder: drums, name: 'B', pads: [{ wave: 'Kick', level: 90 }] }, /level is not set from here/],
      ['a release on a drum kit', { folder: drums, name: 'B', release: 1 }, /release applies to a keygroup/],
      ['an unknown role', { folder: drums, name: 'B', pads: [{ wave: 'Kick', role: 'boom' }] }, /role 'boom'/],
      ['a folder with no WAVs', { folder: join(card, 'Projects'), name: 'B' }, /no \.wav files/],
    ] as const) {
      const msg = await refusal(extra);
      check(`author_kit: ${what} is refused`, want.test(msg), msg.slice(0, 200));
    }
    check('author_kit: a refused kit left nothing on the card', !existsSync(join(card, 'Expansions', 'Test Pack', 'B.xtd')) && !existsSync(join(card, 'Expansions', 'Test Pack', 'B_[TrackData]')));
  } finally {
    if (priorCard === undefined) delete process.env[MPC_CARD_ROOT_ENV]; else process.env[MPC_CARD_ROOT_ENV] = priorCard;
    if (priorHist === undefined) delete process.env.MCP_MIDI_BACKUP_DIR; else process.env.MCP_MIDI_BACKUP_DIR = priorHist;
    for (const d of [card, src, hist]) rmSync(d, { recursive: true, force: true });
  }
}


// ── The card over the network: same kit and project code, staged then sent ──
{
  const { destination } = await import('@mcp-midi-control/akai-mpc/storage/kitAuthor.js');
  const { writeTar } = await import('@mcp-midi-control/akai-mpc/storage/tarStream.js');
  const { isNetRoot, netAuthorKit, netCardLabel, netFetch, netProjects, resolveNetCard } = await import('@mcp-midi-control/akai-mpc/storage/netCard.js');
  type RemoteCard = import('@mcp-midi-control/akai-mpc/storage/netCard.js').RemoteCard;
  const { spawnSync } = await import('node:child_process');
  const { createWriteStream, copyFileSync, statSync } = await import('node:fs');
  const { dirname, parse } = await import('node:path');

  let inside = '';
  try { inside = destination(parse(process.cwd()).root, 'Projects/_Tests').rel; } catch (e) { inside = (e as Error).message; }
  check('kit destination: a drive root holds its own folders', inside === 'Projects/_Tests', inside);

  const cfg = resolveNetCard({ MCP_MPC_SSH: '10.0.0.5', MCP_MPC_SSH_OPTS: 'HostKeyAlias=mpc; UserKnownHostsFile=C:/k' });
  check('net card: a bare address means root, options split on ;',
    cfg?.target === 'root@10.0.0.5' && cfg.card === '/media/MPCSD' && cfg.options.join('|') === 'HostKeyAlias=mpc|UserKnownHostsFile=C:/k', JSON.stringify(cfg));
  check('net card: unset means no network card', resolveNetCard({}) === undefined);
  check('net card: its root is told apart from a drive', cfg !== undefined && isNetRoot(netCardLabel(cfg)) && !isNetRoot('D:\\') && netCardLabel(cfg) === 'ssh://root@10.0.0.5/media/MPCSD');


  // Drum kit leveling: the reading, and the plan against the numbers the bounced library was leveled to.
  {
    const { loudestWindow, hitLevel, planDrumLevel, DRUM_TARGET } = await import('@mcp-midi-control/akai-mpc/codec/drumLevel.js');
    const tone = (amp: number, seconds: number): Float64Array => Float64Array.from({ length: Math.round(48000 * seconds) }, (_x, i) => amp * Math.sin((2 * Math.PI * 997 * i) / 48000));
    const full = loudestWindow([tone(1, 1), tone(1, 1)], 48000);
    check('drum level: a full-scale 997 Hz tone on both sides reads 0 LUFS', Math.abs(full) < 0.05, String(full));
    const short = loudestWindow([tone(1, 0.1), tone(1, 0.1)], 48000);
    check('drum level: a hit half the window long reads 3 dB under', Math.abs(short - (full - 3.01)) < 0.1, String(short));
    const a = { audio: [tone(0.5, 0.5), tone(0.5, 0.5)] as [Float64Array, Float64Array], rate: 48000, gain: 1 };
    const both = hitLevel([a, a], true);
    const turn = hitLevel([a, { ...a, gain: 0.5 }], false);
    check('drum level: layers that sound together add, takes played in turn average', Math.abs(both.level - (full - 0.0)) < 0.1 && Math.abs(both.peakDb) < 0.01
      && Math.abs(turn.level - (full - 6.02 + 10 * Math.log10((1 + 0.25) / 2))) < 0.1 && Math.abs(turn.peakDb + 6.02) < 0.01, JSON.stringify([both, turn]));
    let mixed = '';
    try { hitLevel([a, { ...a, rate: 44100 }], true); } catch (e) { mixed = (e as Error).message; }
    check('drum level: layers at different rates are refused', /different sample rates/.test(mixed), mixed);

    const plain = planDrumLevel([1, 2, 3, 4, 5].map((pad) => ({ pad, level: -20 + pad, peakDb: -12 })));
    check('drum level: a kit with no roles puts its loudest pads on the standard with program volume alone',
      plain.method === 'loudest pads' && plain.targetLufs === DRUM_TARGET.kit && Math.abs(plain.before - -15.4) < 1e-9 && Math.abs(plain.after - DRUM_TARGET.kit) < 0.001
      && plain.padVolumes.size === 0 && Math.abs(plain.volume - 0.707946 * 10 ** (3.08 / 40)) < 1e-6, JSON.stringify({ ...plain, padVolumes: [...plain.padVolumes] }));
    const kit = planDrumLevel([
      { pad: 1, role: 'kick', level: -8, peakDb: -3 }, { pad: 2, role: 'snare', level: -12, peakDb: -4 },
      { pad: 3, role: 'hat', level: -9, peakDb: -6 }, { pad: 4, role: 'clap', level: -2, peakDb: -1 },
    ]);
    // The hat sits 1 dB under the kick; Akai's middle half ends 8.5 under, so it comes down to 5.5 under. The clap is left.
    check('drum level: a kick and snare kit is read by them, and a role far outside Akai\'s range comes back to its edge',
      kit.method === 'kick and snare' && Math.abs(kit.before - -10) < 1e-9 && Math.abs(kit.gainDb - (DRUM_TARGET.core + 10)) < 1e-9 && Math.abs(kit.after - DRUM_TARGET.core) < 0.001
      && [...kit.roleMoves].length === 1 && Math.abs(kit.roleMoves.get(3)! - -4.5075) < 1e-9 && kit.padVolumes.size === 1
      && Math.abs(kit.padVolumes.get(3)! - 0.707946 * 10 ** (-4.5075 / 40)) < 1e-6, JSON.stringify({ ...kit, padVolumes: [...kit.padVolumes], roleMoves: [...kit.roleMoves] }));
    const hot = planDrumLevel([{ pad: 1, level: -30, peakDb: -2 }, { pad: 2, level: -31, peakDb: -9 }]);
    check('drum level: a quiet kit whose hits are already near full scale stops short of clipping', Math.abs(hot.gainDb - 1.9) < 1e-9 && hot.heldBackDb > 15 && hot.padVolumes.size === 0, JSON.stringify({ ...hot, padVolumes: [...hot.padVolumes] }));
    const perc = planDrumLevel([{ pad: 1, role: 'perc', level: -12.2, peakDb: -6 }]);
    check('drum level: a kit within half a dB is left alone; percussion has its own standard', perc.gainDb === 0 && perc.volume === 0.707946 && perc.targetLufs === DRUM_TARGET.percussion, JSON.stringify(perc.gainDb));
    let silent = '';
    try { planDrumLevel([{ pad: 1, level: -Infinity, peakDb: -Infinity }]); } catch (e) { silent = (e as Error).message; }
    check('drum level: a silent kit is refused', /no pad makes a sound/.test(silent), silent);
  }

  // Finding the unit: the announcement a One G2 (3.10.1) sent on 2026-11-29, identifiers replaced.
  {
    const { buildQuery, parseAnswer, isMpc } = await import('@mcp-midi-control/akai-mpc/storage/netDiscover.js');
    const { pickMpc } = await import('@mcp-midi-control/akai-mpc/storage/netCard.js');
    const answer = Buffer.from('0000840000010001000000030f5f696e6d757369632d646576696365045f746370056c6f63616c00000c8001c00c000c00010000000a00333030322d30302d30302d30302d30302d30312d303030312d4d50432d4f6e652d2d30313233343536373839616263646566c00cc038002100010000000a001000000000c738076d70632d6f6e65c021c038001000010000000a00f6346465766963652d70726f647563742d677569643d3031303230333034453830393030303035333444303030304445434146424144356465766963652d696e7374616e63652d677569643d30303030303030303030303030303030303130303030303030303032303030312a6465766963652d696e7374616e63652d6c6f636174696f6e3d30323a30303a30303a30303a30303a30311a6465766963652d696e7374616e63652d696e6465783d30303031256465766963652d6e616d653d4d5043204f6e652020303132333435363738396162636465661e6465766963652d70726f647563742d69643d4e6574776f726b204d494449c07d000100010000000a0004c0a80128', 'hex');
    const units = parseAnswer(answer, '10.9.9.9');
    check('find: the announcement gives name, host, address and hardware address',
      JSON.stringify(units) === JSON.stringify([{ name: 'MPC One  0123456789abcdef', host: 'mpc-one.local', address: '192.168.1.40', hardware: '02:00:00:00:00:01' }]), JSON.stringify(units));
    check('find: the question asks for the inMusic service by unicast',
      buildQuery().toString('hex') === '0000000000010000000000000f5f696e6d757369632d646576696365045f746370056c6f63616c00000c8001', buildQuery().toString('hex'));
    let cut = 0;
    for (let n = 0; n < answer.length; n++) cut += parseAnswer(answer.subarray(0, n), '10.9.9.9').length;
    check('find: a cut-off or empty answer describes no unit and does not throw', cut === 0 && parseAnswer(Buffer.alloc(0), 'x').length === 0, String(cut));
    const other = { name: 'Prime 4', address: '10.0.0.7' };
    check('find: one MPC among other gear is picked', units.every(isMpc) && !isMpc(other) && pickMpc([other, ...units]).address === '192.168.1.40');
    let none = ''; let two = '';
    try { pickMpc([other]); } catch (e) { none = (e as Error).message; }
    try { pickMpc([...units, { name: 'MPC Live II  ffff', host: 'mpc-live-ii.local', address: '10.0.0.8' }]); } catch (e) { two = (e as Error).message; }
    check('find: no MPC, or two, is refused with what to do', /No MPC announced itself/.test(none) && /2 MPCs announced themselves/.test(two) && /mpc-live-ii\.local/.test(two) && /MCP_MPC_SSH/.test(two), none + ' | ' + two);
    const auto = resolveNetCard({ MCP_MPC_SSH: 'Auto' });
    check('net card: auto means find the unit; an address does not', auto?.find === true && auto.target === 'root@Auto' && cfg?.find === false, JSON.stringify(auto));
  }

  const work = mkdtempSync(join(tmpdir(), 'mpc-net-'));
  try {
    // tar: what goes up the wire is an archive the system tar reads back byte for byte.
    const longName = `deep/${'n'.repeat(120)}/Sample With Spaces [1].wav`;
    const a = join(work, 'a.bin'), b = join(work, 'b.bin');
    writeFileSync(a, Buffer.from(Array.from({ length: 1000 }, (_x, i) => i % 251)));
    writeFileSync(b, Buffer.alloc(512, 7));
    const tarDir = join(work, 'tar');
    mkdirSync(tarDir);
    await writeTar(createWriteStream(join(tarDir, 'out.tar')), [{ name: 'x/a.bin', from: a }, { name: longName, from: b }]);
    const un = spawnSync('tar', ['-xf', 'out.tar'], { cwd: tarDir });
    check('tar: the system tar extracts the archive', un.status === 0, un.stderr?.toString());
    check('tar: a short path and a 150-character path both come back byte for byte',
      existsSync(join(tarDir, 'x', 'a.bin')) && readFileSync(join(tarDir, 'x', 'a.bin')).equals(readFileSync(a))
      && existsSync(join(tarDir, ...longName.split('/'))) && readFileSync(join(tarDir, ...longName.split('/'))).equals(readFileSync(b)));

    // A folder standing in for the unit: the RemoteCard contract with no network.
    const unit = join(work, 'unit');
    const puts: { rels: string[]; remove: string[] }[] = [];
    const abs = (rel: string): string => join(unit, ...rel.split('/'));
    const remote: RemoteCard = {
      label: 'ssh://root@test/media/MPCSD',
      async find(under, opts) {
        const dirs: string[] = [], files: string[] = [];
        const walk = (rel: string, depth: number): void => {
          let names: string[];
          try { names = readdirSync(abs(rel)).sort(); } catch { return; }
          for (const n of names) {
            const next = `${rel}/${n}`;
            if (statSync(abs(next)).isDirectory()) { dirs.push(next); if (depth < opts.depth) walk(next, depth + 1); }
            else if (opts.suffix === undefined || n.toLowerCase().endsWith(opts.suffix)) files.push(next);
          }
        };
        walk(under, 1);
        return { dirs, files };
      },
      async read(rel) { return readFileSync(abs(rel)); },
      async sha256(rels) { return rels.map((r) => createHash('sha256').update(readFileSync(abs(r))).digest('hex')); },
      async put(files, opts) {
        puts.push({ rels: files.map((f) => f.rel), remove: [...(opts?.remove ?? [])] });
        for (const r of opts?.remove ?? []) rmSync(abs(r), { recursive: true, force: true });
        for (const f of files) { mkdirSync(dirname(abs(f.rel)), { recursive: true }); copyFileSync(f.from, abs(f.rel)); }
      },
    };
    const xpj = (name: string): void => { mkdirSync(dirname(abs(name)), { recursive: true }); writeFileSync(abs(name), `project ${name}`); };
    xpj('Projects/Loose.xpj');
    xpj('Projects/Songs/Song A/Song A.xpj');
    xpj('Projects/_Tests/One.xpj');
    xpj('Projects/_Tests/Two.xpj');
    xpj('Projects/_Tests/Nested/Nested.xpj');
    mkdirSync(abs('Projects/Songs/Song A/Song A_[ProjectData]'), { recursive: true });
    mkdirSync(abs('Expansions'), { recursive: true });
    const mirror = join(work, 'mirror');
    mkdirSync(mirror);
    const overNet = (await netProjects(remote, mirror)).map((p) => `${p.location}|${p.file}`);
    const onDisk = listCardProjects(unit).map((p) => `${p.location}|${p.file}`);
    check('net card: the project list is the one a mounted card gives', overNet.length === 5 && overNet.join('\n') === onDisk.join('\n'), overNet.join(' ; '));
    const got = await netFetch(remote, mirror, 'Projects/_Tests/One.xpj');
    check('net card: a fetched project file lands in the staging folder, checked', readFileSync(got.path).toString() === 'project Projects/_Tests/One.xpj' && got.sha256.length === 64);

    const wav = (frames: number): Buffer => {
      const data = Buffer.alloc(frames * 2, 1);
      const h = Buffer.alloc(44);
      h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
      h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(44100, 24); h.writeUInt32LE(88200, 28);
      h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
      return Buffer.concat([h, data]);
    };
    const src = join(work, 'src');
    mkdirSync(src);
    for (const [n, f] of [['Kick_v1', 100], ['Kick_v2', 200], ['Snare', 300]] as const) writeFileSync(join(src, `${n}.wav`), wav(f));
    const hist = join(work, 'hist');
    const req = { location: 'Projects/_Tests', name: 'Net Kit', folder: src, backupRoot: hist };

    const dry = await netAuthorKit(remote, mirror, { ...req, dryRun: true });
    check('net kit: a dry run sends nothing', dry.dryRun && puts.length === 0 && !existsSync(abs('Projects/_Tests/Net Kit.xtd')));
    const made = await netAuthorKit(remote, mirror, req);
    const sent = puts[0]?.rels ?? [];
    check('net kit: the kit arrives on the unit', made.file === 'Projects/_Tests/Net Kit.xtd' && existsSync(abs(made.file))
      && readFileSync(abs('Projects/_Tests/Net Kit_[TrackData]/Kick_v2.wav')).equals(wav(200)), JSON.stringify(sent));
    check('net kit: samples go first and the track file last', sent.length === 4 && sent[3] === made.file && sent.slice(0, 3).every((r) => r.includes('_[TrackData]/')), JSON.stringify(sent));
    check('net kit: the track file on the unit is a track file', parseTrackFile(readFileSync(abs(made.file))) !== undefined);
    check('net kit: nothing is left in the staging folder', !existsSync(join(mirror, 'Projects', '_Tests', 'Net Kit.xtd')) && !existsSync(join(mirror, 'Projects', '_Tests', 'Net Kit_[TrackData]')));

    let refused = '';
    try { await netAuthorKit(remote, mirror, req); } catch (e) { refused = (e as Error).message; }
    check('net kit: a taken name is refused before anything moves', /already exists/.test(refused) && puts.length === 1, refused);

    writeFileSync(join(src, 'Snare.wav'), wav(999));
    const again = await netAuthorKit(remote, mirror, { ...req, confirmOverwrite: true });
    const kept = again.backedUp ?? '';
    check('net kit: replacing copies the old kit to the backup folder first',
      kept !== '' && existsSync(join(kept, 'Net Kit.xtd')) && readFileSync(join(kept, 'Net Kit_[TrackData]', 'Snare.wav')).equals(wav(300)), kept);
    check('net kit: replacing sends only the samples that changed, and removes the old track file in the same step',
      puts[1]?.remove.join('|') === 'Projects/_Tests/Net Kit.xtd'
      && puts[1].rels.join('|') === 'Projects/_Tests/Net Kit_[TrackData]/Snare.wav|Projects/_Tests/Net Kit.xtd' && again.samplesKept === 2
      && readFileSync(abs('Projects/_Tests/Net Kit_[TrackData]/Snare.wav')).equals(wav(999))
      && readFileSync(abs('Projects/_Tests/Net Kit_[TrackData]/Kick_v1.wav')).equals(wav(100)), JSON.stringify(puts[1]));
    check('net kit: the backup holds the samples that were not fetched too', readFileSync(join(kept, 'Net Kit_[TrackData]', 'Kick_v2.wav')).equals(wav(200)));

    // A kit rewritten from a folder that lost a sample: the sample it no longer uses leaves the unit.
    rmSync(join(src, 'Snare.wav'));
    const fewer = await netAuthorKit(remote, mirror, { ...req, confirmOverwrite: true });
    check('net kit: a sample the new kit does not use is deleted from the unit, and nothing else is sent but the track file',
      puts[2]?.rels.join('|') === 'Projects/_Tests/Net Kit.xtd'
      && puts[2].remove.join('|') === 'Projects/_Tests/Net Kit.xtd|Projects/_Tests/Net Kit_[TrackData]/Snare.wav'
      && !existsSync(abs('Projects/_Tests/Net Kit_[TrackData]/Snare.wav')) && fewer.samplesKept === 2
      && readFileSync(join(fewer.backedUp ?? '', 'Net Kit_[TrackData]', 'Snare.wav')).equals(wav(999)), JSON.stringify(puts[2]));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ── Keygroup leveling: one loudness standard, measured from the kit's own samples ──
{
  const { chooseNotes, planLevel, renderPhrase, headSeconds, LEVEL_RATE, VOLUME_UNITY } = await import('@mcp-midi-control/akai-mpc/codec/keygroupLevel.js');
  const { readWavHead } = await import('@mcp-midi-control/akai-mpc/codec/wavAudio.js');
  const { levelClass } = await import('@mcp-midi-control/akai-mpc/codec/keygroupFamily.js');
  const { authorMpcKit } = await import('@mcp-midi-control/akai-mpc/storage/kitAuthor.js');

  const span = (lo: number, hi: number): number[] => Array.from({ length: hi - lo + 1 }, (_x, i) => lo + i);
  check('level: the phrase is the C major triad nearest middle C that the program maps whole',
    chooseNotes(span(36, 96), 'harmonic').join() === '60,64,67' && chooseNotes(span(72, 96), 'harmonic').join() === '72,76,79' && chooseNotes(span(24, 50), 'harmonic').join() === '36,40,43');
  check('level: a bass is measured on C2, or the mapped C nearest it', chooseNotes(span(24, 60), 'bass').join() === '36' && chooseNotes(span(40, 60), 'bass').join() === '48');
  check('level: with no C that fits, the mapped note nearest the target', chooseNotes([61, 62], 'harmonic').join() === '61' && chooseNotes([37, 38], 'bass').join() === '37');
  check('level: a name decides bass or harmonic, and a piano gets the piano velocity response',
    JSON.stringify(levelClass('Bass-Sub')) === '{"role":"bass","piano":false}' && JSON.stringify(levelClass('Noire Felt Piano')) === '{"role":"harmonic","piano":true}'
    && JSON.stringify(levelClass('Pad-Warm')) === '{"role":"harmonic","piano":false}');

  const work = mkdtempSync(join(tmpdir(), 'mpc-level-'));
  try {
    const tone = (hz: number, amp: number, seconds: number, rate: number): number[] =>
      Array.from({ length: Math.floor(seconds * rate) }, (_x, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));
    const header = (format: number, channels: number, rate: number, bits: number, dataBytes: number): Buffer => {
      const h = Buffer.alloc(44);
      h.write('RIFF', 0); h.writeUInt32LE(36 + dataBytes, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
      h.writeUInt16LE(format, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * channels * bits / 8, 28);
      h.writeUInt16LE(channels * bits / 8, 32); h.writeUInt16LE(bits, 34); h.write('data', 36); h.writeUInt32LE(dataBytes, 40);
      return h;
    };
    const pcm16 = (x: number[], rate = 44100): Buffer => {
      const d = Buffer.alloc(x.length * 2);
      x.forEach((v, i) => d.writeInt16LE(Math.round(v * 32767), i * 2));
      return Buffer.concat([header(1, 1, rate, 16, d.length), d]);
    };
    const pcm24stereo = (x: number[]): Buffer => {
      const d = Buffer.alloc(x.length * 6);
      x.forEach((v, i) => { d.writeIntLE(Math.round(v * 8388607), i * 6, 3); d.writeIntLE(Math.round(-v * 8388607), i * 6 + 3, 3); });
      return Buffer.concat([header(1, 2, 44100, 24, d.length), d]);
    };
    const float32 = (x: number[]): Buffer => {
      const d = Buffer.alloc(x.length * 4);
      x.forEach((v, i) => d.writeFloatLE(v, i * 4));
      return Buffer.concat([header(3, 1, 44100, 32, d.length), d]);
    };
    const rms = (a: Float64Array): number => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
    const x = tone(440, 0.5, 0.5, 44100);
    writeFileSync(join(work, 'a16.wav'), pcm16(x));
    writeFileSync(join(work, 'a24.wav'), pcm24stereo(x));
    writeFileSync(join(work, 'af.wav'), float32(x));
    writeFileSync(join(work, 'a48.wav'), pcm16(tone(440, 0.5, 0.5, 48000), 48000));
    const want = 0.5 / Math.SQRT2;
    const h16 = readWavHead(join(work, 'a16.wav'), 2, 44100), h24 = readWavHead(join(work, 'a24.wav'), 2, 44100);
    const hf = readWavHead(join(work, 'af.wav'), 2, 44100), h48 = readWavHead(join(work, 'a48.wav'), 2, 44100);
    check('wav audio: 16-bit, 24-bit and float files decode to the same level', [h16, h24, hf].every((h) => Math.abs(rms(h[0]) - want) < 1e-3), [h16, h24, hf].map((h) => rms(h[0])).join(' '));
    check('wav audio: mono plays on both sides, stereo keeps its sides', h16[1][100] === h16[0][100] && Math.abs(h24[1][100] + h24[0][100]) < 1e-6);
    check('wav audio: a 48 kHz file comes back at the asked rate and level', Math.abs(h48[0].length - 22050) <= 1 && Math.abs(rms(h48[0]) - want) < 2e-3, `${h48[0].length} ${rms(h48[0])}`);
    check('wav audio: only the asked span is read', readWavHead(join(work, 'a16.wav'), 0.1, 44100)[0].length === 4410);

    // A keygroup of loud sines: author_kit levels it and writes what it chose.
    const src = join(work, 'src');
    mkdirSync(src);
    for (const midi of [48, 60, 72]) {
      const hz = 440 * 2 ** ((midi - 69) / 12);
      writeFileSync(join(src, `Tone_${String(midi).padStart(3, '0')}_v1.wav`), pcm16(tone(hz, 0.25, 2, 44100)));
      writeFileSync(join(src, `Tone_${String(midi).padStart(3, '0')}_v2.wav`), pcm16(tone(hz, 0.9, 2, 44100)));
    }
    const card = join(work, 'card');
    mkdirSync(card);
    const made = await authorMpcKit({ root: card, location: 'Expansions/L', name: 'Keys-Level Test', folder: src, backupRoot: join(work, 'hist') });
    const track = parseTrackFile(readFileSync(join(card, 'Expansions', 'L', 'Keys-Level Test.xty'))).track;
    const lv = made.level;
    check('level: a keygroup lands on the harmonic standard', lv !== undefined && !lv.capped && Math.abs(lv.v100 + 27.5) < 0.01 && lv.notes.join() === '60,64,67', JSON.stringify(lv));
    check('level: velocity 64 is put 6 dB under velocity 100, as near as sensitivity allows', lv !== undefined && lv.velocitySensitivity >= 0 && lv.velocitySensitivity <= 1 && Math.abs((lv.v100 - lv.v64) - 6) < 6, JSON.stringify(lv));
    check('level: the file holds the chosen volume and velocity sensitivity, on the program and every keygroup',
      lv !== undefined
      && Math.abs((nodeAt(track, 'program.mixable.volume') as PyFloat).value - lv.volume) < 1e-6
      && Math.abs((nodeAt(track, 'program.keygroup.synthSection.velocitySensitivity') as PyFloat).value - lv.velocitySensitivity) < 1e-6
      && (nodeAt(track, 'program.drum.instruments') as PyObject[]).slice(0, 3).every((ins) => Math.abs((nodeAt(ins, 'synthSection.velocitySensitivity') as PyFloat).value - lv.velocitySensitivity) < 1e-6));
    const quiet = await authorMpcKit({ root: card, location: 'Expansions/L', name: 'Keys-Level Test', folder: src, backupRoot: join(work, 'hist'), dryRun: true, confirmOverwrite: true });
    check('level: the same samples level the same way every time', JSON.stringify(quiet.level) === JSON.stringify(lv));
    const bass = await authorMpcKit({ root: card, location: 'Expansions/L', name: 'Bass-Level Test', folder: src, backupRoot: join(work, 'hist'), dryRun: true });
    check('level: a bass is leveled on one C against the bass standard', bass.level?.role === 'bass' && bass.level.notes.join() === '48' && Math.abs(bass.level.v100 + 17.5) < 0.01, JSON.stringify(bass.level));

    // Velocity layers and round-robin takes together: velocity layers win (a cycling keygroup ignores velocity bands on the unit).
    const both = join(work, 'both');
    mkdirSync(both);
    for (const [v, rr, amp] of [[1, 1, 0.2], [1, 2, 0.2], [2, 1, 0.8], [2, 2, 0.8]] as const) writeFileSync(join(both, `Both_060_v${v}_rr${rr}.wav`), pcm16(tone(261.63, amp, 2, 44100)));
    const bothKit = await authorMpcKit({ root: card, location: 'Expansions/L', name: 'Keys-Both', folder: both, backupRoot: join(work, 'hist'), dryRun: true });
    check('level: a set with velocity layers and takes is laid out by velocity, and the unused takes are named', bothKit.mode === 'velocity' && bothKit.samples === 2 && bothKit.skipped.length === 2, JSON.stringify([bothKit.mode, bothKit.samples, bothKit.skipped]));

    // Octave check: samples that sound whole octaves from their file numbers are reported, never moved.
    {
      const { octaveGap, soundingNote } = await import('@mcp-midi-control/akai-mpc/codec/samplePitch.js');
      const sine = (midi: number): Float64Array => Float64Array.from(tone(440 * 2 ** ((midi - 69) / 12), 0.5, 1, 44100));
      let seed = 12345;
      const hiss = Float64Array.from({ length: 44100 }, () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 - 0.5; });
      const read = [28, 60, 96].map((m) => soundingNote(sine(m), 44100) ?? NaN);
      check('pitch: a tone reads as its own note, low, middle and high', read.every((r, i) => Math.abs(r - [28, 60, 96][i]) < 0.1), read.join(' '));
      check('pitch: silence and noise give no reading', soundingNote(new Float64Array(44100), 44100) === undefined
        && soundingNote(hiss, 44100) === undefined);
      const at = (d: number[]): { named: number; sounding: number }[] => d.map((x, i) => ({ named: 40 + i, sounding: 40 + i + x }));
      check('pitch: most readings an octave low is an octave gap, one stray reading allowed', octaveGap(at([-12, -11.9, -12.1, -12, 0])) === -1 && octaveGap(at([24.2, 24.3, 24.1])) === 2);
      check('pitch: at pitch, too few readings, or no steady answer is no gap',
        octaveGap(at([0, 0.1, -0.1])) === undefined && octaveGap(at([-12, -12])) === undefined && octaveGap(at([-12, 0, -12, 0, -12])) === undefined && octaveGap(at([-7, -7, -7])) === undefined);
      const low = join(work, 'low');
      mkdirSync(low);
      for (const midi of [40, 52, 64]) writeFileSync(join(low, `Low_${String(midi).padStart(3, '0')}_v1.wav`), pcm16(tone(440 * 2 ** ((midi - 12 - 69) / 12), 0.5, 2, 44100)));
      const flagged = await authorMpcKit({ root: card, location: 'Expansions/L', name: 'Bass-Octave Test', folder: low, backupRoot: join(work, 'hist'), dryRun: true });
      check('pitch: a kit whose samples sound an octave under their numbers says so, with an example',
        JSON.stringify(flagged.pitchGap) === '{"octaves":-1,"named":40,"sounding":28}', JSON.stringify(flagged.pitchGap));
      check('pitch: a kit at pitch says nothing', made.pitchGap === undefined);
    }

    // The render the plan rests on: unity volume, one layer, is the sample itself.
    const one = { mixable: { volume: VOLUME_UNITY }, keygroup: { numKeygroups: 1 }, drum: { instruments: [{ lowNote: 0, highNote: 127, zonePlayTime: 1, mixable: { volume: VOLUME_UNITY },
      layersv: [{ sampleName: 'a', sampleFile: 'a.wav', velocityStart: 0, velocityEnd: 127, volume: { gainCoefficient: 1 } }] }] } };
    const phrase = renderPhrase(one, () => h16, [60], 100);
    check('level: the phrase strikes once a bar for two bars at the sample\'s own level', phrase[0].length === 4 * LEVEL_RATE && Math.abs(phrase[0][100] - h16[0][100]) < 1e-12
      && Math.abs(phrase[0][2 * LEVEL_RATE + 100] - h16[0][100]) < 1e-12 && phrase[0][LEVEL_RATE] === 0);
    const hot = renderPhrase({ ...one, drum: { instruments: [{ ...one.drum.instruments[0], mixable: { volume: 1 } }] } }, () => h16, [60], 100);
    check('level: keygroup volume follows the volume law (1.0 is +6 dB over 0.707946)', Math.abs(hot[0][100] / h16[0][100] - (1 / VOLUME_UNITY) ** 2) < 1e-9);
    // Pitch: a layer rooted on C3 (stored root 61) plays an octave up at double speed, for half as long.
    const rooted = { ...one, drum: { instruments: [{ ...one.drum.instruments[0], layersv: [{ ...one.drum.instruments[0].layersv[0], rootNote: 61 }] }] } };
    const up = renderPhrase(rooted, () => h16, [72], 100);
    const home = renderPhrase(rooted, () => h16, [60], 100);
    check('level: a sample plays at the speed that moves it from its root to the note',
      Math.abs(home[0][100] - h16[0][100]) < 1e-12 && Math.abs(up[0][100] - h16[0][200]) < 1e-12
      && up[0][Math.floor(h16[0].length / 2) + 10] === 0 && home[0][Math.floor(h16[0].length / 2) + 10] !== 0);
    check('level: the sample read covers the fastest note a keygroup plays, to a 4x limit',
      Math.abs(headSeconds(one) - 1.76) < 1e-9 && Math.abs(headSeconds({ ...rooted, drum: { instruments: [{ ...rooted.drum.instruments[0], highNote: 72 }] } }) - 3.52) < 1e-9
      && Math.abs(headSeconds(rooted) - 7.04) < 1e-9);
    // A triad from one sample is three pitches, not one sample three times in phase (+9.5 dB).
    const lone = planLevel({ ...rooted, drum: { instruments: [{ ...rooted.drum.instruments[0], lowNote: 60, highNote: 60 }] } }, () => h16, { role: 'harmonic', velocityDropDb: 6 });
    const triad = planLevel({ ...rooted, drum: { instruments: [{ ...rooted.drum.instruments[0], lowNote: 60, highNote: 67 }] } }, () => h16, { role: 'harmonic', velocityDropDb: 6 });
    check('level: notes that share a sample are rendered at their own pitches, so they do not sum in phase',
      triad.notes.join() === '60,64,67' && lone.gainDb - triad.gainDb > 2 && lone.gainDb - triad.gainDb < 7, `${lone.gainDb - triad.gainDb}`);
    const silent = planLevelRefuses(() => planLevel(one,() => [new Float64Array(4410), new Float64Array(4410)], { role: 'harmonic', velocityDropDb: 6 }));
    check('level: a silent phrase is refused, not leveled', /silent/.test(silent), silent);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  function planLevelRefuses(f: () => unknown): string {
    try { f(); return ''; } catch (e) { return (e as Error).message; }
  }
}

if (failures > 0) {
  console.log(`\nverify-akai-mpc: ${failures} failure(s)`);
  process.exit(1);
}
console.log('verify-akai-mpc OK');
