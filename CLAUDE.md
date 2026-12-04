# MCP MIDI Control, Claude Code Context

Read by Claude Code at the start of every session.

---

## Project Purpose
A local MCP server that lets Claude (or any MCP host) control MIDI gear
over USB by conversation. It is an opinionated project: a set of strict
rules for controlling music gear (display-first units, no silent
saves/overwrites, acknowledged writes, tempo-first, read-before-write)
that apply consistently to every device. Generic-MIDI primitives reach
any USB MIDI device; a first-class tier gets full preset/patch authoring.
The deepest current support is for the Fractal AM4, Axe-Fx II, and ASM
Hydrasynth, with the modern Fractal family (Axe-Fx III / FM3 / FM9) and the
original Axe-Fx Standard/Ultra (gen-1, set + parameter read) in community beta. Consistency across
devices is a core value, and adding new gear (Line 6 Helix and other
popular modelers, instruments, and synthesizers are the wanted targets)
is a descriptor, not new tools.

## Current Phase
**Status:** pre-release. AM4 + Hydrasynth functional; Axe-Fx II functional; the modern Fractal family (Axe-Fx III / FM3 / FM9) in community beta via one shared gen-3 codec factory; the FM3's core surface (USB-serial transport, reads, continuous param writes, bypass, scenes, preset switching) is hardware-CONFIRMED end-to-end through this server's own probes by a 2026-06-12 community field test, and set-by-name discrete param writes are FM3-hardware-confirmed via a 2026-06-10 collaborator session (frames byte-identical to our encoder, sent from the tester's rig). A 2026-06-27 field test (ForgeFX, an independent app built on this codec, real FM3 over Linux USB-serial) then hardware-confirmed `set_block` placement (the FM3 needs an extra cell-select frame ahead of the insert, which this server already sends), grid routing (cable connect/disconnect), and the Linux leg of the serial transport; a 2026-11-01 community session (fw 12.00, Windows 11, Fractal serial driver, the release build) then confirmed the Windows serial path and `save_preset` to the loaded location across a power cycle. The **FM9** is now also community-confirmed for the read + continuous-write path: a 2026-06-17 owner test (fw 11.0 / macOS) round-tripped `get_param` + continuous `set_param` on hardware through this server (acked, values confirmed on the FM9-Editor display), plus channel-specific reads and alias resolution. A 2026-06-19 Windows verify probe then hardware-confirmed `set_block` placement (a placed block appeared in the device's own fn=0x13 status dump) and `switch_scene` round-trip on the FM9, and the fn=0x01 sub=0x1F type-NAME query is a trap (it answers with the roster's first entry whatever the real type, fw 11 and 12), so type/model reads go through the bulk read's ordinal; discrete set-by-name, `save_preset`, and the live grid read (fn=0x01 sub=0x2E) stay community-beta on the FM9. The **Axe-Fx III** (the gen-3 byte-identity anchor) is now also hardware-confirmed end-to-end for the first time: the same 2026-06-17 owner test ran `set_param` (amp gain, channel A) with a device echo and a `get_param` read-back matching the front panel (same beta carve-outs as the FM9). A 2026-10-29 Mk I owner run (fw 32.06, macOS) then confirmed discrete set-by-name, set_bypass, switch_scene and save_preset on the III; set_block (a false pass under 0.8.0) and the live grid read stay community-beta there. A 2026-06-18 community roundtrip then exercised SET→GET across the entire FM9 and III catalogs on hardware: it confirmed the read + continuous-write paths catalog-wide and surfaced one fixed catalog bug: FM9 enum/type selectors were routing as continuous floats instead of discrete ordinals (~351 params corrected, gated on the FM9's own editor-cache enum data, so only the FM9 changed and the III byte-identity is intact). The III then got the same correction on 2026-06-20: the 2026-06-18 III roundtrip is itself the device oracle (the wire values it returned ARE the device's quantized image), so ~92 III type/model/count selectors that had been routing as continuous floats are now routed discrete; byte-identity intact (no wire builder changed, only kind-classification at the catalog boundary). The earlier framing that III/FM3/VP4 "need a fresh device-synced editor cache, the copies on hand are unsynced stubs" was too strong: the on-disk editor cache IS an enum-less stub, but a SET→GET roundtrip is an equally valid oracle and unblocks the fix with data in hand (FM3/VP4 simply lack a roundtrip capture so far). The stub caches' RANGES are themselves usable: the 2026-08-01 ranges plan derives FM3 + III device-true display ranges from the on-disk caches offline; `deviceRanges` is wired for the III, FM3 and FM9 (`factory.ts` DEVICE_RANGES_BY_MODEL), and since 2026-11-26 each row's editor typecode also sets the decimals a read prints. Discrete set-by-NAME ships family-wide (the type selector's ordinal IS the SET value as float32; device-true amp/drive/reverb rosters merged into each Type param's enum_values, FM3-hardware-confirmed; since 0.9.1 every selector each device's own editor cache defines is named from that cache by `scripts/gen-gen3-enum-names-from-cache.ts`, which corrected family-overlay lists that named the wrong ordinal), and a 2026-08-03 resolver fix made 15 multi-word block names newly reachable for placement (no hardware exercise yet). That roundtrip is device-behavior evidence from an independent rig; this server's own discrete write frame stays community-beta. The original Axe-Fx Standard/Ultra (gen-1, model 0x01) in community beta, with parameter set + read decoded from the published gen-1 SysEx spec. See ROADMAP.md.

Start a session by reading the maintainer's private operational notes
(gitignored, not in the public tree): the current-state doc names the
phase, the single next action, and recent findings, with per-device
shards for device-targeted work. A private per-device hardware-task list
queues the hardware actions the maintainer owes; if a pending task gates
the work you are about to do, flag it before proceeding.

The maintainer's private operational scratch (gitignored: state,
hardware tasks, session log, backlog, decisions log, test plans) lives
outside the committed tree. Committed `docs/` files cover MCP-server
architecture and contract (ARCHITECTURE.md, BLOCK-PARAMS.md,
PROJECT-VISION.md, SAFE-EDIT-WORKFLOW.md, etc.). Protocol RE (per-device
SYSEX-MAP, capture guides, Ghidra scripts, encoding-primitive corpus) lives in
the [`fractal-midi`](https://github.com/TheAndrewStaker/mcp-midi-control/tree/main/packages/fractal-midi)
codec package under `packages/fractal-midi/docs/`.

## Shipping bar: evidence, not hardware (read this before deferring anything)

**The bar for shipping a capability is EVIDENCE, not a device key-press.** If the
wire/decode logic is derived from evidence we can actually check, SHIP IT and mark
it untested; do not withhold or discount it for lack of hardware verification.
Withholding likely-correct capability is the failure mode this project keeps hitting;
it holds us back and confuses what the product can actually do.

Judge work on **two independent axes**, and never collapse them into one "unverified":

1. **Evidence strength**: is the logic grounded in something checkable?
   - STRONG: byte-exact against a real capture we hold; self-validating (the device's
     own CRC/checksum gates it, e.g. the gen-3 `.syx` CRC); byte-identical round-trip;
     cross-validated against a reference oracle; derived from a published spec read
     byte-for-byte. → **Ship it. Mark "untested / community-beta." It is DONE pending a
     confirmation key-press, not "not done."**
   - WEAK: a guess with no way to catch a wrong answer, an unvalidated join, an
     inferred offset with no oracle, bytes contradicted by a capture. → This is the
     ONLY thing that stays out. If shipped at all, it ships behind a DISTINCT, louder
     label ("experimental / unvalidated, values may be wrong"), NEVER under the same
     "untested" banner as strong-evidence work, so a user never mistakes a guess for a
     confident-but-unconfirmed value.

2. **Hardware confirmation**: has a device confirmed it end-to-end? This axis NEVER
   gates shipping. It only flips a label from "untested" → "confirmed."

**`untested` ≠ `unbuilt`.** When reporting status, say what is BUILT-and-evidence-backed
(works end-to-end, awaiting a key-press) separately from what is GENUINELY blocked
(missing data/capture/oracle). Do not report evidence-backed-but-unconfirmed work as a
gap. The honest label is "untested," and untested capability still ships.

This is the same line as the no-guessed-wire-paths rule: **the line is evidence, not
"tested."** Decoded-with-evidence ships (community-beta); guessed/contradicted stays out
or ships loudly-flagged. Use accurate support-status language
(`hardware-unverified` / `set-only` / `confirmed`), never release-cadence words.

## Stack
- TypeScript / Node.js (**ES modules**, not CommonJS: `package.json` has `"type": "module"`, `tsconfig.json` uses `"module": "NodeNext"`)
- `tsx` is the TypeScript runner for scripts (not `ts-node`); invoke via `npm run <script>` or `npx tsx <path>`
- `@julusian/midi` for USB MIDI (an API-compatible node-midi fork that ships N-API prebuilt binaries for every platform we target: darwin-arm64/x64, win32-x64/arm64/ia32, linux). N-API is ABI-stable, so the prebuilt loads regardless of Node major; a toolchain (VS Build Tools / Xcode CLT) is needed only as a compile fallback when no prebuild matches the platform. End users get a release ZIP with bundled Node + the prebuilt binary, no toolchain. (Swapped from `midi`/justinlatimer-node-midi, which shipped no prebuilds and compiled on every install; the prebuild swap is what unblocks the macOS `.mcpb` Desktop Extension and a no-Xcode Mac install.)
- serialport for the **FM3 only**: the FM3 is not a USB MIDI device on ANY OS; its control channel is USB-CDC serial (Windows "FM3 Communications Port" via Fractal's serial driver, Mac `/dev/cu.usbmodem*`, Linux `/dev/ttyACM*`) carrying raw MIDI bytes. `packages/core/src/midi/serialTransport.ts` implements `MidiConnection` over it (deferred-open facade; exclusive port; `MCP_FM3_SERIAL_PATH` override). Every other Fractal device (III/FM9/VP4/AM4) is MIDI-class on Mac/Linux and driver-gated MIDI on Windows; do not generalize the FM3's serial path to them.
- @modelcontextprotocol/sdk for MCP
- No framework. No ORM. Keep it simple.

## Monorepo layout

`fractal-midi` is a **workspace package** inside this repo at `packages/fractal-midi/`. It owns all wire codec logic (builders, parsers, param dictionaries, block tables, calibration, lineage) and is published independently to npm so other consumers can use it without the MCP server.

| Package | Location | What |
|---|---|---|
| **`fractal-midi`** | `packages/fractal-midi/` | Pure-TypeScript codec. Published to npm. NO MIDI transport, NO MCP server. |
| **`@mcp-midi-control/core`** | `packages/core/` | Shared dispatcher, param-kind resolver, protocol-generic types. |
| **`@mcp-midi-control/am4`** | `packages/am4/` | AM4 device descriptor, writer, reader, tools. |
| **`@mcp-midi-control/fractal-gen2`** | `packages/fractal-gen2/` | Axe-Fx II (gen-2) device descriptor, writer, reader, tools. |
| **`@mcp-midi-control/fractal-gen1`** | `packages/fractal-gen1/` | Axe-Fx Standard/Ultra (gen-1) device descriptor. Its **own** nibble-split codec (model `0x01`, fn `0x02`, trailing query(0)/set(1) flag, not gen-2 septet, not gen-3 sub-action), in `fractal-midi/gen1`. **Set + parameter read, community beta**: decoded byte-exactly from the published gen-1 SysEx spec (no hardware). `get_param`/`get_params` query via fn 0x02 (flag 0) → MIDI_PARAM_VALUE (value + device label); `get_preset` ships the patch dump's spec-pinned subset (fn 0x03→0x04: name + effect-grid layout + source flag; param region unpinned → byte count only; bank-C ≥256 refuses); save/switch/scene/channel omitted. 922 params / 35 blocks generated from the doc. |
| **`@mcp-midi-control/fractal-gen3`** | `packages/fractal-gen3/` | Modern Fractal family (gen-3): Axe-Fx III / FM3 / FM9 / VP4. One `createModernFractalDescriptor` factory + per-device configs; they share one codec + block effect IDs, differing by model byte, grid/scene shape, and a **device-true param catalog** (FM3/FM9/VP4 mined from their own editor binaries: `fractal-midi/gen3/fm3`,`/fm9`,`/vp4`; the III is the byte-identity anchor). paramIds are device-specific, never reused across the family. VP4 is AM4-shape (serial 4-slot, no amp/cab); ships reads + the decoded community-beta writes `set_param`/`set_params` (continuous knobs, raw wire value; enum/TYPE set refuses), `set_bypass`, and `save_preset` (from a fw 4.03 capture), with the rest gated. |
| **`@mcp-midi-control/hydrasynth`** | `packages/hydrasynth/` | Hydrasynth device descriptor, writer, reader, tools. |
| **`@mcp-midi-control/arturia`** | `packages/arturia/` | Arturia **Freak family**: brand-level SysEx codec (`00 20 6B` + a device-code byte) plus `createFreakDescriptor(config)` and per-device configs in `devices/`. **MicroFreak** is hardware-confirmed (fw 5.0.0): SysEx preset-name read + full 146-packet dump, globals read `0x43` AND write `0x42`, 0-based Program Change, CC from Arturia's Appendix D. Its byte-exact preset WRITE (`import_preset`, `descriptor/presetWrite.ts`) is hardware-confirmed 2026-08-14, decoded 2026-08-13/14 from a real MIDI Control Center capture: metadata push + confirm + begin marker + 146 ACKed payload frames, cross-validated byte-identical against a live `export_preset` read of the same preset (0/146 frames differ), then confirmed by this project's own implementation restoring a preset to a stored slot with a fresh read-back matching the source at all 6,132 bytes. Requires an explicit `name` argument (a byte-exact dump does not carry the preset's name), and takes the preset "Type"/category the same way via `preset_type`: the tag is MCC's alphabetical Type ordinal (Bass 0 … Vocoder 11, decoded from a 322-preset device export) and is likewise absent from the payload, so it is copied through uninterpreted rather than derived. Hardware-confirmed 2026-08-15 across a 512-slot send. MCC project archives (`.mfprojz`) are a first-class preset source: `packages/arturia/src/codec/mfprojz.ts` parses each `.mbp`'s trailing vector, which IS the device payload byte-for-byte, and its filename number is a lexicographic POSITION LABEL, never a slot. `save_preset` stays refused: a stored-slot SysEx write on this device IS the persist, there is no second opcode to wire it to. **MiniFreak** is `generic-only`: CC/PC with a curated map, and NO SysEx at all because its device-code byte is unknown, so its globals block does not exist, every `get_param` refuses, and it has no write path either. The **CC table is per-device and must never be shared**: the two models' CC numbers collide with different meanings (cutoff 23 vs 74, resonance 83 vs 71, CC 24 = Cycling-Env Amount vs VCF Env Amount), so a shared table would silently move the wrong parameter. Preset params are WRITE-ONLY on every Freak (the device reports nothing back and its display does not show incoming CC, contrary to the manual); only `system.*` globals read back. |
| **`@mcp-midi-control/circuit-tracks`** | `packages/circuit-tracks/` | Novation Circuit Tracks: synth/drum control + pattern target + `.ncs` project / WAV sample transfer (SysEx file-transfer over USB MIDI). |
| **`@mcp-midi-control/spd-sx`** | `packages/spd-sx/` | Roland SPD-SX. **Two transports:** a MIDI descriptor (kit recall via `switch_preset` + pad triggers, AUDIO/MIDI mode) AND a **storage-transport** tool family (`spdsx_*`, WAVE MGR mode) that reads/authors the device's kits + wave pool over the mounted `Roland/SPD-SX` drive. Storage ops are filesystem, NOT MIDI: `codec/` (kit/WvPrm XML + canonical WAV) + `storage/` (drive discovery, append-only wave import, kit author, backup), ported byte-exact from the hardware-confirmed `scripts/spdsx/*.py`. Building a kit is two steps: `spdsx_import_waves` → `spdsx_author_kit`. See `docs/_private/STATE-SPDSX.md`. |
| **`@mcp-midi-control/akai-mpc`** | `packages/akai-mpc/` | Akai MPC on the standalone MPC OS: `createMpcDescriptor(config)` plus the **MPC One G2** config. `generic-only`, MIDI surface only: `switch_preset` selects a SEQUENCE of the loaded project (Program Change N-1 = sequence N; immediate while stopped, queued to the end of the current sequence while playing; bench-proven from other hardware, untested from this server), `apply_pattern` streams General MIDI drum notes, and every param read/write refuses because the MPC has no parameter surface over MIDI. The port matcher is anchored on the "Public" port (the MPC's other USB ports forward its DIN jacks). Programs, kits and projects are files on the card. The card is a second surface (`storage/card.ts`): with it in a reader, `scan_locations` lists the projects, `get_preset` reads one project's sequences and track mix from its `.xpj`, and `apply_preset(target_location = a project)` edits listed track / sequence values in place (`codec/projectEdit.ts` splices only those values into the JSON text, since a parse-and-rewrite loses the unit's `.0` doubles; the write goes through core's `storage/safeReplace.ts`: hash conflict check, indexed backup, temp write + byte-compare + rename, receipt). The descriptor is `hybrid` with `transport.concurrent`, so the card and the MIDI port work at the same time (unlike the SPD-SX and Boss RC, whose USB mode selects one). A third route reaches the card in the unit over the network (`storage/netCard.ts`, `MCP_MPC_SSH`, the unit's Developer-mode SSH on MPC OS 3.10, used only when no card is mounted; `auto` finds the unit by the `_inmusic-device._tcp` service it announces, `storage/netDiscover.ts`, and a configured address that stops answering falls back to the same search, since a unit's address changes): `RemoteCard` is list / read / hash / put over the computer's own `ssh`, and each verb stages the files it needs in a local folder laid out like the card, runs the same code a mounted card gets, then sends the result (staged on the card, checksummed there, renamed into place). `author_kit(location = a card folder, folder = WAVs on this computer)` builds a drum kit or a keygroup there (`storage/kitAuthor.ts`: file names decide velocity layers, takes and drum-vs-keygroup through `codec/drumLayout.ts` / `keygroupLayout.ts`; samples copied and hash-checked first, the track file renamed into place last; an existing kit is refused or backed up; a keygroup is leveled to the loudness official MPC instruments read at, `codec/keygroupLevel.ts`, an offline render of a reference phrase from the kit's own samples; a drum kit to the level Akai's factory kits read at, `codec/drumLevel.ts`, the loudest 200 ms of each pad's hardest hit). `codec/` holds the file-format WRITERS; the `.xpm` and expansion ones are not yet reachable from any tool: a drum program (`.xpm`, XML, velocity layers or cycled takes, pad notes, mute groups, pad colours by role) that is byte-identical to the reference writer it was ported from, plus `Expansion.xml` and `SHA256SUMS`, and a keygroup track (`.xty`, `codec/keygroupTrack.ts`): the unit's own new keygroup track as MPC OS 3.10.1 saves it, with a named field list written over it (the samples, plus a `SAMPLE_PLAYER` table that switches off the synth extras of Akai's default); the gate holds that the output differs from the unit's track in those fields only. A drum track (`.xtd`, `codec/drumTrack.ts`) is built the same way from the `.xpm` writer's pad description, over the unit's own unused pad; `codec/trackLayer.ts` is the layer and sample pool both share. Both track files load on a One G2 (3.10.1); the keygroup one was played and saved back by the unit with every sound field unchanged. |
| **`@mcp-midi-control/server-all`** | `packages/server-all/` | MCP server entry point. Composes all device packages. |

**One package per codec generation, not per brand or device.** Devices that share a wire codec live in one generation package as per-device *configs*, not separate packages. The Fractal packages are named by codec generation: `fractal-gen1` (Standard/Ultra, nibble-split codec), `fractal-gen2` (Axe-Fx II; a future AX8 is a config here), and `fractal-gen3` (Axe-Fx III / FM3 / FM9 / VP4): `createModernFractalDescriptor(config)` binds the shared gen-3 codec to a model byte + grid/scene shape. The codec package mirrors this: `fractal-midi/gen1`, `fractal-midi/gen2/axe-fx-ii`, `fractal-midi/gen3/<device>` (npm subpaths renamed in 0.4.0; `catalog/*.json` filenames unchanged). AM4 keeps its own package (its own codec, not any of the three generations). A new brand (Line 6 Helix, Roland) is a new codec → a new package; a new device on an existing codec is a new config file. VP4 (gen-3, model 0x14) is registered as a `fractal-gen3` config (`configs/vp4.ts`): AM4-shape (serial 4-slot, 4 scenes, A-Z04), no amp/cab, catalog from `fractal-midi/gen3/vp4`. The VP4 fn=0x01 write frame is its OWN shape (decoded byte-exact from community captures, fw 4.03: no sub-action, a `tc` sub-opcode, a swapped-septet float; `fractal-midi/gen3/vp4/setParam.ts`). It ships READS plus community-beta (untested-on-hardware) writes (`set_param`/`set_params` for continuous knobs only: raw 0..65534 wire value, calibration pending, enum/TYPE set refuses; `set_bypass`; `save_preset`; see `write_allowlist`), while `set_block` (placement value→slot math undecoded), `switch_scene` (value mapping), `switch_preset`, and `rename` stay gated. Per-capability gating is via `write_allowlist` on top of `writes_gated`.

**Build order matters.** `fractal-midi` builds first (all other packages import from it via `from 'fractal-midi/...'`). The root `npm run build` chains them in dependency order. `npm run preflight` runs build, typecheck, and the full test suite across all packages.

**Codec changes are first-class.** When a task touches wire encoding, param dictionaries, builders, parsers, or calibration, edit `packages/fractal-midi/` directly. When it touches tool descriptions, dispatching, or MCP server behavior, edit the relevant `@mcp-midi-control/*` package. Many tasks require changes across both layers. The workspace ensures a single `tsc --noEmit` catches type mismatches and a single `npm test` exercises everything.

**Publishing `fractal-midi` to npm:** bump the version in `packages/fractal-midi/package.json`, then publish from that directory (`cd packages/fractal-midi && npm publish`). The npm package is independent of the MCP server packages, which are private.

**Cross-package regression discipline:** when changing a codec builder's contract (argument types, encoding format, return shape), grep all callers across all packages. A builder may be called from: (a) the codec's own tests, (b) a device package's writer/reader, (c) the apply executor, (d) golden scripts. The fn=0x02 to fn=0x2e migration broke the apply_preset path because the builder's callers in the executor were not updated to match the new display-value contract. Every contract change requires a caller audit.

Protocol docs (`SYSEX-MAP.md`, opcode tables, Ghidra mining scripts, encoding-primitive corpus, and the Fractal-editor RE methods under `capture-guides/`) live in `packages/fractal-midi/docs/`; see per-device pointers in "External References" below.

**Contribution guidance is product-repo-owned, in `docs/contributing/`.** Anything that says "install this server", "run `npm run ...`", "open an MCP host" or "file an issue here" belongs there, never in the npm-published codec package, whose consumers are developers building on the wire format. One page per registered device at `docs/contributing/devices/<descriptor-id>.md`, where the filename equals the descriptor `id` so coverage is a mechanical set comparison. `scripts/verify-contribution-guides.ts` (in `preflight`) fails on a missing page, an orphan page, a page whose declared tier / transport / preset_class disagrees with its descriptor, a dead link, or a cited command that does not resolve.

## Target User
A working guitarist with a Claude account, not a developer. Every UX, install, and distribution decision prioritizes the non-technical user. The MVP ships as a Windows ZIP that bundles Node + a prebuilt native MIDI binary and runs `setup.cmd` to register the server with Claude Desktop; users never install Node, a C++ toolchain, or edit JSON. See the maintainer's private decisions log for the full reasoning.

## Decision Log
Non-obvious architectural and library choices live in the maintainer's private decisions log. Read it before proposing changes to the MIDI library, module system, TypeScript runner, distribution model, or wiki-scrape workflow.

## External References
Manuals, protocol specs, factory preset banks, and generated working docs are catalogued in `docs/REFERENCES.md`. Check there before searching the web; most common questions are answered by a local PDF (all extracted to `.txt` for grep-ability).

Per-device spec quick-references (read these before WebFetching or speculating about wire shapes):

- **AM4**: `packages/fractal-midi/docs/devices/am4/SYSEX-MAP.md` + `packages/fractal-midi/docs/devices/am4/param-rename-audit.md`
- **Axe-Fx II**: `packages/fractal-midi/docs/devices/axe-fx-ii/SYSEX-MAP.md` + `packages/fractal-midi/docs/devices/axe-fx-ii/axeedit-opcode-table.md` (94 wire opcodes)
- **Axe-Fx III**: `packages/fractal-midi/docs/devices/axe-fx-iii/SYSEX-MAP.md` + `packages/fractal-midi/docs/devices/axe-fx-iii/preset-format-research.md`
- **Axe-Fx Standard/Ultra (gen-1)**: `packages/fractal-midi/docs/devices/axe-fx-gen1/SYSEX-MAP.md`
- **Hydrasynth**: `packages/fractal-midi/docs/devices/hydrasynth/SYSEX-MAP.md` + `packages/fractal-midi/docs/devices/hydrasynth/OVERVIEW.md`; the maintainer's private test-tone portfolio for the test set

## Reverse-engineering workflow

**Before any decode, capture analysis, or new probe script, read [`docs/RE-WORKFLOW.md`](docs/RE-WORKFLOW.md) end-to-end.** It contains the session-start reading order, capture-method preference, scientific discipline rules, 5-check capability-application pre-flight, cross-device transfer reflex, and same-session artifact registration. Skipping it has cost multi-session dead-ends (a 21-capture plan that produced nothing, a WinDbg trap that cannot fire).

The discipline rules in RE-WORKFLOW.md exist because each one closes a specific class of bug that has hit this project at least once. They are not theoretical.

### Hardware probe script design rule

**Probe scripts that ask the maintainer to observe the device MUST be interactive, not timer-based.** Use `readline` to wait for the user to type what they see and press Enter before advancing to the next value. Never use `setTimeout`/`sleep` as the gate for advancing; the maintainer cannot reliably watch a device and note what appeared during an automatic countdown. They may be mid-sentence, looking away, or reading a previous result.

The correct pattern:
```ts
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q: string) => new Promise<string>(r => rl.question(q, r));
// ...
conn.send(buildSetParam(key, i));
const label = await ask(`  index ${i}: `);  // waits for user to type + Enter
```

The wrong pattern (do not use):
```ts
conn.send(buildSetParam(key, i));
await sleep(3000);  // user cannot know how long this is or time their observation
```

This rule applies to every probe script that relies on the maintainer reading the device front panel, AM4-Edit, or any external display. Time-based sweeps are only acceptable when the probe is fully automated with no human observation step (e.g. a read-and-compare script where the script itself validates the result).

### Always-loaded rules (high-firing, contradict habit)

- **Front panel + `get_param` echo are ground truth.** AxeEdit and AM4-Edit cache stale UI state (a freshly-placed Volume block once showed 10.00 in the editor while the device held 0.00). On disagreement, the editor is wrong.
- **Read before write.** Every device tool gates writes behind a fingerprint read. Do not bypass this in new probe scripts unless they are explicitly read-only (`scripts/probe.ts` is read-only forever, by policy).
- **Septet-encode every 14-bit field, not just `pidLow`.** action codes, effect IDs, preset numbers, tempo BPM, location bytes; all 7-bit-pair encoded. Forgetting once produces wire mismatch.
- **One capture per hypothesis.** Two simultaneous edits produce ambiguous diff bytes and cost days.
- **Re-mine before you request.** Before asking anyone for new evidence, re-examine the captures already on disk against every primitive decoded SINCE they were filed; a capture opaque in May is often transparent in July because a sibling device supplied the container/packing/oracle. The 2026-07-02 session produced FOUR decodes this way (AM4=gen-3 container, FM3 grid, VP4 structure blob, II Huffman-claim refuted) from zero new captures. The synthesis cadence (`docs/process/synthesis-prompt.md` → `synthesis-log/`) exists to force this; the primitives-verify staleness warning means "decodes are sitting on disk unclaimed." Full principle: RE-WORKFLOW.md "Re-mine before you request".

### Methods ruled out, do NOT re-attempt

Each entry has full evidence and scope in the primitives corpus. Grep before re-attempting:

- **WinDbg trap-after-launch** on editor labels. Use JUCE BinaryData. See `primitives/_negative/windbg-trap-after-launch.md`.
- **Positional XML to wire-id binding.** 20 to 40% inversion rate. See `primitives/_negative/positional-xml-cache-binding.md`.
- **Virtual MIDI driver bridges** as editor interposers. Fractal editors filter these by driver class. Use USBPcap + Wireshark. See `primitives/_negative/virtual-midi-bridge-interposition.md`.
- **Byte-literal 5-byte SysEx envelope search in Ghidra.** Model byte loaded at runtime; search the 4-byte prefix `F0 00 01 74` and inspect the next instruction. See `primitives/_negative/byte-literal-envelope-ghidra-search.md`.
- **Param table as flat `-1`-terminated `int` array.** Actual layout is 16-byte `ParamDescriptor`. See `primitives/_negative/flat-int-stride4-param-table.md` and positive [[param-descriptor-16byte]].
- **AM4-shaped `0x77` envelope as save attempt on II.** Inert. Note: II uses `0x77/0x78/0x79` for its OWN preset-dump envelope, a different shape. See `primitives/_negative/am4-77-as-save-on-ii.md`.
- **Flat-byte-offset diff of II `0x77/0x78/0x79` preset binary, corrected 2026-07-02.** The body is NOT Huffman (that was a gen-3 misattribution): it is a deterministic 64×64-word fixed-layout image with STABLE offsets, but diff it at the DE-FRAMED word layer, not raw framed bytes (checksum/reserved-bit noise). The atomic read primitive for param sync is still **`fn=0x1F` SYSEX_GET_ALL_PARAMS**. See the corrected `primitives/_negative/ii-preset-binary-flat-byte-diff.md` and positive [[ii-fn1f-atomic-read]].
- **III block-name string-cascade** does NOT transfer from II. III preset serialization is descriptor-table-driven, not strcmp-cascade. See `primitives/_negative/iii-block-name-string-cascade.md`.

### Ghidra is viable for II

`SeekParamTablesII.java` direct-pattern-scan recovers 1,113 `(paramId, symbol)` entries at 99% indexed-symbol coverage on the 32-bit AxeEdit II binary. Direct pattern scan and string-walk both work; the dispatcher-xref technique does not, so reach for pattern scan.

### Param-coverage audit reflex

When grepping `fractal-midi/src/<device>/params.ts` to confirm a param is registered, the registered name often differs from the Blocks Guide / Owner's Manual spelling (renamed for AM4-Edit / front-panel UI-label match). Re-grep using the device's short canonical spellings (`_sw`, `_fb`, `preamp_*`, `nfb_*`, `in_*`) before opening a "missing param" investigation. Full known-divergence table: [`fractal-midi/docs/devices/am4/param-rename-audit.md`](https://github.com/TheAndrewStaker/mcp-midi-control/blob/main/packages/fractal-midi/docs/devices/am4/param-rename-audit.md).

## AM4 SysEx, quick facts

Full envelope, checksum, function-byte table, and capture-cited decodes live in **[`fractal-midi/docs/devices/am4/SYSEX-MAP.md`](https://github.com/TheAndrewStaker/mcp-midi-control/blob/main/packages/fractal-midi/docs/devices/am4/SYSEX-MAP.md)**. The basics:

- **Model byte:** `0x15`. Envelope: `F0 00 01 74 15 [fn] [...] [cksum] F7`.
- **Checksum:** `bytes.reduce((a,b)=>a^b,0) & 0x7F` over `F0`..last payload byte.
- **Preset locations:** A01-Z04 (104 total). Use `parseLocationCode` / `formatLocationCode` from `src/protocol/locations.ts`; never hardcode.

## Fractal terminology (use these exact words)

Fractal's docs use specific words for AM4 concepts. Our code and user-facing strings MUST match, because one of the words ("slot") has opposite meanings in casual use:

| Term | What it means |
|---|---|
| **Bank** | A letter A-Z grouping 4 preset locations |
| **Preset** | The stored patch (blocks + params + scenes + name) |
| **Location** | Where a preset is stored: "A01" through "Z04", 104 total. NOT called a "slot" |
| **Slot** (or **effect slot**) | A position 1-4 in a preset's signal chain. The slot is the container; the block is what fills it |
| **Block** | The effect occupying a slot (amp, drive, delay, reverb, chorus, ...) |
| **Scene** | One of 4 performance variations within a preset (bypass + channel state, not a copy of the blocks) |
| **Channel** | Per-block A/B/C/D variation of that block's settings (AM4); X/Y on Axe-Fx II |

Anti-patterns: "preset slot" (wrong, presets occupy *locations*); "save to slot N" in user-facing text (wrong, "save to location N").

### Grid devices (Axe-Fx II / III / FM3 / FM9): grid, shunts, and how to COUNT blocks

The AM4 (and VP4) chain is a serial 4-slot line. The larger Fractal units lay
blocks on a **grid** instead. When wording anything about a grid device (tool
descriptions, `chain_integrity` / `describe_device` output, agent guidance,
docs), use these exact words. **When II and III phrasing differ, lean to the
III's wording** (it is Fractal's current, and it is what generalizes across the
whole modern family):

| Term | What it means |
|---|---|
| **Grid** | The layout matrix a preset's blocks sit on. 12 columns × 4 rows on Axe-Fx II / III / FM3 / FM9. |
| **Grid location** | One cell of the grid `(row, col)`. Fractal also says "**slot**" for a grid position (Axe-Fx II usage); prefer "grid location" when a bare "slot" could be read as the AM4 1-4 effect-slot. |
| **Block** | ANY component placed in a grid location. Fractal groups Amp, Cab, EQ, and every effect all as "blocks" (III Owner's Manual: "another block like an Amp, Cab, or effect"). This is the word for a total placed-block count. |
| **Effect block** | A NARROWER subset: an effect block excludes Amp / Cab / EQ. Do NOT use "effect block" for a total count; it undercounts. Use it only when you specifically mean the effects, not the amp/cab/eq. |
| **Shunt** | A passive connector / "sonically transparent" block (III), a signal pass-through wire that fills a grid location with no processing. NOT a content block; a full row always fills its remaining cells with shunts. |

**Counting rule (the decision that drove the `chain_integrity` wording).** When
you report how many things are on the grid, count **blocks** (content) and call
out **shunts** separately; never fold shunts into the block count, and never
report the raw placed-*cell* count as a block count (a filled row is 12 cells =
content blocks + connecting shunts). The correct shape is
`"intact across N blocks (+M shunts)"`, not `"12 placed cells"`. Misreading the
cell count as a block count is exactly the BUG-8 misdiagnosis (a 5-block preset
read as "12 blocks"); the count MUST split content blocks from shunts.

Anti-patterns (grid): "12 blocks" for a row that is 5 content blocks + 7 shunts
(count content only); "effect block" as a synonym for "block" in a total (it
excludes amp/cab/eq); a bare "slot" on a grid device where it reads as the AM4
1-4 effect slot (say "grid location").

## Safe-edit workflow (cross-device contract)

Every MCP tool that navigates or persists enforces three gates across AM4, Axe-Fx II, Hydrasynth, and any future device:

1. **Buffer-dirty gate** (`on_active_preset_edited`). Check `isDirty(device)` before navigating. If dirty and the caller did not pass `'discard'` or `'save_active_first'`, refuse with a structured warning.
2. **Save-authorization gate** (`save_authorized`). Tools that apply AND persist in one call default to `false` and refuse unless the agent passes `true` (only when the user used save-intent language).
3. **Multi-preset overwrite gate.** Multi-preset tools pre-flight scan the target range and surface what would be overwritten.

Full contract, per-device implementation status, and fallback rules (Hydrasynth has no MIDI dirty signal; AM4 uses working-buffer fingerprint polling) in **[`docs/SAFE-EDIT-WORKFLOW.md`](docs/SAFE-EDIT-WORKFLOW.md)**. Port these gates before considering a new device production-ready.

## Tool surface architecture

**One surface. The device-namespaced tier is gone.**

The live roster is **55 registered tools** (`docs/TOOLS.md` is the generated inventory; `npm run tools:inventory-check` fails on drift): the unified, port-dispatched, device-agnostic surface registered from `packages/core/src/protocol-generic/tools/*.ts` (one file per family: `discovery`, `params`, `preset`, `layout`, `navigation`, `patterns`, `uploads`, `backup`, `audio`) and dispatched through `packages/core/src/protocol-generic/dispatcher/`, plus the 13 generic-MIDI primitives (`send_*`) and 2 MIDI utilities registered in `packages/server-all` (these bypass the descriptor registry by design). Adding a device means writing a schema descriptor + wire adapter; no new tools.

The old `am4_*` / `axefx2_*` / `hydra_*` tier was removed: its device-specific behavioural guidance now rides `describe_device`, which is where it belongs, because it is paid only by a session that asks for that device. One namespaced tool remains in the tree and is deliberately NOT registered (`hydra_navigate_to`, kept as a one-off diagnostic with its registration commented out in `packages/hydrasynth/src/server.ts`); `packages/hydrasynth/src/tools/` otherwise registers unified tools. Do not re-add a namespaced tool.

**A new capability goes on the unified surface or not at all.** If it does not fit, design the contract change first (extend `DeviceWriter` / `DeviceReader` / capabilities), then register the unified tool.

**Every tool's `tools/list` cost is frozen per tool.** `tools/list` is paid on EVERY session before the first tool call, so it is the most expensive text in the product. `npm run verify-tools-list-budget` measures the WHOLE per-tool payload (description + every argument description + schema), not just `.description`, and fails on a per-tool or total ceiling. **Moving prose from a tool description into an argument description does not reduce it; both ship in the same response.** Pay for new argument prose by cutting text the response or an error message already carries, or state the reason and re-freeze the ceiling. Do not re-freeze to make a run go green.

**Every read tool's RESPONSE size is gated too.** See "Response ceilings" below.

**Before adding or substantially modifying a tool, read [`docs/TOOL-AUTHORING-GUIDE.md`](docs/TOOL-AUTHORING-GUIDE.md).** It captures the patterns from senior MCP design reviews and names the common pitfalls (wire-ack-not-audible, type-gated silent no-op, opcode-not-portable-across-model-bytes) the codebase has burned cycles relearning.

## Tool API conventions

**Display-first.** Every MCP tool surface (every device, present and future) accepts and returns **display units**: what a musician reads on the front panel (0..10 knob, dB, ms, ratio `4:1`, enum string `'Plexi 100W High'`). Wire-format details (septet-encoded 14-bit ints, packed-float bytes, fixed-point scaling) are internal and never leak through tool I/O. Error messages use display shape too: `"amp.gain out of range [0..10]: 12.5"`, never `"wire value 0x4800 invalid"`.

Display to wire coercion happens once at the tool boundary via `resolveValue` / `resolveEnumValue`. Everything below the tool layer takes wire and is type-checked against it. Rationale: the maintainer's private decisions log.

**The trap is non-linear params.** Display-first is automatic for linear knobs (cutoff 55 → 55.0). It is *tempting to violate* when the wire↔display mapping is non-linear (the Hydrasynth env/LFO time tables are exponential bucket schedules), because the lazy path exposes the wire-shaped 0..128 index. Don't: the codec must own the inverse so the caller passes the panel reading (ms / `"2.5s"`). This rule is **enforced, not just documented**: `npm run hydra:verify-display-first` (in preflight) round-trips every display-first param over its full on-grid sample set and fails if any input/output leaks an internal index/wire. When adding a device or a non-linear param, give its display formula both `decode` (wire→display) and `encode` (display→wire), or add it to the gate's tracked allowlist with a reason. The Fractal devices have the same gate: `npm run verify-display-first-fractal` (in `test:codec`) enforces family coverage + exact on-grid round-trip identity across AM4 / Axe-Fx II / gen-3 (III/FM3/FM9/VP4) / gen-1, with a per-device parity-pending allowlist whose ceilings freeze the raw-wire debt (a new uncalibrated or one-sided param fails the gate).

## Performance budget

MCP tool calls are part of a conversation. Users tolerate short waits during overt batch actions; individual tool calls should feel instantaneous.

- **Ideal:** < 200 ms per tool call (single `set_param`, `set_block_type`). SysEx round-trips land in 30-60 ms with a 300 ms ack window.
- **Acceptable:** < 1 s for tools that make 2-5 wire transactions (e.g. `apply_preset` with a handful of blocks).
- **Requires explicit progress:** anything > 1 s tells the user upfront ("This will probe 16 preset locations, ~1 second"). Never make the user wait silently.
- **Avoid altogether:** > 5 s of wire work in a single conversational turn. Cache, batch into a dedicated command, or design around the probe.

Estimate wire-round-trip count up front. SysEx is serial: N reads ≈ N × 50 ms minimum. If the math says > 1 s, redesign before implementing.

## Response ceilings, the failure that is invisible from inside

**A tool result over 50,000 characters is not delivered to the model at all.** The host substitutes a short preview plus a path to a sidecar file, and an MCP-only agent (Claude Desktop, and this repo's own `claude -p --tools ""` harness) has no filesystem tool with which to open it. No error, no warning: the model answers from a stub and nothing in the transcript says so. The figure is measured, not inferred, and bisected to a single character (`scripts/probe-host-delivery-cliff.ts`): 50,000 delivered whole, 50,001 not. **Characters, not tokens.**

This has now caused three separate silent outages, each time because the previous fix was read as being about the one tool that got caught: `describe_device`, then `list_params`, then a census that found four more (`lookup_lineage` forward at 219,171 chars, `list_backups` at 212,623, `get_params` at 208,649, `import_songsterr` at 72,927).

**The ceiling belongs to EVERY response whose length is driven by data volume rather than by design.** Before shipping a read tool, measure it at its widest legal arguments and gate it:

| gate | covers |
|---|---|
| `verify-describe-device-budget` | `describe_device` (budgets at exactly 50,000: every character back costs a named guidance topic) |
| `verify-list-params-budget` | `list_params`, all three scopes + the pager |
| `verify-response-budget` | `lookup_lineage`, `list_backups`, `get_params`, and the measured-not-gated rest |

Three rules that keep being relearned:

1. **Narrowing correctly is not a defence.** The AM4 exceeded the cliff on a properly-filtered `list_params({block:["amp"]})`, and `list_backups` measured *larger* with a `device` filter than without at the same limit. Gate the filtered shapes too.
2. **Fit and page; never truncate silently.** Rows are fitted to a 40,000-char budget (not 50,000: a page boundary costs one cheap follow-up call, so take the margin) and the remainder is reported with the argument that fetches it. **A response that was shortened must say so.** A blackout is at least visibly broken; a silently-cut list has the agent telling the user it read the whole roster. Gate the pager as well as the size: one that stalls or drops rows is worse than none.
3. **When a batch costs wire time, refuse up front instead of paging.** Fitting a 894-read batch into the ~240 that fit means performing 654 round-trips and discarding them. `get_params` caps `queries` at 100 and refuses before the first frame goes out (`GET_PARAMS_MAX_QUERIES`), which is also the tighter of the two limits above: the response budget allows ~215-240, the > 5 s wire ceiling allows ~100.

## Key Constraints
- Windows ThinkPad. Use Windows paths.
- `@julusian/midi` normally installs a prebuilt N-API binary (no toolchain). It only falls back to a node-gyp compile when no prebuild matches the platform; if that fallback runs and fails on Windows, install VS Build Tools and `npm rebuild @julusian/midi`.
- AM4 USB driver must be installed before any MIDI communication. Driver: https://www.fractalaudio.com/am4-downloads/
- Never write to a preset location without reading it first.
- Always confirm before overwriting non-empty, non-factory locations.

## File Conventions
- All `.syx` binary samples + USB captures + decoded analysis go in `samples/`; **the entire directory is gitignored**. Treat as local debug scratch.
- Reverse-engineering notes live in [`fractal-midi/docs/devices/<device>/SYSEX-MAP.md`](https://github.com/TheAndrewStaker/mcp-midi-control/tree/main/packages/fractal-midi/docs/devices) (codec-domain).
- Block parameter tables live in `docs/BLOCK-PARAMS.md` (MCP contract docs).
- Sniffing session logs go in the maintainer's private session log.
- Tests that require hardware are in `tests/integration/` and skipped in CI.

## Testing and sign-off

- **`npm run preflight`** is the single command to run before every commit. Runs: `build` (all 16 workspace packages in dependency order), `typecheck:scripts` (the root tsconfig: scripts + tests; each package is already type-checked by its own `tsc` build, so the per-package `typecheck` stays a standalone command and is not repeated in preflight), `test` (fractal-midi + codec + cross-device + per-device + server smoke), `verify-no-internal-refs`, `primitives-verify`, `tools:inventory-check`, the four size gates (`verify-describe-device-budget`, `verify-list-params-budget`, `verify-response-budget`, `verify-tools-list-budget`), and `verify-agent-harness`.
- **A gate that is not in `preflight` does not exist.** `verify-response-budget.ts` was written, committed, and referenced by nothing for a full release cycle: it measured four tools past the delivery cliff and no one ran it. When you add a gate, register it in `package.json` AND append it to `preflight` in the same commit.
- `npm test` alone runs the test suites without building or typechecking; handy for iterating on the protocol layer. Requires `dist/` to exist (run `npm run build` first on a fresh clone).
- **When adding a new pidHigh to `params.ts`, add a matching case to `verify-msg.ts` built from captured bytes.** That is the only mechanical guard against misreading septet-encoded pidHighs as little-endian bytes (that bug class).

**Failing tests get fixed, not annotated.** See global CLAUDE.md for the principle. Project-specific: when `npm run preflight`, `launch-verify`, `live-regression`, or `agent-sweep` fails, investigate root cause; update assertions only when production behavior changed deliberately (e.g. a deliberate dispatcher-shape change); never `skip` with a "fix later" comment; if you cannot fix in this session, escalate before declaring work complete.

**Adding new tests** alongside new features:
- New unified tool → case in `scripts/launch-verification.ts`
- New device capability requiring hardware → case in `scripts/live-regression.ts` (self-restoring mutations only)
- New agent-facing tool description or alias → case in `scripts/agent-regression/cases-<device>.ts`
- New wire builder/parser → golden in `scripts/verify-msg.ts` or `scripts/verify-pack.ts`

## Versioning and releases

Semantic versioning. Pre-1.0 (current line):

- **Patch (`0.0.x`)** bundles bug fixes. Group several fixes and ship them as
  one patch; it is NOT one-fix-per-patch. Fixes only, no new capability.
- **Minor (`0.x.0`)** adds entirely new features or new device support.
- **`1.0.0`** is a one-time maturity milestone, cut after meaningful community
  adoption and broader device coverage. It is NOT triggered by a breaking
  change. After 1.0.0, standard semver resumes: a major bump (`2.0.0`) is
  reserved for breaking changes.

**One squashed commit per release.** Each release is a single commit on top of
the previous release commit, with development work squashed in at release time
so there is no progress-noise in history. Every release commit carries, 1:1:
the version bump, its annotated `v<x.y.z>` tag, one matching `CHANGELOG.md`
entry, and the GitHub release that the tag push triggers. The result is a clean
chain where every commit is meaningful and maps to exactly one version / tag /
release / changelog entry. The 0.1.0 history was collapsed to a single orphan
commit for the public launch; do NOT re-orphan on later releases, just append
one squashed release commit each time (parent = the prior release).

**`fractal-midi`'s version tracks the product release.** It is bumped to the
same `x.y.z` in the SAME release commit as the product (so every remote commit
maps 1:1 to a version across the whole repo, including the codec package), and
published to npm as part of cutting that release. The version bump, the
`v<x.y.z>` tag, the `CHANGELOG.md` entry, the GitHub release, and the
`fractal-midi` npm publish all ship together. (This supersedes the earlier
"versioned independently" policy: keeping the OSS codec push and its npm
publish in lockstep with the product release avoids drift between what's on
GitHub and what's on npm.)

## Verification sources of truth

For "what does the device actually hold right now," trust in order:

1. **Front panel display** on the hardware. Ground truth.
2. **`get_param` response.** The device echoes its own display label in the response payload (wire-level truth as the device understands it).
3. **AxeEdit / AM4-Edit panel display.** Useful but **not authoritative**: editors cache UI state (the stale-editor example above). If front panel or `get_param` disagrees with the editor, the editor is wrong. Reload the preset in the editor to force a fresh read.

When writing a hardware-verification task, name which source the maintainer should read. Do not accept "checked the editor, looks right" when the question is "did the write actually land."

## Driving the device: CALL THE REAL MCP TOOLS

**When this session has `mcp__mcp-midi-control__*` tools available, USE THEM. That is the default and
it is not optional.** Every device read, write, upload, delete and probe goes through the registered
tool, called directly, exactly as an end user's agent would call it.

**Do NOT hand-roll a `StdioClientTransport` script to spawn a second copy of the server.** It is worse
on every axis that matters:

- **It is not the shipped path.** The point of dogfooding is to exercise the same tool descriptions,
  input validation, refusal text, gates and receipts the user's agent hits. A bespoke script routes
  around the surface being tested, so a defect in that surface cannot be found.
- **It fights for the MIDI port.** The session's own server already holds the device. Spawning another
  produces port contention, false "device not visible" scans, and a stalled queue.
- **It is slower and it hides the finding.** Two dogfood gaps this project has actually shipped were
  found by CALLING the tool and reading what came back: an argument that did not exist under the name
  assumed, and a capability (ghost-note dropping) that is reachable in the library but has no argument
  on the tool at all. A script importing the internal function would have "passed" both.

**The narrow exceptions**, and they are the only ones:

1. The session genuinely has no MCP tools (headless `claude -p --tools ""`, a committed gate script,
   CI). A gate must be self-contained, so `scripts/verify-*.ts` and `launch-verification.ts` spawn the
   server on purpose.
2. You are testing server STARTUP itself (registration, the `tools/list` payload, the instance lock).
3. The MCP path is broken at a lower layer and a direct-import probe is the diagnostic that localises
   it. That is a debugging step, never the verification.

If a tool refuses, or an argument is missing, that IS the dogfood result: report it and fix the tool
rather than reaching past it with a script. A workaround in `scripts/_research/` leaves the product
exactly as broken as it was.

## Rebuilding for Claude Desktop testing

Claude Desktop launches the MCP server from the **compiled workspace build** (`node packages/server-all/dist/server/index.js`), not the TypeScript source. The dist is loaded into Node once when the child process spawns; overwriting `src/` does NOT reach the live server.

**If the maintainer will test via a Claude Desktop conversation, do all three or the test runs against stale code:**

1. `npm run preflight` (build + typecheck + test + lint all pass)
2. Tell the maintainer to fully quit and relaunch Claude Desktop (closing the window leaves the MCP child alive in the tray).

If you only changed `scripts/`, `docs/`, or `samples/`, preflight is enough. **Default at session end:** if any TypeScript under `src/` changed and the next user step is Claude Desktop testing, run `npm run build` and surface the relaunch reminder.

## Living documentation, update before declaring complete

The general principle (update docs in the same session as the underlying change) is in global CLAUDE.md. This table names which docs are "living" for this project:

The private-tracker rows below describe the maintainer's gitignored operational notes; they are not part of the public tree but still need same-session updates.

| Doc | Update when... |
|---|---|
| The private state doc (and its per-device shards) | Any substantive session. Device-specific writeups go in the matching device shard; cross-device + primitives + MCP-architecture stays in the main state doc |
| The private prompt-coverage doc | A new MCP tool ships, a protocol decode lands, or maintainer testing surfaces a new user prompt pattern |
| The private per-device hardware-task lists | A hardware task completes (mark ✅) or a new hardware action is identified |
| The private backlog | A new backlog item is identified, ships, re-scopes, or is superseded |
| Per-device SYSEX-MAP (in fractal-midi) | A new protocol decode is confirmed against captured bytes; cite capture path + byte offset |
| The private session log | A session produces a chronological-worthy finding |
| The private decisions log | A non-obvious architectural or library choice is made |
| The private tool-archive notes | A registered MCP tool is removed (record the capability + revival path) |
| **Primitives corpus** in fractal-midi | An encoding primitive is discovered, refined, or ruled out. Same-session: add the entry + golden case in `scripts/primitives-verify.ts` |
| **`fractal-midi/scripts/ghidra/README.md`** | A new Ghidra script is added |
| **`captured-artifacts.md`** | A new decompile dump or capture-of-interest is produced (public in the codec repo, private here) |
| **`docs/contributing/devices/<id>.md`** | Any change to what that device can do or what it needs. A capability ships, moves status word, or is gated; evidence lands from a contributor; an ask closes or is added; the descriptor's `support_tier` or `verification` changes. Same session, no exceptions: a device page that lags its descriptor fails preflight (`scripts/verify-contribution-guides.ts`). The filename IS the descriptor id, so coverage is a set comparison |
| **`docs/contributing/README.md`** | A device is registered or removed; a device's support tier changes; a device's top-ranked ask changes. The device index table must carry exactly one row per registered descriptor, and its tier column is checked against the descriptor |
| **A descriptor's `capabilities.support_tier` / `verification`** | Hardware evidence lands, or a capability is gated or un-gated. **Every registered descriptor must declare `support_tier` explicitly**; relying on the dispatcher default is a preflight failure. A tier that contradicts its own `verification` prose raises a preflight warning for the maintainer to resolve |
| **`docs/contributing/{TIERS,SAFETY,EVIDENCE,SUBMITTING}.md` and `tools/`** | The contribution ladder, the port-exclusivity rule, the evidence vocabulary, or a capture tool's workflow changes. `SAFETY.md` is the CANONICAL port-exclusivity statement; other docs link it rather than restating it |
| **Editor RE methods** in `packages/fractal-midi/docs/capture-guides/` | A Fractal-editor reverse-engineering technique changes. This directory is codec-domain only now; contributor guidance lives in `docs/contributing/` and the old location is a redirect stub the gate keeps small |

## Do Not
- Do not use AM4-Edit as a dependency or requirement.
- Do not hardcode preset-location values; always use A01-Z04 naming via `parseLocationCode` / `formatLocationCode`.
- Do not skip the safety read before any write.
- Do not guess parameter names; verify against the manual or sniffed data.
- Do not issue any preset-store / save-to-location SysEx from `scripts/probe.ts`. Probe is read-only forever.
- Do not auto-save after `apply_preset`. Saves require an explicit save phrase from the user ("save this", "put it on M03", "keep it"). `apply_preset` is reversible (switching presets discards the working buffer); save is not.
- Before overwriting a non-empty preset location, read the current contents, surface what's there, and ask. Saving to an inactive location is a real workflow; there is no ubiquitous "scratch" location, so don't assume one.
