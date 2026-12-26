# Changelog

All notable changes to MCP MIDI Control are documented here.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versioning follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Each released version has one entry here, one `v<x.y.z>` tag and one GitHub
release. Fixes ship as patch releases.

## [0.10.3] - 2026-12-XX

**Fixes from issues #27 and #40, and a one-click release process.**
Simulator-tested; not yet re-run on hardware.

- **The Axe-Fx III verify probe no longer reports a false `set_block` pass**
  (#27). It sent the insert without a cell-select and passed when a Drive
  existed anywhere, so on the III it could replace the block at the cursor.
  It now selects the cell, inserts, and passes only when the live grid
  read-back shows the Drive in the asked cell and every other cell unchanged.
  It skips when that cell is occupied. The same applies to `fm3:verify` and
  `fm9:verify`.
- **Kill Dry takes ON/OFF on the FM9** (#40). `delay.killdry`, `reverb.killdry`
  and the multitap/megatap ones accepted only 0/1. Two-option switches the
  FM9 leaves unnamed now take the OFF/ON names the FM3's editor data gives
  the same parameter. The wire value is unchanged.
- **Presence on a Class-A amp points at High Cut** (#40). The `apply_preset`
  warning that drops `amp.presence` on a Class-A type now says to set
  `amp.pahicut`, the knob the panel shows in its place.
- **Mac installs follow a `stable` branch** that moves to each release, so
  `git pull` gets the latest release rather than work in progress. See
  docs/INSTALL-MAC.md.
- **Docs:** links to the separate `fractal-midi` repository, which is not
  public, now point at `packages/fractal-midi/` in this repository.

**Maintainers:** a release is now a small PR titled `x.y.z: summary`; merging
it tags, builds the ZIPs, creates the GitHub release, publishes `fractal-midi`
to npm with trusted publishing, and moves `stable`. See docs/RELEASE-RUNBOOK.md.

## [0.10.2] - 2026-12-09

**Gen-3 fixes (FM9, Axe-Fx III, FM3), from issue #40 and the 0.10.1 re-run
in issue #23.** Simulator-tested; not yet re-run on hardware.

- **`apply_preset` writes a block's type, model and mode before its knobs,**
  and a delay's ratio before its feedback. On the FM9 a type written after
  the knobs reset them, and the feedback drifted when the ratio came last.
- **`apply_preset` reads every written param back** after the build. One that
  did not hold makes the build `ok:false` and the warning names it
  (`reverb.time sent 15, reads 20`). Before, the build said `ok:true`.
- **A scene can no longer go silent under `ok:true`.** If a scene's status read
  does not list Input 1 or Output 1, the engage is still sent, and the build
  fails naming the block if the unit still does not list it.
- **The second Dyna-Cab slot is unmuted** when the spec configures it and sets
  no `mute2`; the receipt says so.
- **`routing[]` can name placed shunts** (`shunt`, `shunt_2`, or an explicit id).
- **CPU is read correctly.** The `fn=0x01 sub=0x2E` reply carries the CPU load
  as a float in its preset-status payload; the old decode read a slice of that
  float, so it was right only between 32 and 64 %. The new decode matches every
  panel reading on record: Axe-Fx III 20.0 % (old 72 %), FM9 14.5 % and 14.7 %
  (old 58 %) and 35 %, and all 12 FM3 calibration points. `get_preset` reports
  `live_meters.cpu_percent` on the III, FM3 and FM9 again.
- **The output meters are gone.** The two bytes reported as left/right output
  levels were the low bits of that float, not meters. Scene-leveling guidance
  no longer relies on them.

**`fractal-midi` (codec API change):** `parseGen3LiveMeters` now returns
`{ cpu_percent? }` only (no `output_left` / `output_right`); new
`parseGen3CpuPercent`.

**Contributor docs:** the device index says which units the maintainer owns
(the AM4 and Axe-Fx II among the Fractals); FM9 fresh build, `set_channel`,
read precision and the stored block list are marked confirmed from issue #23.

**Release tooling:** `npm run release:bump -- <x.y.z>` moves every workspace
package and the lock file to one version, and a merge of a release commit to
main now tags, releases and publishes on its own (see `release-on-merge.yml`).

## [0.10.1] - 2026-12-08

**Gen-3 fixes (FM9, Axe-Fx III, FM3), from the FM9 firmware 12 SESSION-1
re-run in issue #23.** Untested on hardware.

- **`apply_preset` no longer leaves scenes silent.** Input 1 and Output 1
  are now held engaged on every scene, and a build that places them checks
  every scene. On the FM9, scenes 5 to 8 of a fresh build came up with both
  bypassed. A default build takes about a second longer.
- **`get_param` / `get_params` `<block>.bypass` read the active scene's
  bypass**, from the same status read `set_bypass` verifies against. The FM9
  reported a Drive as engaged on a scene where it was bypassed.
- **A read with no channel uses the block's active channel** when the value
  differs across channels, and says which (`channel`, `note`), instead of
  refusing. The tool already promised this.
- **FM9 `get_preset` leaves out `cpu_percent` when no block is placed**
  (nothing, or only Input / Output), with a warning. It read 58 % against a
  panel 14.5 % on an empty preset; populated presets matched the panel.

**`agent-sweep` runs from inside a Claude session.** Its child `claude` now
allows the sweep's own MCP server explicitly, so a run started from Claude
Desktop or Remote Control no longer has every tool call refused.

## [0.10.0] - 2026-11-27

**New tool: `set_channel`.** Switches a placed block to another channel on the
active scene: AM4 (amp / drive / reverb / delay, acked on the device echo) and
the Axe-Fx III / FM3 / FM9 (the fn=0x0B select the FM3 confirmed, checked by a
fresh status read). The Axe-Fx II refuses it on purpose, because its channel
select also moves other scenes; the VP4 keeps it gated.

**Akai MPC One G2: projects on the card.** Untested on the unit.

- **`get_preset` on a project reports the track mix** (`mpc_project`): per
  track the kind, level in dB, pan, mute, instrument and preset, inserts, the
  returns it feeds and its MIDI out. An outputs strip whose two stored copies
  carry different inserts is flagged. A project too big for one response keeps
  every track and drops the detail from the last ones, and says where.
- **`apply_preset(target_location = a project)` edits it in place:** track
  level, pan and mute, sequence name and tempo. Only the listed rows change,
  and every other byte of the project stays as the unit saved it. Without
  `save_authorized` it is a preview. A write backs up the old file
  (`list_backups`), refuses if the file changed since it was read, and checks
  the re-read before replacing the file. No new tool.
- `MCP_MIDI_BACKUP_DIR` names another backup folder.

**Gen-3 fixes (Axe-Fx III, FM3, FM9), from community PR #24, FM3 firmware 12
hardware.** Untested on the III and FM9.

- **Knob tapers follow the editor typecode.** A `0x52` row is a 0..10 knob
  whatever window it states, and a `0x4X` row is log10 over its window, so
  about 200 params per device (PEQ frequencies among them) now land where the
  panel puts them. On the III, 20 knobs that stated another window now read
  0..10, and the wah Q recipes encode.
- **Values read at the precision the panel prints**, instead of always two
  decimals: delay times as whole milliseconds, mixes as `18.4`, input trim
  as `1.000`. The decimals come from the editor typecode, which matches what
  the Axe-Fx II's own panel prints on 398 of 413 params. Changes 615 to 724
  params per device.
- **FM3 `save_preset` refuses a location other than the loaded one** before
  sending anything. The FM3 overwrote the loaded preset instead.
- **`get_param` warns when the block is not placed**, since the value is then
  only what that block last stored.

**Saving from `apply_preset` is gated like `save_preset`.** With
`target_location` and `save_authorized`, an occupied location is now refused,
naming the preset it would replace, until `confirm_overwrite: true`. Nothing is
sent on a refusal. Before this, an AM4 hardware run showed the build replacing
a stored preset with no question asked. A fresh build replaces the preset
even at the loaded location, so that is gated too; an audition never is.

**AM4 fixes, hardware-confirmed on the AM4.** Amp bypass works per scene
from `set_bypass` and `apply_preset` (the register is a real bypass, not the
input boost). `import_preset` no longer reports a false mismatch. `set_bypass`
on a block that is not placed refuses instead of reporting success.
`get_preset` returns the active channel by default (`include_channel_state`
for all four). "USA IIC+" and similar amp names resolve. `get_param` echoes the
channel it read when one is named. A channel that only an unlisted scene uses no longer warns as
inaudible.

**AM4 `get_preset` reports what is in the working buffer.** `is_dirty` is now
the AM4's own "edited" flag, the same one the switch-preset guard reads, so it
sees edits from the front panel, AM4-Edit and other server instances (it used
to count only this server's own writes). `is_dirty_source` says which answered.
`name` is the working buffer's name, so an unsaved build shows its own; the
name stored at the location appears as `stored_name` when the two differ.
Hardware-confirmed on the AM4.

**Dotted and triplet tempo spellings keep their modifier on every Fractal.**
On the AM4, `"1/8."` used to resolve to plain `1/8`, silently dropping the dot.
`"1/8."`, `"1/8 dotted"`, `"dotted eighth"`, `"1/8d"` and `"1/8t"` now resolve
to the roster's `1/8 DOT` or `1/8 TRIP` on the AM4, Axe-Fx II and the gen-3
family. A dotted or triplet division the roster does not have is refused.

**AM4 filter, amp, chorus and phaser `mode` no longer replaces the block's
type in the server's memory.** Setting `filter.mode` to BANDPASS on a Touch-Wah
made every later wah knob refuse as "not exposed on filter.type wire 1" until
the type was written again. Only the volume/pan block uses `mode` as its type.
Hardware-confirmed on the AM4.

**`apply_preset` keeps a device's own param name.** The AM4's `filter.resonance`
was rewritten to `filter.q` by a cross-device alias and then dropped, so the
auto-wah recipes never set resonance. A name the block already has now wins
over an alias, as it already did in `set_param`. The AM4 auto-wah recipes also
set `mode: BANDPASS` (the LOWPASS default barely sweeps); the Hendrix recipe
uses values tuned by ear on an AM4.

**A per-channel `color` in an AM4 `apply_preset` amp is accepted**, as the
guidance says, and sets that channel's LED colour. It was refused as an
unknown param. Hardware-confirmed on the AM4.

**Axe-Fx II: writing Output, Controllers or Input Noise Gate params no longer
warns that the block is not placed.** Those blocks are in every preset.

**Axe-Fx II: values read and set the way the front panel shows them,
hardware-confirmed on an XL+.** The II prints its own display text in every
parameter read, so the server read every block of all 767 stored presets
(read-only) and probed the params the presets never varied on the working
buffer (written, read, restored, nothing stored): 10,631 distinct readings of
916 params. 508 params were recalibrated to match them: range, log or linear
taper, unit, and how the device prints the number (decimals or significant
figures, rounded or truncated). Words the device shows are returned as words
(`INFINITE` at the top of the compressor ratio, `OFF`, `LFO1 SYNC`) and accepted
by `set_param`. Whole-number params such as tap count (1..40, the device's own
limits) refuse a value between steps instead of rounding it. 40 selectors
gained their names: tempo divisions, resonator modes and chords, scale notes,
and the cab list (`FACTORY 1`..`189`, `USER 1`..`1024`, `SCRATCHPAD1`). Against
those readings, scored exactly (our value must be the number the panel
shows), wrong values drop from 2,396 to 129, wrong `set_param` round-trips
from 1,333 to 35, wrong selector names from 401 to 16, wrong units from 124
params to 1, and raw unconverted values from 1,968 to 417. 548 params got
better. The misses left are one printed step on 21 params, where the device's
own arithmetic differs from any formula in the fifth digit. A preflight gate holds every recalibrated param
to the device's readings. The AX8 shares this calibration, measured on the XL+
only.

**AM4 firmware 2.01 / 2.02 support.** Read from the AM4-Edit 1.00.09 editor
cache, symbol table and layouts. Every existing parameter id is unchanged.
- New amp types: Deluxe Tweed Normal, PVH 6160 Block Clean, Brit JVM Crunch.
- New chorus types: Japan CE-1 Chorus, Japan CH-1, MX234, Small Copy,
  Japan CE-2 Bass, Rockguy, MX134 Stereo.
- Types renamed in place keep resolving by their old names: Deluxe Tweed →
  Deluxe Tweed Bright; Vibrato 1 → Vibrato; Vibrato 2 → Japan CE-1 Vibrato;
  80s Style → 80'S Style.
- New chorus controls: Delay Range, Low, High.
- The flanger's LFO Quantize resolves by that name.
- Reverb expert values match the 2.02 display: Mic Spacing (`pickup_spacing`,
  alias `mic_spacing`) reads 0-200 cm and Early Decay 0-200% (it read half the
  panel value). Hardware-confirmed against AM4-Edit.
- AM4 reads of small log-scaled values keep their decimals: reverb Q reads
  0.707 (was 1), High Decay 0.19 (was 0), modulation rate 0.1 Hz (was 0).
- Six AM4 time controls read their real minimum, not 0: reverb Release Time
  (1 ms), phaser Attack (10 ms) and Release (1 ms), compressor Time (1 ms),
  filter Attack (1 ms) and Release (20 ms).
- Stepped AM4 knobs read their real setting. Reverb Density, Voice 1/2 Shift,
  Springs and Tone Type, drive Bit Reduce and Diode Quantity, delay Bit
  Reduction, phaser Feedback Point, filter Order and amp Tubes store a whole
  number, but reads treated it as a fraction, so Density always read 4 and
  Voice Shift -24. Hardware-confirmed on Density and Voice Shift. Chorus
  Number of Voices reads and sets 2, 4, 6 or 8 (it read 1-4).
- Seven AM4 knobs read the 0-10 position the panel shows: chorus Drive, amp
  Clarity and Hardness, reverb Dwell, delay Lo-Fi Drive and Sweep Resonance,
  filter Sensitivity. Reads used a log curve over a wider range while writes
  already sent the knob position, so a value set did not read back the same
  (chorus Drive 2.33 read 2.5). Hardware-confirmed on chorus Drive.
- Chorus Delay Range reads to two decimals (3.85 ms, was 4).
- Stored-preset reads (`get_preset` with a location) decode the stepped knobs
  above the same way. A stored Density 8 read 4.
- AM4 reads keep the decimals AM4-Edit shows: percent to 0.1 (Grid Bias 44.5%,
  was 45), Hz to 0.1 below 10 kHz (16.8 Hz, was 17), ms to 0.01 below 1 s
  (B+ Time Constant 7.50 ms, was 7), small-range values to 0.001 (Preamp
  Bias 0.078 and Harmonics 0.483, were 0) and Negative Feedback 5.30 (was 5).
- AM4 writes that landed at the wrong value now land where asked. A write of
  6 to Speaker Low Reso stored 0.25, because a few controls store a different
  internal range than their unit implies. Fixed: Speaker Low/Hi Reso and
  Drive, Definition, phaser Tone and Feedback, filter Sweep Shape, tremolo
  Trigger Phase (0-360°) and cab Distance (0-24 cm, was a 0-100% knob).
  Drive Sample Rate is 48 Hz to 48 kHz (was 0-100%).
- AM4 Drive-style knobs now write the value asked for. A write of rotary
  Drive 4 showed 3.01 in AM4-Edit, because these 15 knobs show a 0-10
  position over a log range. Fixed: amp Clarity, Hardness and Cab Mic Preamp
  Drive (now down to 0.00), reverb Dwell, delay Lo-Fi Drive and Sweep
  Resonance, chorus, flanger, rotary and wah Drive, flanger Bass Focus, wah
  Resonance, filter Resonance and Sensitivity, and drive Slew Rate.
- AM4 drive Bias now sets the editor's Bias (-1..1); `drive.bias` used to
  move Clip Shape. The register is renamed `drive.clip_shape`, the
  Sample Rate register `drive.sample_rate`, and the old names `drive.bias` /
  `drive.slew_rate` now reach Bias and Slew Rate as AM4-Edit labels them.
- AM4 compressor Level reads back correctly (-20..+20 dB; it read 30 dB
  low). Level is now settable on reverb, tremolo and Parametric EQ, Bypass
  Mode on reverb, flanger, phaser, filter, tremolo and enhancer, and reverb
  Kill Dry.
- AM4 selector names fixed against AM4-Edit 1.00.09: DynaCab cabs 24/25 are
  2x12 5153 Stealth then 2x12 65 Bassguy (the order changed since the
  previous AM4-Edit; a request for Bassguy loaded Stealth; front panel
  confirmed), reverb Low/High Cut Slope are 6 / 12 dB/OCT, Spring Type
  Parallel / Series-Parallel, Pre-Delay Tap Input / Output, delay Depth
  Range Low / High, and the gate Detector Type, gate Knee and Vol/Pan Input
  Select rosters are complete.
- AM4 `set_param` on the speaker curve (amp Low/High Freq, Low/Hi Reso, Low Q,
  Hi Slope) warns when DynaMatch is On: the AM4 resets those six to the
  cab-matched curve the next time the amp block is selected, so set
  DynaMatch Off to keep a value.
- Ranges corrected from the AM4-Edit cache: drive Dry Level 0-200%, reverb
  Size 1-100% and Pre-Delay 0-1000 ms, delay Time 1-8000 ms, flanger
  Feedback ±99.5%, Stereo Spread ±200%, Min/Max Time 0.34-2 / 2-20 ms,
  phaser Bias ±1, compressor Dynamics and Transients ±10, duty cycles 1-99%,
  tremolo Shape 0.1-99.9% and Width 0-400%, gate Attack/Hold/Release and
  Low Cut, Vol/Pan Threshold, Attack and Release, rotary Drive 0-10.
- Selectors that were plain numbers or two-way switches now take their real
  names: phaser Order (2-12), Mode, Direction, Type, LFO Mode, Reset on
  Bypass, Quantize; flanger Auto Depth (Off/Low/Med/High), Phase Reverse,
  Thru Zero, Bypass Reset, Cut Slopes, VCO Response, LFO Quantize; filter
  Order, Mode, Detector Source, Phase Invert, Quantize; enhancer Phase
  Invert; delay LFO targets, Sweep Filter and a 48 dB/oct cut slope; reverb
  pitch Direction and Position; PEQ slopes; tremolo Crossover Slope; Vol/Pan
  Taper.
- The amp's internal waveshaper high-pass and the gate's sidechain Low Cut
  use a log curve, as the editor's other frequency controls do. Confirmed
  on hardware for that control type: amp High Cut Frequency reads 32999 Hz
  and Depth Freq 250 Hz, matching AM4-Edit.
- New globals: Home Page Style, the Tap 1+2 / 2+3 / 3+4 footswitch combos,
  the mode-select CCs and Mode Via CC Value.
- 26 CC assignments accept "Pedal 1" / "Pedal 2".
- The new types expose the knobs the editor shows for them.

**Codec (`fractal-midi`).** `buildGetParameter` is removed. Its frame was the
typed SET with a zero value, so it set the param to 0 instead of reading it.
Read through the fn=0x1F bulk read. The FM3 live-grid decode gains an inline
golden from the multi-row "Harmonic Voltage" capture in community PR #10.

## [0.9.1] - 2026-11-15

**Fixes for the gen-3 Fractal family (Axe-Fx III, FM3, FM9), from community
reports.** All untested on hardware unless a report already confirmed it.

- **Set by name sends the right model.** Every selector each device's own
  editor cache defines is now named from that cache (546 on the III, 507 on
  the FM9, 508 on the FM3). The III and FM9 lists had named the wrong ordinal
  in places: every LFO type from ordinal 6, `delay.model` from 22, and
  `pitch.tempo`, which was one off (issues #13, #8). Tempo divisions such as
  "1/8 Dot" can be set by name, and `translate_preset` keeps them.
- **`set_block` places every grid block.** Its list of block names came from
  the AM4 and Axe-Fx II only, so blocks those two lack (Pan/Tremolo, Ten-Tap
  Delay, Multiplexer, IR Player, Send / Return and others) were refused before
  reaching the device, and short names such as "vol_pan" worked everywhere but
  here (issue #35).
- **`set_param` encodings** (issue #32): semitone parameters land on the
  whole step asked for; Phaser Order is set by the stage count the panel
  shows; parameters the device defines no range for refuse instead of sending
  a raw number the unit ignored.
- **Reads** (issue #35): the Resonator and Looper are split by each device's
  own channel layout, so their last parameters read; knobs whose range is not
  0..10 no longer claim that unit; a write to a block that is not placed, or
  has no input cable, carries a warning; `include_channel_state` on the live
  read says it covers channel A only instead of ignoring the flag. The FM3
  names cab IRs on read (issue #22).
- **`find_compatible_types`** names the amps its table does not cover instead
  of dropping them (issue #20).

**Tool surface.** An unknown tool argument is refused with the valid names.
`scan_locations` no longer reports a short default page as the first of
several. An unknown-port refusal lists each device's id. `describe_rig`
reports ports no device matched.

**Docs.** The 0.6.0 entry below says a macOS `.mcpb` ships; no release has
attached one, and macOS installs from source (`docs/INSTALL-MAC.md`). The
probe wrappers ask for a GitHub issue instead of an email, and device pages
absorb the community hardware reports (issues #20, #22, #23, #25, #31).

## [0.9.0] - 2026-11-13

**One new device, and much deeper reads on the rest of a live rig.** Each
item below is described by what was read off or confirmed on real hardware.

- **Akai MPC One G2 (new).** `switch_preset` selects a sequence of the loaded
  project over USB with the unit running standalone, confirmed on MPC OS 3.9.1.
  The MPC is a two-mode device and the server tells the mode from the port
  list: standalone answers Program Change, Controller Mode mounts the SD card
  and the internal storage and ignores it. In Controller Mode `scan_locations`
  lists the projects on both volumes and `get_preset` reads a project's
  sequences. Nothing is written to the card.
- **Boss RC-505mk2.** With the unit in storage mode, `scan_locations` says
  which memories actually hold loops, and `get_preset` returns the tempo, each
  track's loop length and settings, the ASSIGN table, and the unit's MIDI
  menu, including the channel it listens on for a memory recall.
- **Boss VE-500.** Reads user memories, and a recall is confirmed by reading
  the unit back.
- **Arturia MicroFreak.** A byte-exact stored-preset write (`import_preset`),
  confirmed across a 512-slot send, with the preset name and category carried
  as explicit arguments. MIDI Control Center project archives are a preset
  source.

**A rig's songs are data the agent can read.** `describe_rig` now returns the
setlist with a plan per song beside the devices and their cabling,
`edit_rig` takes more operations, and a read-only Rig Console renders the
same data as a page. Song import fetches any part of a tab, not only drums.

**The Fractal AM4 reads a stored preset in full without loading it:** every
placed block's values on all four channels, the slot order, and each scene's
channel and bypass. The live read now returns the preset name, keeps a second
instance of a block (two drives) instead of dropping it, no longer reports a
bypass state for the amp, which has none, and reads a named channel without
switching to it. `switch_preset` reads the loaded location back, so a switch
the unit echoed but did not perform is reported as not changed.

**Gen-3 Fractal fixes from community reports (Axe-Fx III, FM3, FM9).**
`set_block` sends the cell-select before every grid insert, not only on the
FM3, so a block lands where it was asked for instead of on the cursor cell.
`set_param` honours `channel`; `apply_preset` applies `scenes[]` and scene
names. Type selectors are read through the bulk read. The tempo-division
table is complete and in the right order, delay model names and cab IR names
are device-true, and grid cables follow one position law on every grid. A
stored read no longer overflows the stack, stored blocks are named from the
grid, the dirty gate no longer fires on every read, and short block names
("vol_pan", "ring_mod") resolve. `switch_preset` no longer drops the bank
above 127, and the Axe-Fx II detector no longer claims an Axe-Fx III. The
FM3's Windows serial path and `save_preset` across a power cycle are now
confirmed by an owner on firmware 12.

**Hydrasynth** gains stored-patch reads, saves whose receipt is read back from
the unit, and a byte-exact preset import. **Axe-Fx II** `apply_preset` places
only what differs and can retune an existing preset atomically.
**Circuit Tracks** reads its per-project reverb and fixes the pattern pool
read.

**Connections.** A device whose port could not be opened no longer holds its
lock, which had blocked a second MCP host for hours. The generic send tools
accept an exact output port name, including a port with no matching input.
The server runs on version 2 of the MCP SDK.

## [0.8.0] - 2026-08-03

**A tool result over 50,000 characters is not delivered to the model at all.**
The host substitutes a stub pointing at a sidecar file an MCP-only client has
no way to open, so the call returns nothing and nothing says so. The cliff was
measured to the character rather than estimated, and five read tools were found
past it: `describe_device`, `list_params` (on ten of sixteen devices, and over
even on a correctly narrowed single-block call), `lookup_lineage` at 219,171
chars on one amp roster, `list_backups` at 212,623, and `get_params` at 208,649
on a whole-catalog read. On the deepest-catalog devices `list_params` had never
once returned an answer the model could read.

Each is now bounded, and bounded differently depending on what a page costs.
`list_params` gained a three-scope projection: no filter returns a per-block
census, a `block` filter returns match-time rows, and adding `name` returns the
full detail including enum tables. `lookup_lineage` and `list_backups` fit their
rows to a budget and page the remainder through `truncated` / `next_offset` with
a new `offset` argument. `get_params` instead REFUSES a batch over 100 queries
before sending a single frame, because a batch read has already spent the wire
by the time there is a response to trim. Four size gates now run in preflight,
and a response that gets shortened has to say so.

**A correctness bug surfaced underneath the size work.** 112 AM4 parameters told
the agent they applied to any amp type while `set_param` refused those same
writes as type-gated; `amp.fat` read as universal and is exposed on nine of 248
amps. A May correction to the predicate had never reached the prose describing
the same rule, and the two had diverged silently for months.

A related misreport in the same surface: a parameter whose exposure depends on
a sub-mode, not on the amp type, was described as applying to only the handful
of amps its special-case editor page names. The AM4's graphic-EQ bands read as
applying to four of 248 amps when they are available on most, because exposure
in the editor's own layout is a disjunction over conditions and only one of
them was being read. Confirmed on hardware in both directions: the bands are
present on amps the old rule excluded, and the genuinely type-gated knobs it
was right about still refuse.

**Safe-edit gaps closed on the Axe-Fx II.** Saving to a location other than the
one being edited now refuses until confirmed, and says plainly that this device
cannot read what is stored there rather than implying a check happened;
previously the store landed and the caution rode the receipt, which is a warning
after a flash write rather than a gate. `scan_locations` reads each name by
switching to that preset on this device, so it now sits behind the same
buffer-dirty guard as `switch_preset`; previously it walked up to 64 presets and
discarded unsaved edits without a word, while the single navigation after it
warned about doing exactly that. The AM4, which reads a stored name without
moving, is deliberately not gated.

**Gen-3 block placement and bypass** resolved a block by matching the
descriptor's slug against display names and group codes, so blocks whose slug
and display name differ never resolved at all: 23 of 50 advertised slugs on the
Axe-Fx III, 22 of 49 on the FM9 and FM3, 21 of 46 on the VP4. Fifteen per device
are now reachable, including `graphic_eq`, `gate_expander`, `volume_pan` and
`multitap_delay`, and are marked hardware-unverified on their device pages
rather than shipped silently as confirmed.

**The regression harness had been scoring a live outage green.** A tool result
the host refused to deliver satisfied every assertion a case owned, and
`must_call` was satisfied by a call that returned an error. Both now fail.
`apply_preset` also silently stripped unrecognised `overrides` keys, returning
success for a write that never happened.

**The release bundles no longer carry a hand-maintained package list.** Both
the Windows ZIP and the `.mcpb` extension used to name the workspace packages
they bundled, which is how the VE-500 and RC-600 shipped MISSING from the ZIP
for two releases: nothing in the pipeline ever booted their code paths against
a real extracted bundle. Both now derive from the server's own dependency
closure, a gate asserts no hardcoded list remains, and each artifact is
extracted to a directory with no repository ancestor and driven over MCP so a
missing package cannot be masked by resolving back into the checkout.

Also: all 55 tools gained a human-readable `title`; `tools/list` shrank while
adding them; auto-wah recipes were sending percent values into a parameter
declared in counts and selecting the LFO-swept wah rather than the envelope
one; and the Axe-Fx II pitch shift range was declared over the wire domain,
which is why no downward interval was expressible.


New device family: **Arturia Freak**, as one brand-level SysEx codec plus a
per-device config factory, the same shape as the modern Fractal family. The
**MicroFreak** is hardware-confirmed on firmware 5.0.0: stored preset-name
reads and full preset dumps, Utility/global settings that read AND write over
SysEx (so the server can set the device's MIDI channel, sync source and thru
instead of walking someone through a menu), Program Change preset recall
(0-based, which Arturia's manual does not document at all), and the complete
21-entry CC map from the manufacturer's own Appendix D. Two limits are real
and reported rather than papered over: preset parameters are WRITE-ONLY,
because the device reports nothing back for them and its display does not
show incoming CC contrary to the manual, and there is no save path, because
the preset write protocol is undecoded. Plain Program Change reaches the
first 128 presets; the rest need the front panel until Bank Select is
decoded.

The **MiniFreak** ships alongside it at the weaker `generic-only` tier rather
than inheriting the MicroFreak's, and the gap is deliberate. Its CC numbers
are transcribed from a third-party mirror rather than read from Arturia's own
table, so every one of them carries a distinct `evidence_note` warning that a
wrong number will move a DIFFERENT parameter rather than fail quietly. Its
SysEx surface is absent entirely because its Arturia device-code byte is
unknown, and guessing a byte would address some other product, so the globals
and preset-name paths are structurally disabled instead of shipped broken.
That single unknown byte is the only thing standing between the MiniFreak and
the MicroFreak's full surface.

The two models' CC numbers COLLIDE with different meanings (cutoff 23 vs 74,
resonance 83 vs 71), so the tables are per-device, the port matchers are
model-specific rather than a broad Arturia match, and a regression test pins
the collisions so the tables can never be merged by accident.

Circuit Tracks' sample path is now pack-aware
(`list_samples` / `upload_sample` / `upload_kit` take a `pack` arg, matching
projects and patches), closing the cross-pack name-mismatch trap where a
project written to one pack could bind against another pack's different
sample pool; `get_preset` also reports `pattern_occupancy` across all 8
patterns so a project whose played pattern is intentionally silent no longer
reads as an empty/failed write. `import_songsterr` gained `project_plan`:
songs too big for one Circuit project (more than 8 pattern slots or 8 plays)
now come back chunked into an ordered sequence of projects that each fit the
device's limits.

**Patterns now carry their own note lengths instead of borrowing them from
whatever synth is receiving.** Mini-notation gains a `:len` suffix and a `_`
tie marker, so `"c3:4"` holds four steps, `"c3:16_"` ties a drone forward, and
`"c3:1/6"` is staccato. Before this, every authored note was a one-step
trigger, so a pad got its sustain from the receiving instrument's amplitude
envelope and became a blip the moment that instrument changed. Re-authoring
over an existing project now PRESERVES the note lengths and ties already in
it, per step and note, and an inherited tie the new arrangement no longer
reaches is dropped and reported rather than left as a setting the device
silently ignores; pass `preserve_template_gates: false` to deliberately
flatten. The underlying decode: the Circuit's gate byte is two fields, a
tie-forward flag in the top bit over a length in sixths of a step, settled by a
274-file census and then confirmed on hardware. Standard MIDI File import takes
note lengths from the note-offs it previously discarded, and the live-stream
realizer was rebuilt on one absolute timeline so a multi-step note can no
longer overrun its cycle and strand a note on. A full drum kit can also be
folded onto the Circuit's four internal drum tracks with
`apply_pattern condense_drums`.

**Songsterr import reaches any part of a song, and three defects that made
imported parts sound wrong are fixed.** Melodic parts now convert to pitches
(`pitch = tuning[string] + fret`) as a mini-notation row that `apply_pattern`
already parses; previously only drum parts converted. The drum map had been
built from Songsterr's notation legend and then used as a voice map, so tabs
using the General MIDI effect block (metronome clicks, sticks, scratches) grew
phantom percussion hits; those entries are gone and unknown numbers are now
reported rather than invented. Sticky dynamic markings are honoured across the
full range, so a passage marked `p` no longer renders as loud as one marked
`fff`. Grace notes no longer advance the measure cursor, which had been pushing
everything after them late.

**A wedged MIDI handle now recovers.** Two bugs in the shared MIDI transport,
both of which could leave a port held by a process that would not exit. First,
opening an input port creates a thread-safe function that holds a reference on
the event loop, so any process that opened an input and never closed it never
exited and sat holding the exclusive OS MIDI port; it was hard to find because
that reference is invisible to Node's own handle and resource introspection.
Second, the input port was closed before the output port, and a throwing input
close (possible on Windows for a handle interrupted mid-SysEx) aborted the
whole teardown and leaked the output port for the life of the process, so the
next connection attempt failed against the server's own leaked handle. That
second bug is the actual cause of the long-standing limitation that a wedged
server could not be recovered with `reconnect_midi` and needed a full host
restart. Both are fixed and guarded by a new preflight check.

**A tool parameter that the schema declares but no handler reads is now a build
failure.** `apply_pattern` advertised `midi_channel` and `drum_map`, validated
them, and then dropped both, while the entire downstream support existed and
worked. A tool schema is the contract an agent reads and trusts, so a parameter
that exists and does nothing cannot be detected from the outside, and neither
type checking nor the tool listing can see it. A static check now sweeps every
registered tool; the sweep found exactly these two and nothing else.

Eight community-reported GitHub issues investigated; seven fixed in code on
the modern Fractal family (Axe-Fx III / FM3 / FM9): a USB-MIDI cold-start bug
that made `fm9:verify` unable to run any write test, a stored-preset
amp/drive name roster gap (whole-preset reads used an older, incomplete
table than live reads), a firmware-12.0 classifier bug that mislabeled the
FM9's OUTPUT and MIXER param families, and a wrong-sign decode bug on 33
"semitone shift" params per device (the device stores these as a raw signed
int16 register, not the standard normalized wire field — read only, writes
were unaffected). Also closes a documentation gap where FM3 `set_block`
placement and grid routing had been hardware-confirmed by the community but
the project's own status docs still said otherwise, and cross-validates two
community-contributed device-synced parameter caches (Axe-Fx III fw 32.06,
FM3 fw 12.0) against the shared gen-3 model-name roster, merging clean
additions and documenting three families with genuine cross-firmware naming
conflicts rather than guessing. The eighth (#17) is a process question — how
to report FM9 test observations — not a code defect; it needs a reply, not
a patch.

Boss VE-500: the SYSTEM and global parameter region, 248 parameters covering
MIDI, USB, tuner, preferences and the input and output sections, moves from
hardware-unverified to **confirmed**. Three of them were written and read back
on hardware, and the result was corroborated by what the unit then did rather
than by the read alone: MIDI notes played on a separate synthesizer retuning a
vocal through the pedal's Pitch Correct block, end to end. Reading a STORED
user memory is confirmed at the same time, every one of its 874 parameters
answering at that memory's own address without recalling it and without
disturbing the edit buffer. Also documents a `save_preset` reliability caveat
found during dogfooding (a store-ack does not always mean the write persisted;
verify by recall) and a partial decode of the SYSTEM knob-target picklist
(3 of ~413 ordinals hardware-confirmed).

RC-505mk2 gains a third onboard CTL footswitch assign source and a
corrected SYSTEM*.RC0 MIDI section decode; Roland SPD-SX kit recall no
longer assumes GLOBAL CH is always 10.

### Added

- **Arturia Freak family** (`packages/arturia`): a brand-level Arturia SysEx
  codec (`00 20 6B` plus a device-code byte) and a `createFreakDescriptor`
  config factory. Adding a Freak is a config, not a descriptor.
- **Arturia MicroFreak**, community-beta, hardware-confirmed on firmware
  5.0.0: preset-name reads and full 146-packet dumps, Utility globals read
  (`0x43`) and write (`0x42`), 0-based Program Change recall, and all 21 CCs
  from the manufacturer's Appendix D. Preset params are write-only and there
  is no save path; both are reported by the tools rather than silently failing.
- **Arturia MiniFreak**, `generic-only`: a curated CC map and Program Change,
  with NO SysEx at all because its device-code byte is unknown. Every CC
  carries an `evidence_note` marking it transcribed and unvalidated.
- **`evidence_note` on `ParamSchema`**, surfaced through `list_params`: a
  per-param caveat about how well evidenced that param's wire ADDRESS is.
  Distinct from the ordinary unacknowledged-write case on purpose, since a
  param addressed by a wrong number silently moves something else instead of
  visibly doing nothing.
- **Circuit Tracks sample pack-awareness**: `list_samples` / `upload_sample` /
  `upload_kit` take a 1-based `pack` arg, reading/writing the SAME pack a
  project addresses. Hardware-confirmed on both, and on a nonzero pack the
  slot number is ADDRESSED rather than append-ordered: 63 slots were cloned
  onto a second pack and read back byte-identical, with an out-of-order write
  landing at its own index. The device flushes a pack's manifest 6 to 8
  seconds AFTER the transfer session closes, so the tools now say so: a
  read-back taken sooner reports a good write as missing, and this device has
  no erase.
- **Circuit Tracks `get_preset` pattern occupancy**: scans all 8 patterns
  (in-memory, no extra wire round-trips) and reports which hold content, so
  a silent played-pattern is distinguishable from a failed write.
- **`import_songsterr` `project_plan`**: chunks a song's play order across
  multiple Circuit projects when it exceeds one project's slot/play limits.
- **Roland SPD-SX `author_kit` merge-on-reauthor**: re-authoring an existing
  kit now MERGES over what's already there — an unnamed field (level, mute
  group, dynamics) keeps its current device value — instead of rebuilding
  from defaults. Closes a silent-data-loss trap where a one-wave swap
  flattened every pad's level to 100 and cleared mute groups. `author_kit`
  results report what a merge inherited (`merged.levels`, `merged.waveChanged`).

### Fixed

- FM9 `fm9:verify` probe: retried the first wire transaction once, closing a
  USB-MIDI cold-start drop that made every write test skip with "active
  preset number unreadable" (#18).
- FM9 stored-preset reads: amp/drive block-type names now fall back to the
  complete live-read roster when the whole-preset decoder's own table has a
  gap (confirmed: amp ordinal 132 "FAS Modern II", among others) (#16).
- FM9 device-true range generator: OUTPUT and MIXER param families no longer
  mis-swap on newer firmware caches; backfilled the missing display ranges
  that made the classifier's tie-break a coin flip (#19).
- Gen-3 (Axe-Fx III / FM3 / FM9) "semitone shift" params (`PITCH_SHIFT`,
  `PITCH_STEP`, `PLEX_SHIFT`, `SYNTH_SHIFT`, `REVERB_SHIFT`): reads no longer
  return the wrong sign past the range midpoint (#6).
- FM3 status docs (root + codec CLAUDE.md, SYSEX-MAP, server instructions,
  serial transport) now correctly reflect that `set_block` placement and
  grid routing are hardware-confirmed, not "still unconfirmed" (#9).
- RC-505mk2 assign SOURCE ordinal: CTL3 (35) decoded, sequential from
  CTL1=33/CTL2=34; a `SYSTEM*.RC0` MIDI section fix (the mk2 has no `B`
  leaf, so every field from `RxChRhythm` onward was mapped one letter off
  the RC-600-derived table it was inherited from) plus MeasureMode/
  MeasureCount/InputEnableMask/LoopSyncSw/TempoSyncSw decodes.
- Roland SPD-SX kit-recall Program Change now resolves its channel via
  `MCP_SPDSX_GLOBAL_CHANNEL` (device default ch10) instead of a hardcoded
  channel, for units whose GLOBAL CH is set differently.
- `set_params` (batch write) now carries the same BK-075/BK-076 phantom-
  param and routing-mask pre-flight as `set_param`: a batch write to a
  block that isn't placed, or is placed but uncabled, now surfaces a
  `validation_info[]` warning instead of wire-acking with no hint that
  the audible state didn't change. This applies to every device with a
  block-placement model (AM4, Axe-Fx II), not just one. Hardware-
  confirmed on both AM4 and Axe-Fx II.

## [0.7.0]

A new package, **OpenRig**, gives the agent a structured model of a whole
multi-device rig instead of just one device at a time: `describe_rig` now
returns a declared topology (nodes, cables, bindings) plus live validation
and drift against what's actually connected, and the new `edit_rig` tool
adds/removes/toggles cables by conversation. The agent also gains real ears:
`measure_loudness` reads BS.1770 LUFS and true peak from any OS audio input
(a modeler's own USB audio interface, a mic, a bus), so loudness-matching
across scenes or devices no longer depends on eyeballing a meter that may not
exist. Three devices get new or deeper support: Fractal **AX8** (a fractal-gen2
config) gains `apply_preset`/`apply_setlist`, Boss **RC-600** gets live
recall plus byte-confirmed storage reads, and Boss **VE-500** gains recall
plus a cataloged system-parameter surface. Novation **Circuit Tracks**
patterns and samples can now target any storage pack, not just Pack 1
(`list_packs` lists them by name). AM4 cabinet/leveling defaults moved from
guidance text into enforced executor behavior (BK-103b/c), closing a class of
"the agent was told the right defaults but didn't apply them" gaps. Also
fixes the release ZIP that shipped without the ve-500/boss-rc/roland-midi/
openrig packages (#15).

### Added

- **OpenRig**: a new package (`packages/openrig`) modeling a rig as typed
  nodes (devices) and edges (cables), with per-device capability declarations
  and editable cross-device bindings. `describe_rig` (existing tool,
  substantially expanded) now returns the declared manifest, a structural
  validator (dangling cables, illegal capability assignments, MIDI-loop and
  clock-well-formedness checks that account for which devices actually relay
  vs. consume a signal), and presence-only drift against what's connected
  right now. The new `edit_rig` tool adds or removes a cable, or enables/
  disables one, against the configured manifest (`MCP_RIG_MANIFEST`).
  Routing-aware: cycle and legality checks trace which port a signal
  actually arrives on rather than treating any drawn ring as a cycle.
- **`measure_loudness`**: real loudness sensing (BS.1770-4 LUFS integrated/
  momentary, true peak) from any OS audio input, not just devices with a
  built-in meter. K-weighting and gating verified against the BS.1770-4
  reference tables and cross-checked against an `ffmpeg ebur128` oracle.
  Feeds scene- and device-leveling workflows (match loudness across AM4
  scenes, an RC-505 loop against a synth, etc.) with a measured target
  instead of a guess.
- **AX8** (`packages/fractal-gen2`, model byte `0x08`): `apply_preset` and
  `apply_setlist` are un-gated (community-beta, hardware-unverified). The
  gen-2 apply executor is now parameterized by model byte across all ~25
  wire-builder call sites instead of hardcoding the Axe-Fx II XL+'s `0x07`,
  closing several latent AX8 write paths that had never actually been
  exercised.
- **Boss RC-600**: live recall plus storage reads (memory names, ASSIGN
  tables) decoded and byte-confirmed against real `.RC0` files.
- **Boss VE-500**: recall plus 248 SYSTEM parameters cataloged through the
  unified surface (no new tools).
- **Circuit Tracks**: `list_packs` lists storage packs by name; pattern and
  sample authoring can target any pack via `drum_binding`, not only Pack 1
  (the codec previously assumed a single fixed pack).

### Changed

- AM4 cabinet/leveling defaults (BK-103b/c): opinionated cab-polish and
  scene-leveling behavior is now enforced directly in the apply executors,
  not left to agent guidance text that could be skipped.
- AM4 DynaCab lineage corpus and cabinet/mic register selectors expanded;
  a stale duplicate DynaCab quad (wrong roster order) removed.
- The encoding-primitive corpus directory was renamed `cookbook` →
  `primitives` throughout the codebase and docs.

### Fixed

- The release ZIP was missing the `ve-500`, `boss-rc`, `roland-midi`, and
  `openrig` packages (#15); the bundling step now includes every workspace
  package the server composes.
- `apply_preset`'s declared `outputSchema` had drifted from its actual
  response shape (a field added without a matching schema update), causing
  MCP hosts that validate `structuredContent` client-side to reject
  otherwise-successful applies. A new gate (`verify-apply-output-schema`)
  strict-parses a maximal response literal against the schema so this class
  of drift fails preflight instead of failing silently in the field.
- Axe-Fx II cab parameters referenced by a non-active scene's channel are
  now resolved correctly instead of silently targeting the wrong channel.

## [0.6.1]

Maintenance and CI hardening. No new device capabilities: the codec, tools, and
server behavior are unchanged from 0.6.0 apart from one robustness fix.

### Fixed

- `list_midi_ports` no longer crashes on a machine with no MIDI backend (a
  headless environment with no ALSA sequencer, or a machine with no MIDI
  driver). It reports "no MIDI ports visible" gracefully instead, and a
  zero-ports response now names the pattern it had nothing to match against.

### Changed

- The macOS and Linux native-binary CI matrix now passes end to end, verifying
  the prebuilt N-API binary loads on darwin-arm64/x64 and linux-x64. The Linux
  leg skips the server-smoke suite (which needs a live MIDI backend the runner
  cannot provide); that suite runs on Windows and macOS.
- The preflight CI workflow mirrors the local-only gates (visual-table,
  control-char, RE-ledger, tool-annotation, preset-portability, FM9 verifiers).
- Removed em dashes from the authored Markdown documentation.
- Stopped tracking a large debug capture (kept locally, gitignored).

## [0.6.0]

The largest release since launch. Two entirely new device brands join the
roster: the **Novation Circuit Tracks** (a groovebox sequencer) and the
**Roland SPD-SX** (a sample pad), proving the descriptor model scales past
guitar gear into sequencers and samplers, and Boss support arrives on two
fronts: the **VE-500** vocal processor and the **RC-505mk2** Loop Station, a
looper that is both a live MIDI target and a mass-storage device the server can
author memories on. Underneath them, the transport abstraction was generalized
so a "device" can speak MIDI, USB-serial, or USB mass-storage (or resolve
between them at call time), the native MIDI engine was swapped for one that
ships prebuilt binaries (no compiler on any platform), and macOS gained a
one-click Claude Desktop Extension install. A new `describe_rig` tool gives the
agent a whole-rig overview, the first step toward configuring a multi-device
setup from one conversation.

### Added

- **Novation Circuit Tracks: a new first-class sequencer device.** Author
  drum grooves and melodic patterns by conversation and play them on the
  hardware. `apply_pattern` builds patterns two ways: live-streamed over MIDI
  clock, or authored into a `.ncs` project uploaded to a slot. Drum tracks,
  note tracks (synth 1/2 and the two MIDI-out tracks: chords, basslines,
  leads, routed by channel), per-step sample flips, micro-step buzz rolls, and
  scale-aware authoring are all supported. `import_songsterr`, drum-tab text,
  and standard MIDI files import a real song's groove. WAV samples upload to the
  pad pool (`upload_sample`), whole `.ncs` projects transfer verbatim
  (`upload_project`), and the drum-track→sample binding is decoded so a groove
  can target specific kit voices. Destructive slot transfers read-before-write
  and back up the existing slot first. On the synth side, `save_preset` stores
  an edited synth patch to a Flash slot (hardware-confirmed: the patch survives
  a device restart) and `get_preset("patch:N")` reads a stored synth patch back
  from the bank, so a patch can be audited, saved, and re-read by conversation.
  Hardware-confirmed end-to-end (owner tests): `live_stream` melodies and chords
  play on Synth 1/2; an `ncs_upload` authoring of drums plus a note track
  round-trips onto a stored project that loads and plays on the device clock
  (octave bass on Synth 1 + kick on Drum 1); sample upload played back audibly;
  note-track arps drove a Hydrasynth over MIDI out; `get_param` reads a patch;
  and the synth-patch save (survives a power-cycle) plus stored-patch read-back
  round-trip was confirmed on the device (2026-07-03). Drum tracks
  cannot record external MIDI, so `ncs_upload` (not live capture) is the path
  that persists a drum beat onto the device.

- **Roland SPD-SX: a new sample-pad device on a hybrid transport.** In WAVE
  MGR mode the SPD-SX mounts as a USB drive whose kits and wave pool are files;
  in AUDIO/MIDI mode it is a MIDI device. It registers as a single
  **hybrid-transport descriptor**: the dispatcher resolves the live USB mode per
  call and routes accordingly, with no device-specific tools. In storage mode
  `scan_locations` lists kits, `get_preset(location)` reads a kit's pad map,
  `list_samples` reads the wave pool, `export_preset(location)` backs up a kit,
  `upload_sample` appends a wave (append-only, with duplicate detection and
  on-import normalization to the device's canonical PCM), and the new sampler
  verb **`author_kit`** writes the pad map (per-pad wave, MIDI note, voice
  poly/mono, mute group, loop mode, and level), with a non-destructive
  per-pad-note edit mode too. In MIDI mode `switch_preset` recalls a kit and
  `apply_pattern` triggers pads. The storage codec is byte-identical to the
  device's own files, and the write path through the server is hardware-confirmed
  end-to-end: server-authored kits (including looping pads) load and play on the
  unit after a power-cycle.

- **Circuit → SPD-SX (and other gear) MIDI sequencing.** `apply_pattern` gained
  `external_targets`: a Circuit pattern can drive an outboard device on one of
  the Circuit's MIDI-out tracks (e.g. route a programmed drum groove out to the
  SPD-SX's pads) while optionally keeping the internal voices too. An optional
  `MCP_RIG_LINKS` map lets you name the targets once and then just say "drums to
  the SPD-SX."

- **Boss VE-500 Vocal Performer: new device.** A vocal multi-effect (harmony,
  pitch correct, enhancer, FX, reverb). The full wire protocol was decoded
  byte-exact from the manufacturer's own editor source, so the catalog (873
  parameters across 41 blocks) needed zero captures and zero guessing.
  `set_param`/`set_params`, `get_param`/`get_params` (Roland RQ1→DT1 read-back),
  `set_bypass`, and `switch_preset` are hardware-confirmed on the unit
  (2026-06-28), so the device ships **verified**. `apply_preset` (whole-patch
  build, with enum/type values resolved by their editor panel labels) is wired;
  `save_preset` (store the active edit buffer to a user memory) is
  hardware-confirmed (2026-07-08): a bare store command does not persist, so
  `save_preset` first sends the editor's Communication Mode ON handshake that
  gates the device's command register, then the store, then waits for the
  store-ack echo the unit sends back; a set + save + reload round-trip persisted
  on the unit. One decoded hardware quirk: the unit
  ignores a memory recall when a Bank Select precedes the Program Change, so
  `switch_preset` sends a bare Program Change (needs PC IN = ON, RX CH =
  OMNI/Ch.1); factory presets P01-P50 stay gated (their Bank Select mapping is
  undecoded). Whole-patch reads remain deferred.

- **Boss RC-505mk2 Loop Station: a new looper on a hybrid transport.** The
  RC-505mk2 is both a live USB-MIDI device and, in storage mode, a USB drive
  whose memories are `.RC0` files. It registers as one **hybrid-transport
  descriptor**: the dispatcher resolves the live surface per call. On the MIDI
  surface, `switch_preset` recalls a memory (memory M to Program Change M-1 on
  the RX CTL channel, device-confirmed), looper and track functions are driven
  by `send_cc` through the memory's own ASSIGN table, and it slaves or masters
  the MIDI clock for tempo. On the storage surface, `scan_locations` lists
  memory names, `get_preset(location)` decodes a memory's full ASSIGN
  control-routing table (each slot read as `source -> target`, e.g.
  `CC#81 -> TRK2 PLY/STP`), and `export_preset(location)` backs up the live
  `.RC0`. Authoring a memory reuses the existing `apply_preset` verb rather than
  a new tool: `apply_preset(target_location = memory, save_authorized)` writes a
  memory's name and ASSIGN table (the exact inverse of the `get_preset` shape),
  and `save_preset(location, name)` renames one. Writes honor the device's own
  A/B `<count>` double-buffer save (the edit lands in the inactive slot with a
  raised count so it goes live on storage disconnect, no power cycle) and back
  up the overwritten copy first; without `save_authorized` an author is a
  no-write preview. The `.RC0` codec and the RC-505mk2 ASSIGN dictionary are
  byte-exact against real device files, and the whole path is hardware-confirmed
  end-to-end: a scene ping-pong authored into a memory (an external CC starting
  one track and stopping another) triggered correctly over MIDI on the unit,
  confirmed by ear and front panel. No parameter read over MIDI (the unit never
  echoes state), so live control is send-and-confirm-by-ear.

- **`describe_rig`: a whole-rig overview.** A read-only tool that lists every
  registered device with best-effort connectivity, transport, support tier, and
  pattern-target capability, plus a one-line summary: the "see the whole stage"
  read an agent needs before planning a multi-device setup. Opens no MIDI
  handles. Hardware-validated via Claude Desktop (10 devices listed; the SPD-SX
  resolved as a mounted drive).

- **macOS one-click install (`.mcpb`) packaging.** Correction (2026-11-14): this
  release added the builder (`npm run build:mcpb`), not a published bundle. No
  release has attached a `.mcpb`, and none has been installed on a Mac yet. As
  designed, a Claude Desktop Extension installs the
  server from inside Claude Desktop with no Terminal and no config editing:
  the front door for the accessibility use case (driving gear entirely by voice
  / screen reader). The `.mcpb` carries the prebuilt MIDI engine for its build
  platform; `npm run setup-mac` remains the Terminal path. The Windows release
  ZIP is unchanged.

- **Accessibility: spoken-first output.** The server now instructs the agent to
  present results so they read cleanly aloud: signal chains as a linear path
  rather than an ASCII grid, each change confirmed in one short sentence with
  the device-confirmed value, and uncertainty stated in words. The
  conversational surface is the accessibility win; this makes the replies match.

- **Stored-preset reads across the Fractal family.** `get_preset` now reads a
  stored preset straight from device flash (not just the active buffer) on more
  of the family, each in a single round-trip: the **AM4** returns a stored
  location's name, scene names, and CRC-validated structure (and decodes the
  amp block's parameter values off the stored body); the **VP4** returns a
  stored preset's name, four scene names, current scene, and 4-slot chain; the
  **gen-1 Axe-Fx Standard/Ultra** returns the spec-pinned patch-dump subset
  (name + effect-grid layout + source flag, with the undetermined param region
  surfaced honestly as a byte count). On the **modern Fractal family** (Axe-Fx
  III / FM3 / FM9), `get_preset` on the active buffer now also surfaces the
  active scene and, community-beta (the meter decode is cross-validated against a
  behavioral oracle, not yet hardware-confirmed), live CPU and output meters
  alongside the grid.

- **Song-to-rig arrangements.** `apply_pattern` can realize a whole song's
  drum arrangement in one call: it folds a General-MIDI drum track (notes
  35-81) onto the target's pads by role, reports how the arrangement was
  compressed to fit, and supports `dry_run` to preview the mapping before any
  wire traffic. The Songsterr / drum-tab / MIDI-file import path feeds it.

### Changed

- **Native MIDI engine swapped to `@julusian/midi`.** The USB-MIDI binding is
  now an API-compatible fork that ships N-API prebuilt binaries for every target
  platform (macOS arm64/x64, Windows x64/arm64/ia32, Linux), so a normal install
  needs no C++ toolchain on any OS: the change that unblocks the no-Xcode macOS
  install and the `.mcpb` extension. A latent bug surfaced and fixed in the
  swap: the new binding resets its receive-filter on `openPort`, which had to be
  re-applied *after* opening or all SysEx reads on Windows would silently drop.

- **Transport abstraction generalized.** `DeviceDescriptor` now carries a
  `transport` kind (`midi` / `serial` / `storage` / `hybrid`, default `midi`),
  and the dispatch context resolves the right endpoint per call. This is
  additive (the existing ~156 MIDI call sites are untouched) and is what lets
  the SPD-SX be one hybrid descriptor instead of a bespoke tool family, and the
  first step toward the connection arbiter that multi-device orchestration
  needs.

- **Modern Fractal family (gen-3) read rosters completed and hardened.** The
  shared amp / drive / reverb read rosters across the Axe-Fx III / FM3 / FM9 are
  filled out (union of the per-device editor data), the compressor and wah type
  rosters are gap-filled from Fractal's wiki (agreement-verified against the
  device data), the FM3 now sends a cell-select before a block insert (matching
  the editor's own sequence), and the inbound reply reject-predicate is hardened
  (length + echoed-function guard) so a malformed frame can't be mistaken for a
  valid read.

- **Modern Fractal family (gen-3) enum/type selector routing corrected
  (wrong-ordinal write fix).** Type, model, and count selectors on the Axe-Fx
  III / FM3 / FM9 were being sent as continuous floats, so the device stored the
  wrong ordinal for a "set this block to that model" write. They now route as
  discrete ordinals: roughly 92 on the III and a further 34 on the FM9 (on top of
  the ~351 FM9 selectors already corrected in 0.5.1; each gated on that device's own
  SET-then-GET round-trip as the oracle), and 473 on the FM3 (via a
  family-join against the FM9/III evidence, community-beta pending an FM3 owner
  round-trip). The wire builder is byte-identical; only the display-to-wire
  kind-classification at the catalog boundary changed, so the III byte-identity
  anchor is intact. In the same pass the FM9's factory cabinet rosters (2,237
  names across FACTORY 1/2 + LEGACY) were registered as a bank-conditioned
  resolver, the FM9's scene / tempo / status reads were unblocked (they were
  III-model-locked and threw on the FM9), the FM3 grid read was fixed (the parser
  had hardcoded 14 columns and rejected every real FM3 frame), and gen-3
  `set_block` now honestly reports `unconfirmed` when the device sends no
  confirming echo instead of a false `acked`.

- **Display-first parity gate extended to the whole Fractal family.** The
  round-trip gate that guarantees no internal index or wire byte leaks through a
  tool boundary (previously enforced device-by-device) now runs across AM4 /
  Axe-Fx II / gen-3 (III/FM3/FM9/VP4) / gen-1 with a per-device parity-pending
  allowlist whose ceilings freeze the raw-wire debt, so a new uncalibrated
  param fails the gate. It caught and fixed two live violations.

- **Grid terminology aligned to Fractal's own vocabulary.** Grid-device output
  (`chain_integrity`, `describe_device`, tool guidance) now counts content
  **blocks** and reports connecting **shunts** separately, matching the
  Axe-Fx III manual's usage, instead of folding shunts into a raw placed-cell
  count.

### Fixed

- **Circuit Tracks `.ncs` transfers no longer reboot the device on a stale
  connection handle.** Transfers now reconnect before sending and abort cleanly
  per-send if the handle has gone dead, instead of streaming bytes into a
  half-open port (which power-cycled the device). Validated with zero reboots
  across repeated transfers.

- **Circuit Tracks sample upload fails loudly instead of silently as "0/64".**
  An upload into an uninitialized pack used to report a silent partial failure;
  the upload now gates on the `SET_FILENAME` acknowledgement and fails loudly and
  clearly on a genuinely uninitialized pack. Hardware-confirmed (a music-box
  sample registered to a slot and played back). (An earlier active-pack-index
  theory was investigated and reverted after it was falsified; the upload writes
  the pack-0 slot.)

- **Axe-Fx II bug sweep (hardware-verified).** A pass over reported Axe-Fx II
  behaviors, each fixed and confirmed on the device: `find_compatible_types` now
  returns each block's own type roster instead of a false "no type enum" answer,
  and narrows by the placed model on the two blocks that carry a primary-type
  gate (compressor, multidelay); the ambiguous-enum count is reported correctly;
  fresh-build grid-clearing (which already cleared stale blocks) gained a
  regression guard so it cannot silently regress; and `chain_integrity`
  reports the content-block count rather than a shunt-inclusive placed-cell
  count. The reported "blocks read as 12" was a reporting miscount, not a
  clear-logic bug.

- **AM4 bug-sweep fixes (hardware-verified).** A companion pass over reported
  AM4 behaviors: `get_preset` now returns all four block channels (A/B/C/D)
  instead of one mislabeled active channel and reports the current location plus
  a dirty flag; the MIDI-config registers (e.g. scene CC) decode as raw ints with
  the "None" sentinel handled; a stored-but-inaudible tempo-lock advisory and a
  pseudo-block warning exemption were added; and a recipe compressor-type fix
  landed. A later pass added the channel default (writes land on channel A/X for
  flat params) and per-scene channel completion on both the AM4 and the Axe-Fx
  II, plus the `find_compatible_types` fix shared with the II. An earlier
  multi-agent review of the sweep also corrected an Axe-Fx II classifier that had
  been silently dropping phantom-param and routing-mask warnings for every block.

- **`translate_preset` gained a validated AM4↔II enum-pair audit generator.**
  Cross-device enum translations are now backed by a generated, checked mapping
  audit instead of ad-hoc pairs, so an unmapped enum is surfaced rather than
  silently passed through.

## [0.5.1]

A community contributor ran a full SET→GET roundtrip across the entire FM9 and
Axe-Fx III parameter catalogs on real hardware. It confirmed the read +
continuous-write paths catalog-wide and surfaced one real catalog bug, fixed
here. Two evidence axes are kept deliberately separate below: *device-behavior*
confirmation (the contributor's independent rig and his own encoder observed the
device behave as expected) is not the same as *this server's wire* being
confirmed end-to-end.

### Fixed

- **FM9 enum/type selectors were sent as continuous floats instead of discrete
  ordinals.** The catalog builder derived a param's discrete-vs-continuous wire
  form only from name-overlays, never from the device editor cache's own enum
  flag. Any enum the overlay missed (type/mode/model selectors like delay model,
  pitch type, drive type) shipped as continuous, so `set_param` sent a normalized
  float and the device stored the wrong ordinal. The cache's `kind:'enum'` +
  count now flows into the catalog: **~351 FM9 params are corrected from
  continuous to discrete** (`sub=0x09` float32(ordinal)). The fix is gated on the
  device editor cache, so only the FM9 changes; the III/FM3/VP4 are untouched and
  the III byte-identity is intact. Evidence: the FM9 editor cache `kind` is
  typecode-derived (self-validating), and the direction is confirmed by the
  contributor's hardware roundtrip (device-behavior-confirmed on his rig); this
  server's own discrete `sub=0x09` frame is byte-exact against captures but is
  not yet confirmed end-to-end on this server's path. New gate
  `verify-gen3-enum-flow`.

### Changed

- **Axe-Fx III and FM9 reads + continuous writes are now community
  hardware-confirmed.** A 2026-06-17 owner test ran `get_param` + continuous
  `set_param` on both devices (FM9 fw 11.0; III fw 25.04) with device echoes and
  read-backs matching the front panel: the first on-device confirmation of the
  III, the gen-3 byte-identity anchor. Status language updated across the device
  configs, server instructions, and docs. Still community-beta on both: discrete
  set-by-name, `save_preset`, `set_block`, and the live grid read.

- **Capture/testing guides re-prioritized after the contribution.** The
  catalog-wide roundtrip and the read/continuous-write confirmations are marked
  done (no longer asked for). The top remaining gen-3 ask is now a
  device-synced editor cache for the III / FM3 / VP4 (the copies on hand are
  unsynced stubs with no enum vocabulary): the same offline, no-tools file that
  unlocked the FM9 enum routing above.

## [0.5.0]

Two gen-3 read unlocks adopted from (and cross-validated against) the
MIT-licensed `ai-tone-assistant` community project, plus the first independent
FM9 hardware confirmation of this server's own read + continuous-write path.

### Added

- **Live routing-grid read for the modern Fractal family (Axe-Fx III / FM3 /
  FM9).** `get_preset` on the active buffer now returns `live_grid`: the
  positioned signal chain (row/col + the block in each cell) read in one
  round-trip via `fn=0x01 sub=0x2E`, the live counterpart to the stored
  `whole_preset.grid`. The grid also gates the per-block read poll to only the
  placed blocks. The decode was cross-validated against a real FM9 capture
  (every effect ID resolves to a known block; Input→…→Output coherent).
  Community-beta (FM9-validated; the III shares the codec, the FM3 4-row region
  offset is unconfirmed); the cable-input bitmask is surfaced raw and not yet
  decoded into edges.

- **Amp type-knob applicability for the gen-3 family.** `find_compatible_types`
  and the `apply_preset` type-knob pre-flight now answer for gen-3 amps (they
  previously returned `applicability_known: false`): an agent is told which amp
  models actually expose a given knob, and warned before writing a knob that is
  inert on the selected model: the same guard the AM4 already had. Backed by a
  331-model valid-parameter table validated against our own amp roster and
  parameter catalog.

### Changed

- **FM9 read + continuous-write path is now community hardware-confirmed.** An
  FM9 owner test (firmware 11.0, macOS) round-tripped `get_param` and continuous
  `set_param` on the device through this server (acknowledged, with values
  confirmed on the FM9-Editor display), plus channel-specific reads and alias
  resolution. The support-status language across the FM9 descriptor, agent
  guidance, and docs reflects this. Discrete set-by-name, `save_preset`,
  `set_block`, and the new live grid read remain community-beta on the FM9.

## [0.4.0]

The FM3's first hardware field test, the fixes and protocol findings it
produced, and a codebase-wide reorganization of the Fractal packages by codec
generation, including one breaking change to the `fractal-midi` npm package's
TypeScript subpaths (JSON catalog consumers are unaffected).

### Added

- **FM3 hardware confirmation (community field test, fw 12.00, macOS).** The
  serial transport, discovery, framing, the entire read path (documented
  queries + whole-block reads across 35 block types), continuous `set_param`,
  `set_bypass`, `switch_scene`, and preset switching are now confirmed
  end-to-end through this server's own probes on real FM3 hardware; set-by-name
  discrete `set_param` was separately confirmed via a community session using
  frames byte-identical to this server's encoder. Still awaiting on-device
  confirmation: `set_block` placement, `save_preset`, and the Windows
  serial-driver path.
- **FM3 `switch_preset` now uses the gen-3 SysEx-native preset switch**
  (hardware-confirmed) instead of MIDI Program Change + Bank Select. The field
  test proved the FM3 ignores CC32 with the spec's "standard" bank encoding, so
  a PC switch to any preset above 127 landed on preset-mod-128.
- **Serial transport polish:** prefers the macOS `/dev/cu.*` callout twin over
  the `tty.*` node, and logs a one-line "connected via serial <path>
  (matched: …)" notice so field reports are self-documenting.
- **Serial-only installs work without the native MIDI binding.** node-midi is
  now loaded lazily everywhere, so an `npm install --ignore-scripts` clone (no
  C++ toolchain) can run the FM3 over USB-serial; if the binding is genuinely
  needed, the error names the fix (`npm rebuild midi`).
- **Per-block channel-count read projection (gen-3).** The field test showed
  whole-block dumps are not uniformly 4-channel-blocked (some blocks carry 1 or
  2 channel copies); the reader now derives each block's channel count from the
  dump against the device-true catalog, fixing reads on blocks like Looper and
  Resonator that the uniform model mis-addressed.
- **Probe diagnostics hardened from field evidence:** the gen-3 probes now
  resolve every paramId from the device-true catalog (paramIds differ across
  the family; hardcoded FM9-shaped ids mis-addressed the FM3 run), gate
  block-placement checks on the status dump instead of poll responses (polls
  answer even for unplaced blocks), and restore via the SysEx preset switch.

### Changed

- **BREAKING (`fractal-midi` npm package): TypeScript subpaths are now
  organized by Fractal codec generation.** `fractal-midi/axe-fx-gen1` →
  `fractal-midi/gen1`; `fractal-midi/axe-fx-ii` → `fractal-midi/gen2/axe-fx-ii`;
  `fractal-midi/axe-fx-iii`, `/fm3`, `/fm9`, `/vp4` →
  `fractal-midi/gen3/<device>`. `fractal-midi/am4` and `fractal-midi/shared`
  are unchanged, and **`catalog/*.json` paths are unchanged**: JSON catalog
  consumers are unaffected. Migration table in the package README.
- **Fractal MCP packages renamed by codec generation** (internal to the
  server): `fractal-gen1` (Axe-Fx Standard/Ultra), `fractal-gen2` (Axe-Fx II;
  a future AX8 lands as a config), `fractal-gen3` (Axe-Fx III / FM3 / FM9 /
  VP4). A new device on an existing codec generation is a config file, not a
  package.
- Shared wire-encoding primitives consolidated into `fractal-midi/shared`
  (14-bit and 16-bit septet codecs, display-scale conversion) with the public
  device subpaths re-exporting them unchanged.

### Fixed

- Working-buffer dirty tracking on the VP4 no longer mis-reads two of its
  effect-id bytes as a "preset stored/loaded" signal (the VP4's write frame
  has no sub-action byte; the check now applies only to the grid devices).
- A fresh `npm install` of a source checkout no longer silently links the
  npm-registry copy of `fractal-midi` instead of the workspace copy (the
  device packages pinned an exact stale version).
- The installer's configuration pre-flight required package names that no
  longer exist after the rename; a fresh ZIP install now passes it.

## [0.3.1]

Two additions aimed at the community: a language-agnostic JSON export of every
device's parameter dictionary, and first support for connecting the FM3, the
one Fractal device that is not a USB MIDI device on any OS.

### Added

- **JSON parameter catalog (`fractal-midi/catalog/`).** Every device's full
  dictionary (params, wire ids, blocks, enum rosters, ranges) exported as one
  generated JSON file per device, shipped in the `fractal-midi` npm package and
  the repo. Built for non-TypeScript consumers (Python tooling, librarians):
  pin a version instead of vendoring source files, and every calibration fix
  and roster fill lands on your side automatically. The export is regenerated
  from the TypeScript source and CI-gated against drift; shape contract in
  `docs/CATALOG-SCHEMA.md`.
- **FM3 over USB (community beta).** The FM3's USB control channel is a serial
  device, not a MIDI device ("FM3 Communications Port" on Windows,
  `/dev/cu.usbmodem…` on macOS). The server now auto-discovers that serial port
  (falling back from MIDI-port discovery) and speaks raw MIDI over it, so an
  FM3 works over plain USB on Windows and macOS. The serial port is exclusive:
  fully quit FM3-Edit / Fractal-Bot while connected. If auto-detection misses,
  set `MCP_FM3_SERIAL_PATH`. Hardware reports welcome: the wire paths are
  collaborator-confirmed, this server's serial leg is the part awaiting a
  first field test.
- `list_midi_ports` now also lists Fractal-looking serial (USB-CDC) ports, so
  "is my FM3 visible?" is answerable from the one diagnostic tool.

### Changed

- Source installs now require Node.js 20+ (the serial transport's native
  dependency sets that floor). Release-ZIP users are unaffected: the bundled
  runtime already satisfies it.
- Mac and FM3 documentation corrected against Fractal's own USB documentation:
  the Axe-Fx III, FM9, VP4, and AM4 are class-compliant USB MIDI devices on
  macOS (no driver, no caveats); only the FM3 is serial. MIDI Monitor cannot
  capture FM3-Edit traffic, and the metadata harvest script cannot reach an
  FM3; both guides now say so instead of implying otherwise.

## [0.3.0]

Makes the modern Fractal family far more accurate and capable. The FM9 becomes a
first-class conversational target: set and read amps, drives, and reverbs by their
real model names, and tweak every knob in the unit's own display units. The AM4
and Axe-Fx II catalogs are corrected against the hardware, and the Axe-Fx III /
FM3 / FM9 gain new editing moves.

### Added

- **FM9 device-true model rosters: set and read by name.** The FM9's full amp
  (331 models), drive/fuzz (86), and reverb-type (79) lists are mined from the
  FM9-Edit definition cache and wired so a request like "set the amp to Texas Star
  Clean", "use a Blues OD drive", or "switch the reverb to Music Hall" resolves to
  the right model, and reading a block back reports the FM9's own name. Name
  matching is case- and word-order-tolerant. The rosters are anchor-validated
  against hardware-confirmed ordinals (amp 65/179/264, drive 15/36, reverb 16/45);
  the underlying parameter write stays community beta pending an owner round-trip,
  so confirm changes on the unit.
- **FM9 device-true knob ranges across the whole unit.** The FM9's complete
  parameter dictionary (every block's display range, step, and curve) is decoded
  from the FM9-Edit cache and wired into calibration. A request like "set the delay
  to 500 ms" or "reverb predelay to 80 ms" now lands on the FM9's real range and
  curve instead of an approximation borrowed from another model; over a thousand
  FM9 knobs went from rough to device-accurate.
- **AM4 expert amp parameters.** Ten amp-modeling internals that are present on the
  device but were previously unreachable are now addressable for power-user tone
  shaping: clipping type, drive/preamp type, tone-stack type, feedback type, bias
  type, pre-compression type, wave-shaper high-pass, phase-inverter ratio,
  transformer leakage, and bias offset. Their value ranges are device-confirmed;
  set by number is reliable, set by name uses the editor cache's labels.
- **Gen-3 editing moves.** On the Axe-Fx III / FM3 / FM9 you can now clear a block
  and rename a preset or a scene (community beta, decoded from the editor).
- **The complete Axe-Fx II amp list loads intact.** A receive-buffer fix lets the
  server take in large device responses without truncation, so the full 266-name
  Axe-Fx II amp roster is now available (previously cut off mid-list).

### Changed

- **FM9 reverb names are now the unit's own form.** Reverb types read back in the
  FM9's adjective-first form ("Medium Spring", "Music Hall") instead of the
  borrowed AM4 word order ("Spring, Medium", "Hall, Music"). The Axe-Fx III and FM3
  keep the AM4-borrowed names until their own device caches are mined.
- **AM4 selector lists are device-true.** Several AM4 dropdowns (dynamic-cab types,
  mic types, speaker-impedance curves, and others) now show the device's own named
  options instead of generic placeholders.
- **`clean_forward` scene-leveling recipe.** Cleans deliberately hot (clean +6 dB,
  ambient clean +5, rhythm unity, solo +2): a clean tone can be eased off with the
  volume knob and pick dynamics, while a saturated tone plays in a narrow loudness
  band with input maxed, so hot cleans are recoverable in a way hot leads are
  not. Ear-tested on stage-style material.
- **AM4 stored-location export.** `export_preset` with a `location` now works on
  the AM4 (locations A01..Z04): back up any stored preset directly from flash
  without touching what you're playing. The request encoding was confirmed on
  hardware across the full bank range.

### Fixed

- **Axe-Fx II preset export now backs up the real working buffer, unsaved edits
  included.** The previous export silently returned the preset as last SAVED
  (and the device reloads that saved copy over unsaved edits when asked for it,
  so "backing up" in-progress work could destroy it). The export now uses a
  newly decoded and hardware-confirmed edit-buffer dump request, so what you
  hear is what lands in the file, with no save required and no side effects.
- **Axe-Fx II preset snapshots report the channel that is actually playing.** On a
  scene that selects channel Y, `get_preset` previously returned channel X's
  values labeled as active, so follow-up edits could anchor on the wrong tone.
  The snapshot now returns the active channel's values, matching the AM4.
- **Cross-device translation carries the amp's gain and mid knobs.** Translating a
  preset between devices now maps the preamp-gain knob (II `input_drive`, AM4
  `gain`, modern family `drive`) and the mid knob across naming conventions, and
  carries scene names to targets that support them. Tempo divisions like
  "1/2 DOT" bound for the modern Fractal family (where they cannot be set over
  MIDI yet) are dropped with a clear warning instead of failing silently, blocks
  without channels on the target get their parameters flattened instead of
  rejected, and amp/effect model names with no cross-device mapping are called
  out so an unmapped model never passes through silently.
- **Hydrasynth macro destinations initialize their Button Value.** A macro
  destination has three fields (Destination, Button Value, Depth); newly created
  destinations previously left Button Value at the device's uninitialized -128,
  so pressing the macro's button would slam that destination fully negative. New
  destinations now start at 0 (button does nothing until deliberately set), an
  optional `button_value` argument programs it, and the tool's guidance teaches
  the correct model (there is no sweep start/min on the hardware).
- **Routing references accept both documented forms.** Grid routing previously
  documented block ids as `amp_1` while the engine wanted bare `amp`; both now
  work and the docs match the engine. Presets that include explicit routing also
  verify their signal chain automatically after applying.
- **Axe-Fx II Vol/Pan volume reads back in knob units** (0..10) instead of a raw
  internal integer.
- **MIDI port failures are loud and self-diagnosing.** Windows can refuse to open
  a MIDI port (it is exclusive: another program or a leftover server process can
  hold it) and the underlying library reported nothing, so writes silently went
  nowhere while reads timed out and reconnect claimed success. The server now
  verifies every port actually opened and, on failure, names the likely holder
  (another running server instance, a leftover process, a manufacturer editor)
  and the recovery steps, instead of pretending the connection works.
- **FM9 reverb Time is calibrated to the device.** The Time knob's range and linear
  taper ([0.1, 100] s) are confirmed from a hardware sweep, replacing the value
  previously inferred from the AM4.
- **AM4 frequency and time knobs use the correct curve.** About ninety AM4
  parameters (cuts, rates, filter frequencies) were corrected to a logarithmic
  curve, confirmed by a front-panel reading, so a mid-position cut lands where the
  panel shows it instead of skewing high.
- **Axe-Fx II compressor level range corrected** to the unit's actual -20 to +20 dB
  (was a wider convention default), read directly from the device.
- **AM4 tuner and tuning-offset settings corrected** against the device's own
  definitions (mute-type and use-offsets are proper on/off-style choices;
  per-string tuning offsets read in cents).
- Tool descriptions and capability notes across the gen-1 and gen-3 devices now
  report read and write paths accurately instead of understating what is wired.

### For contributors

- **One-command device harvest.** A new read-only "harvest" script collects
  everything a Fractal device says about itself over USB (firmware, names, ranges,
  block layout) into a single file, so adding device-true support for a new unit
  takes one sync instead of a capture session. See the capture guides for the
  priority order of ways to help: editor cache file first, harvest second.

## [0.2.0]

Adds the rest of the modern Fractal floor-unit family (FM3 and FM9) and a
one-command macOS install. The Axe-Fx III, FM3, and FM9 now run on one shared
gen-3 codec with per-device parameter catalogs mined from each unit's own editor,
so a parameter write addresses the right control on each device instead of
borrowing the III's numbering.

### Added

- **Fractal Audio FM9** (model byte 0x12) and **Fractal Audio FM3** (model byte
  0x11), community beta. They share the Axe-Fx III's gen-3 SysEx protocol, scenes,
  and A to D channels, on the FM9's 6x14 grid and the FM3's 4x12 grid, and are
  controlled through the same unified tools as every other device. Like the III,
  they ship behind a beta notice pending a hardware round-trip from an owner; see
  the per-device beta-testing guides.
- **Fractal Axe-Fx Standard / Ultra** (gen-1, model byte 0x01), community beta.
  A descriptor decoded byte-for-byte from the published gen-1 SysEx spec: 922
  parameters across 35 blocks. Both writing (`set_param` / `set_params`) and
  reading (`get_param` / `get_params`) are wired: a parameter query (function 0x02
  with the set/query flag cleared) returns the live value and the device's own
  label. Whole-preset dump, save, and preset/scene/channel switching are out of
  scope, so those tools decline cleanly. Gen-1 also participates in
  `translate_preset` as a source into Axe-Fx II and AM4. All decoded from the spec
  and unconfirmed on hardware; confirm changes on the front panel.
- **Preset backup and restore (`export_preset` / `import_preset`).** `export_preset`
  writes a byte-exact `.syx` backup of the active working buffer to disk, and
  `import_preset` re-applies a backup to the device, on Fractal AM4 and Axe-Fx II.
  `import_preset` targets the working buffer by default, or a stored
  `target_location` when save is explicitly authorized. `export_preset` also takes
  an optional `location` to dump a stored preset slot straight from device flash;
  that path is gen-3 (Axe-Fx III / FM3 / FM9), wire-confirmed on FM9 (the `fn=0x03`
  request and `fn=0x77/0x78/0x79` dump).
- **macOS install.** `npm run setup-mac` builds and registers the server with
  Claude Desktop in one command, with no config-file editing. See
  `docs/INSTALL-MAC.md`. Windows keeps its one-click installer.
- **More AM4 parameters, from hardware probes.** Amp expert controls
  (`plate_suppr_diodes`, `cab_zoom`, `dynacab_sync`), 23 global-block enum tables,
  and the amp channel LED color enum are now wired and labeled from hardware-probe
  captures, so more of the AM4's front panel is reachable by name.

### Changed

- **The modern Fractal family is one codec, not three.** The Axe-Fx III, FM3, and
  FM9 are per-device configs of a single model-byte-parameterized gen-3 codec
  factory; adding a gen-3 device is a config, not a package. The III's behavior is
  unchanged and is now frozen by a byte-identity gate.
- **Device-true parameter catalogs for FM3 and FM9.** Each device's parameter IDs
  are mined from its own editor (validated to 100 percent against the III's
  known-good table) rather than reused from the III. Parameter IDs are
  device-specific, so reusing the III's would have addressed the wrong control on
  about 13 percent (FM3) and 24 percent (FM9) of shared parameters; each device
  now uses its own.
- **One tool surface.** The Fractal device-namespaced tools (`am4_*`, `axefx2_*`,
  `axefx3_*`) are removed; every Fractal device is driven through the unified,
  port-routed tools (`apply_preset`, `set_param`, `get_param`, and the rest). If
  you had a saved prompt naming a `*_`-prefixed tool, point it at the unified tool
  with a `port` argument instead. The Hydrasynth keeps its `hydra_*` tools.
- **Signal-chain routing on the gen-3 grid.** `apply_preset` lays out the cables
  between blocks on the III/FM9 6x14 and FM3 4x12 grids (the `fn=0x01 sub=0x35`
  routing op), decoded from FM9-Edit and FM3-Edit captures, so a built preset
  passes signal end to end instead of placing unconnected blocks.

### Fixed

- The modern family's `set_bypass` and `switch_scene` now report a device
  rejection instead of always claiming the write succeeded.
- The gen-3 patch-name read used the Axe-Fx III's model byte on every device; FM3
  and FM9 reads now use their own.
- **`apply_preset` on gen-3 now sends calibrated values.** It was passing spec
  knob values (e.g. `treble: 5.5`) straight to the encoder, which rejected
  non-integers and silently sent integer knob values as raw wire (so `gain: 5`
  went out near zero instead of mid-travel). It now coerces display to wire
  through each parameter's calibration, the same path `set_param` already used.
- `set_block` is bounded to each device's grid (the FM3's 4x12 no longer accepts an
  III-sized cell), and auto-save is gated where the store envelope is unpublished.
- Port routing: a port that enumerates as a Fractal FM9 or FM3 resolves to that
  device rather than falling through to the AM4 catch-all.
- **Axe-Fx II read values round to the panel.** `get_preset` and post-apply
  read-back returned raw float noise from the wire-to-display inverse (a panel
  `7.0` reading came back as `7.000030518`), which fouled read-modify-write
  nudges. Values now round to each parameter's display resolution at the read
  boundary.
- **Axe-Fx II `channel_blocks` is now the real X/Y set.** `describe_device`
  advertised a malformed channel-block list (filtered on bypassable rather than
  channel-bearing blocks, emitted display names instead of canonical keys, and
  duplicated multi-instance blocks). An agent that trusted it sent channel params
  to a block with no channels and failed the first apply. It now lists only
  genuinely X/Y-capable block types, deduped, as canonical keys.
- **`compressor.threshold` spelling.** The Axe-Fx II compressor threshold was
  registered as `treshold`; it is now `threshold`, with `treshold` kept as a
  back-compat alias so existing prompts and recipes keep resolving.
- **AM4 save returns a verifiable receipt and guards overwrites.** `save_preset`
  reads the stored slot back after writing and reports what actually landed, and it
  pre-flight scans a non-empty target location and refuses to overwrite it unless
  overwrite is confirmed. This closes a reported case where a save appeared to go
  to one location while the slot held a different preset.
- **AM4 tone builds no longer hang.** A large `apply_preset` is bounded by a total
  time budget with diagnostic logging, so an unresponsive device degrades to a
  partial result with a clear message instead of stalling for minutes.
- **AM4 unsaved-edit gate no longer over-refuses.** The dirty-buffer check is
  rebased onto deterministic edit tracking and the device-true edited bit, so
  navigating away no longer refuses with a false "unsaved edits" warning when the
  buffer is clean.
- **AM4 scene levels read back correctly.** The per-scene Level controls (Scene
  1-4 on the Main Levels page) were decoded against the wrong dB range, so
  `get_param` / `get_preset` / `list_params` reported wrong values (a +10 dB scene
  read back as -5). The writes were always correct; only the read-back display was
  wrong. They now decode against the device's actual plus/minus 20 dB range.
- **Leveling guidance follows Fractal's unity-match philosophy.** The built-in
  volume guidance on the AM4 and Axe-Fx II steered scene balancing backwards (it
  pushed clean scenes quieter). It now matches Fractal's own approach: balance
  every scene to the white-line 0 dB average, treat the red line as headroom not
  clipping, and raise the clean scene rather than lower it. The Axe-Fx II guidance
  now points at its real per-scene control (`output.scene_N_main`).
- **Channel LED colors can be set inside `apply_preset`.** The AM4 amp slot's
  per-channel map now accepts a `color` key, so a whole preset including footswitch
  colors builds in one call instead of a follow-up write.
- **Axe-Fx II output is muted safely during `apply_preset`.** The mute and restore
  around a multi-step build are now verified and retried (a dropped mute on a flaky
  USB link could let a half-built amp screech), and the output is restored to its
  exact pre-apply level instead of a fixed value.
- **FM9 preset switching lands the right preset.** The FM9 reads MIDI Bank Select
  from CC0 (MSB), and the bank-plus-program-change is now sent as separate MIDI
  messages, fixing both a wrong bank above preset 127 and a Windows MIDI limitation
  that silently dropped the combined message. Axe-Fx III and FM3 keep the
  spec-standard bank encoding.
- **Built-in recipes are validated against each device.** Several block-stack
  recipes carried amp / block / enum names that no longer matched the catalog, so
  applying them failed; every recipe is now materialized and checked at build time.
- The server reports its real version in serverInfo instead of a hardcoded value.

### Under the hood

- A byte-identity gate freezes the Axe-Fx III's catalog and `describe_device`
  surface, so the shared factory cannot silently change the III anchor.
- The VP4 (model byte 0x14) is registered and reachable through `describe_device`
  and the read tools; device-state writes are gated pending confirmation of its
  serial-chain block-placement wire shape.
- FM9 amp-voicing, drive/fuzz, and filter type names read back from the device
  where hardware captures confirmed them; the drive/fuzz type vocabulary is shared
  across the gen-3 family. Amp *model* names still read back as numbers on gen-3
  pending an owner capture of the model list (the amp-model ordinals are
  device-specific and exist only on the hardware).
- The first hardware-captured gen-3 single-parameter GET response (the device's
  internal value plus its own display label, from a community FM9) is decoded and
  available as a read-only calibration primitive for the paramId rebind work.

## [0.1.0]

First public release. A local MCP server that lets Claude control real USB MIDI
gear by describing the sound you want, hardware-verified on Fractal AM4, Fractal
Axe-Fx II XL+, and ASM Hydrasynth Explorer, with Axe-Fx III in community beta and
generic MIDI for any USB device.

### Devices

- **Fractal Audio AM4.** Hardware-verified end-to-end. Full preset authoring,
  scene and channel control, and save-to-location.
- **Fractal Audio Axe-Fx II XL+** (firmware Quantum 8.02, model byte 0x07).
  Hardware-verified. Multi-scene preset authoring on the 4x12 grid, save to
  location, and X/Y channel state per block.
- **ASM Hydrasynth Explorer** (firmware 1.5.x). NRPN patch authoring via SysEx
  dump, mod-matrix and macro routing by name, and a patch recipe library.
- **Fractal Audio Axe-Fx III.** Community beta. The protocol is scaffolded from
  Fractal's published v1.4 MIDI implementation document and public captures, and
  every write is byte-verified against that evidence, but no round-trip has been
  confirmed on real III hardware yet. Every III tool response carries a beta
  notice. III owners can confirm what works without writing code; see
  `packages/fractal-midi/docs/capture-guides/testing-axe-fx-iii.md`.
- **Any USB MIDI device.** The generic-MIDI primitives reach gear that has no
  registered descriptor, so a Line 6 Helix, a Boss GT-1000, or any synth with a
  published CC chart is controllable from day one.

### Tool surface

- **Unified surface, same names on every device.** One port-dispatched verb set
  (`describe_device`, `list_params`, `get_param`, `set_param`, `get_params`,
  `set_params`, `set_block`, `set_bypass`, `get_preset`, `apply_preset`,
  `translate_preset`, `switch_preset`, `save_preset`, `switch_scene`,
  `scan_locations`, `lookup_lineage`, `find_compatible_types`) covers every
  registered device. Adding a device means registering a descriptor, not adding
  tools.
- **Voice-class tools for synths** (`apply_patch`, `init_patch`,
  `set_system_param`, `set_macro`, `set_macro_route`, `set_mod_route`). With
  `set_mod_route` and `set_macro_route` an agent can wire the modulation matrix
  and performance macros by name, so it builds an expressive voice, not just
  static knobs.
- **Generic-MIDI primitives** (`send_cc`, `send_note`, `send_chord`,
  `send_sequence`, `send_program_change`, `send_nrpn`, `send_sysex`,
  `send_panic`, `send_song_position`, `send_reset_controllers`,
  `send_clock_start` / `send_clock_stop` / `send_clock_continue`) plus MIDI
  utilities (`list_midi_ports`, `reconnect_midi`).
- The exact count and per-tool reference are generated from the live server into
  `docs/TOOLS.md`; preflight fails on drift.

### Tone building

- **Build a whole preset in one call.** `apply_preset` takes blocks, params,
  scenes, and a name; without a target location it writes the working buffer for
  audition, with one it switches to the location and saves. `verify_chain` reads
  back every written param and reports drift.
- **Recipes as named starting points.** `recipe_id` applies a curated starting
  point on `apply_preset` (guitar) or `apply_patch` (synth). The Hydrasynth ships
  a patch library auditioned on hardware (Prophet-5 pad, Juno-106 pad, OB-Xa Jump,
  and more); the guitar side ships utility recipes (pitch, wah, filter, auto-wah,
  diatonic pitch). The recipe library is meant to grow with community help.
- **Cross-device tone porting** (`translate_preset`). Translate a preset spec
  from one device's vocabulary to another (AM4, Axe-Fx II, Axe-Fx III): maps
  block roles, translates param names and enum values, and collapses channel and
  scene cardinality. Read-only; it returns the translated spec and warnings, and
  the agent applies it on the target.
- **Lineage corpus** (`lookup_lineage`). Authored real-hardware lineage for amp,
  drive, and cab models: what each models, manufacturer and model notes, and
  designer context. AM4 and Axe-Fx II ship lineage corpora.
- **Loudness-aware gain staging.** Per-amp loudness offsets and scene-leveling
  come from a measured corpus, so a lead scene gets louder than rhythm without
  redlining.
- **Cross-device tolerance.** Param-name aliases (`drive.volume` resolves to
  `drive.level` where the device uses that name) and case-insensitive,
  whitespace-tolerant, fuzzy enum matching, so the same instruction works across
  devices.

### Opinionated behavior, consistent across devices

- **Display-first, including enum options.** Every value in and out is what the
  front panel shows (0..10, dB, ms, a ratio, an enum name), never a wire byte or
  internal index, even for non-linear mappings. A parity gate round-trips every
  such parameter in preflight and fails the build on any leak.
- **Tempo-first when supported.** Time-based parameters prefer syncing to the
  song or preset tempo, advisory rather than a hard gate, and the tool warns when
  a param it touched is tempo-locked.
- **No silent saves.** Saving to flash requires explicit save intent from the
  user; building a tone auditions in the working buffer and does not persist.
- **No silent edit loss.** Navigating away from an edited buffer refuses unless
  the caller discards or saves first, device-sourced where the hardware exposes a
  dirty signal and heuristic where it does not.
- **No silent overwrites.** Multi-preset writes pre-flight scan the target range
  and surface what would be lost.
- **Every write is acknowledged.** Writes wait for the device echo before
  reporting success, with a cold-start retry and auto-reconnect.

### Built to the MCP spec (2025-11-25)

- **Structured tool output.** Tools with a stable result shape declare an
  `outputSchema` and return `structuredContent` plus a JSON text fallback.
- **Tool annotations on every tool** (read-only, destructive, idempotent,
  open-world hints), with a CI gate that rejects any unannotated tool.
- **Actionable errors.** Correctable input returns a structured result the agent
  can fix and retry; operational failures return a tool-execution error with a
  suggestion, valid options, and a retry action, never an opaque protocol fault.

### Engineering

- **Layered architecture.** The wire codec is published independently on npm as
  `fractal-midi` (builders, parsers, param dictionaries, calibration, lineage),
  with no MIDI transport and no MCP code. Transport sits behind one interface;
  the MCP server only boots and registers.
- **Executable contracts.** Byte-exact SysEx goldens built from real captures,
  the display-first parity gate, the tool-annotation and tool-inventory gates,
  and per-package strict typechecks all run under one command, `npm run
  preflight`.
- **Distribution.** A Windows release ZIP bundles the Node runtime, a prebuilt
  native MIDI binary, and a `setup.cmd` that registers the server with Claude
  Desktop. End users need no developer tooling.

### License

- Apache-2.0, with the patent grant, from day one. Trademark statement in
  `NOTICE`. Security policy in `SECURITY.md`.

[0.6.0]: https://github.com/TheAndrewStaker/mcp-midi-control/releases/tag/v0.6.0
[0.5.1]: https://github.com/TheAndrewStaker/mcp-midi-control/releases/tag/v0.5.1
[0.5.0]: https://github.com/TheAndrewStaker/mcp-midi-control/releases/tag/v0.5.0
[0.4.0]: https://github.com/TheAndrewStaker/mcp-midi-control/releases/tag/v0.4.0
[0.3.1]: https://github.com/TheAndrewStaker/mcp-midi-control/releases/tag/v0.3.1
[0.3.0]: https://github.com/TheAndrewStaker/mcp-midi-control/releases/tag/v0.3.0
[0.2.0]: https://github.com/TheAndrewStaker/mcp-midi-control/releases/tag/v0.2.0
[0.1.0]: https://github.com/TheAndrewStaker/mcp-midi-control/releases
