# Helping with the Akai MPC One G2

<!-- contribution-meta
device_id: mpc-one-g2
support_tier: generic-only
transport: hybrid
preset_class: voice
owned_by_maintainer: yes
-->

## Device

Akai's standalone sampler and sequencer, running MPC OS 3. A **program** is an
instrument (a drum kit, a keygroup, a plugin), a **sequence** is one part of a
song, and a **project** holds the sequences and programs of a song or a set.

Over MIDI the MPC is a sound module with a part selector: it plays incoming
notes, follows or sends clock, and selects a sequence on Program Change. It
exposes no parameters and no file transfer over MIDI. Kits, programs and
projects reach it as files on its SD card or drive.

On USB the MPC is in one of **two modes**, and each does what the other cannot:

| Mode | MIDI ports the computer sees | Sequence select | Card and project reads |
|---|---|---|---|
| **Standalone** (normal use) | "MPC One USB-C Out 1/2", "In 1/2", "DAW" | yes, on "USB-C Out 1" | no, unless the card is in a reader |
| **Controller Mode** (the unit shows "Looking for Computer") | "MPC One Public" plus the forwarded DIN jacks | no, the unit plays nothing | yes, the card and internal drive mount over USB |
| **Standalone, on the network with SSH on** (MPC OS 3.10, Developer settings) | as Standalone | yes | yes, the card in the unit is reached over the network; set `MCP_MPC_SSH=auto` and the MPC is found by the announcement it makes |

With either volume mounted, this server lists the projects on the SD card and
on the MPC's internal storage and reads one project's sequences (number, name,
tempo, length). A project on the internal storage has a location that starts
`internal:`. The volumes are ordinary mounted drives, found by their folder
layout (`Projects` and `Expansions` at the top of a card, or inside
`MPC Documents` on the internal storage); nothing over USB names them. A card in
a separate reader works too, and then the reads and the MIDI port are usable at
the same time. Nothing is written to either volume yet.

The config is `packages/akai-mpc/src/devices/mpcOneG2.ts`; other MPCs on the
same OS (Live, Key, X) would be further configs on the same factory
(`packages/akai-mpc/src/descriptor.ts`).

## Support status

| Capability | Status | Evidence |
|---|---|---|
| `switch_preset` (selects a sequence) | **confirmed** | Akai's MPC Standalone OS User Guide documents that a Program Change selects a Sequence. Confirmed on a One G2 on MPC OS 3.9.1 running standalone on USB: `switch_preset` on "MPC One USB-C Out 1", channel 1, moved the unit to sequences 3 and 1, each seen on its screen. Numbering and timing (at once while stopped, queued while playing) were bench-proven earlier from other hardware |
| A sequence select in Controller Mode | refused | The unit ignores it there, so the server refuses and names the mode to switch to |
| `apply_pattern` (live drum notes) | hardware-unverified | Akai documents that drum tracks play from incoming notes. The voice map is General MIDI, which fits kits whose pads carry GM notes and not the Classic MPC or Chromatic pad maps |
| `send_clock_*`, MMC through `send_sysex` | hardware-unverified | Akai documents MIDI Clock and MMC receive |
| `get_param`, `set_param` | gated | The MPC has no parameter surface over MIDI. Every call refuses and says so |
| `scan_locations` (projects on the card) | confirmed | Run through this server against a real card written by a One G2 on MPC OS 3.9: 62 projects listed. Read-only |
| Projects on the internal storage | **confirmed** | Run through this server against a One G2 on MPC OS 3.9.1 in Controller Mode: the 7 projects saved on its internal storage listed beside the 69 on the card |
| `get_preset` (a project's sequences) | confirmed for the file read | The `.xpj` container (gzip, a five-line header, then JSON) was read off 28 real song projects; sequence number = the file's key + 1, the same numbering Program Change uses. It reports the FILE, not what the MPC holds in memory |
| `get_preset` track mix (`mpc_project`) | hardware-unverified | New in 0.10.0. Per track: kind, level in dB, pan, mute, instrument and preset, inserts, the returns it feeds, MIDI out. Track kinds come from the program type codes seen across the 87 projects on a One G2 card; the level is the program volume through the fader law measured on the device (40 log10(v / 0.707946), within 0.3 dB on five programs). Return, submix and outputs strips still at their defaults are left out and counted. An outputs strip is flagged when its second copy in the project carries different inserts |
| `apply_preset` on a card project (track level, pan, mute; sequence name, tempo) | confirmed | New in 0.10.0. Edits only the rows listed and leaves the rest of the project as the unit saved it: the new values are spliced into the project text, so every other byte survives (a parse-and-rewrite fails on all 87 card projects, which keep `.0` on doubles). An outputs strip's second copy gets the same edit. Without `save_authorized` it is a preview. A write backs up the old file (`list_backups`), refuses if the file changed since it was read, and byte-compares the re-read before it replaces the file. In-memory splice checked on all 87 card projects. Edited projects were loaded on a One G2 (MPC OS 3.10.1) three times: the mixer showed the written track levels, the mute and unmute, and the outputs level, and the unit showed the edited sequence name and tempo each time. Pan is on the mixer's own scale, -50 to +50: the first load showed a stored 0.35 as -15, which corrected an earlier -100 to +100 reading here, and a later load showed pans written as -50, -40, +25 and +50 at exactly those values |
| `backup_device` (projects on the card or internal storage) | confirmed for the card | Run through this server against a real card of 88 projects (30,434 files): it agreed with an existing history on which projects had changed, copied the one new project (35 files, 83 MB) and reported all 88 unchanged on the next run. Internal storage is not yet run. A dated copy of each project folder that changed since its last copy: the `.xpj`, its `_[ProjectData]` samples, and the rest of the folder when the project is alone in it. Every file is checked against the source by sha256 before the copy is published, older copies are kept, and the storage is only read. A copy over about five seconds quotes its size and time and waits. Also exercised on a built card image in `scripts/verify-akai-mpc.ts` |
| Keygroup release from `author_kit` (`release`, seconds) | hardware-unverified | How long a note rings on after the key is let go. The default follows Akai's stock content: the median release of its 160 factory keygroups, by the family the kit's name carries rounded to a value a person can read off (Lead 25 ms, Synth 70 ms, Bass, Brass and SFX 90 ms, Keys 100 ms, Guitar and String 150 ms, Pluck 400 ms, Pad 650 ms; 100 ms for a name with no family). The medians themselves are 0.025, 0.068, 0.087, 0.085, 0.087, 0.098, 0.141, 0.166, 0.375 and 0.661 s, and 0.107 s over all 160; a family's own spread is far wider than the rounding (stock pads run 0.03 to 2.9 s). Akai ships no mallet, wind or choir keygroups, so those take the nearest family (Pluck, Brass, Pad) and the response says so. The MPC's new blank keygroup stops a note dead (1 ms), as sampler formats do by default (SFZ 1 ms). Strings, pads and one-shot mallets want longer; pass `release`. The stored knob value is a log scale from 1 ms to 30 s, measured on a One G2 (a stored 0.695424 shows 1.30 s) |
| Keygroup leveling from `author_kit` | confirmed | A new keygroup is set to the level official MPC instruments read at, so it sits with stock content in a song. The kit's own samples are rendered offline as a reference phrase (a held C major triad at velocity 100, or one C2 for a name in the Bass family) and the program volume is set so the phrase reads -27.5 LUFS (the median of 8 official acoustic pianos measured on a One G2) or -17.5 LUFS for a bass (the median of 11 Bassline presets). Velocity sensitivity is set so velocity 64 sits 6 dB under velocity 100 (9 dB when the name says piano), as near as the samples' own layers allow. Measured on a One G2 (3.10.1) from the unit's own Audio Mixdown: six programs leveled by this method read -27.2 to -27.7 LUFS (bass -17.5) beside Akai's Studio Grand at -27.4, and `author_kit` keygroups of the same samples read a constant 3.0 dB under them, which showed that keygroup volume follows the unit's volume law (0.707946 is 0 dB, 1.0 is +6 dB). With that law in the render, a second mixdown of the corrected kits read -27.2 to -27.7 LUFS on five harmonic keygroups and -17.5 on the bass. The same mixdown measured the velocity response with a one-layer keygroup at sensitivity 0, 0.25, 0.5, 0.75 and 1 and velocities 127, 100, 64 and 32: all 20 readings sit within 0.01 dB of gain = 1 - s + s x velocity / 127, the law the render uses. (An earlier note here that velocity 64 came out lower than predicted was a reading error: velocity 64 was measured over one bar and velocity 100 over two, and the loudness gate treats a decaying sound differently over the two spans. Bar against bar, the harpsichord drops 3.87 dB where the law says 3.88.) A kit sampled once an octave read 3.4 dB low, because the render played the triad as one sample three times in phase; the render now plays each note at its own pitch, and spans exactly the two bars the unit's reading is taken over. With both changes it predicts the unit within 0.1 dB on all eight keygroups, at velocity 100 and at 64. Kits written after those two changes have not been bounced on the unit again. A sample set with both velocity layers and round-robin takes is laid out by velocity (take 1 of each): on the unit a cycling keygroup ignored its velocity bands. The render models no envelope or filter, and a kit whose samples are too quiet to reach the target is reported as short of it |
| `author_kit` (a drum kit or keygroup on the card, from a folder of WAVs) | confirmed | Writes a track file (`.xtd` drum, `.xty` keygroup) beside a `<name>_[TrackData]` folder of its samples. The track writers are confirmed: a drum track and a keygroup track built by them were loaded on a One G2 (MPC OS 3.10.1), played, and saved back by the unit with every sound field unchanged. A drum kit (velocity layers, cycled takes, a mute group) and a keygroup written by `author_kit` itself in Controller Mode were then loaded on the same unit and played correctly by its owner (2026-11-28). Samples are copied as they are; an existing kit is refused, or copied to the backup folder first when the overwrite is allowed |
| The card over the network (`MCP_MPC_SSH`) | hardware-unverified | With no card mounted on the computer, `scan_locations`, `get_preset`, `apply_preset` and `author_kit` reach the card in the unit through the computer's own `ssh` client. Files go up into a hidden staging folder on the card, are checksummed there, and only then renamed into place (a kit's track file last). When a kit is replaced, a sample the unit already holds byte for byte (by its own checksum) is neither fetched for the backup nor sent again, so rewriting a kit to change its settings sends only the track file. Checked against a folder standing in for the unit. On a One G2 (3.10.1) `scan_locations` and `author_kit` are confirmed (a keygroup written, an occupied name refused, an overwrite with the old kit pulled back as a backup, a 264-sample 387 MB keygroup rewritten in 22 seconds where sending every sample took about six minutes, both refusals: no card while in Controller Mode, unit not answering); `get_preset` and `apply_preset` are confirmed there too (a project read, a track level and a sequence name edited, the file's checksum on the card matching the receipt, then set back), and a drum kit was written (5 samples, 3 pads; not yet loaded on the unit from this route). `backup_device` is not built for this route |
| Finding the MPC on the network (`MCP_MPC_SSH=auto`) | confirmed | The MPC announces an `_inmusic-device._tcp` service (name with serial, host name, hardware address, IP). One question on the local network finds it in about 1.5 seconds, and its SSH key is filed under the hardware address. Confirmed on a One G2 (3.10.1, 2026-11-29): found by `auto`, by `mpc-one.local`, and from a configured address two leases old (8 seconds the first time, remembered after). Only a One G2 has been seen; other models are expected to announce the same service under their own names. |
| Drum kit leveling from `author_kit` | hardware-unverified | A new drum kit is set to the level Akai's own kits read at, so kits swap in a song without the mix moving. Each pad's hardest hit is read from its own samples (the loudest 200 ms, K-weighted), and the kit is moved as a whole with program volume: a kit with a kick and a snare is read by them (Akai's 85 such factory kits read -13.3), any other kit by the level 90% of its pads sit under (-12.3). Pads keep their balance against each other; a pad is moved alone only when its stated role sits more than 3 dB outside where Akai's kits put that role, or to stay under clipping. The numbers are the ones the bounced drum library was leveled to, and the reading matches that method's on the same files to 0.01 dB. The reading has not been checked against the unit's own meter for kits. |
| Octave check from `author_kit` | hardware-unverified | The number in a keygroup file name is the note the sample is put on, so it should be the note it sounds. Up to seven samples across the range are measured, and when at least three, and two in three of them, sound the same whole number of octaves from their numbers the result says so with an example; nothing is moved. Run over 162 bounced instruments: 19 of the 27 known to sit an octave or two from their numbers were reported (18 with the recorded size, one an octave further), 8 gave no steady reading (plucked strings, drones), and 3 of the other 135 were reported (each reads an octave off on nearly every sample; whether that is the pitch or a layered octave is an ear check) |
| Per-pad level, pan and loop from `author_kit` | not implemented | Set them on the unit after loading |
| Writing `.xpm` programs, expansions or new projects to the card | not implemented | A drum program writer exists in the codec, byte-identical to its reference, and is not reachable from any tool yet |

Support tier: `generic-only`. This mirrors `capabilities.support_tier` on the
descriptor at `packages/akai-mpc/src/devices/mpcOneG2.ts`, and preflight fails
if the two disagree.

## Confirmed on hardware

- Sequence selection by Program Change on a One G2, MPC OS 3.9: numbering
  (Program Change 0 is sequence 1) and timing (immediate while stopped, queued
  while playing). The message came from a hardware MIDI processor on the DIN
  input, not from this server.
- Sequence selection from this computer over USB, MPC OS 3.9.1, standalone:
  the port that reaches the sequencer is "MPC One USB-C Out 1". The generic
  send tools reach it by that exact name too (`send_program_change`, confirmed).
- Controller Mode: the unit shows "Looking for Computer", ignores a Program
  Change, and mounts its card and internal drive on the computer.
- Card reads, against a card written by a One G2 on MPC OS 3.9: the project
  list, and the sequence list of a 24-sequence song project.

## Blocked, and on what

| Blocked capability | Missing evidence | Closed by |
|---|---|---|
| Port names on other systems | The standalone and Controller Mode port names were read on one unit on Windows. macOS and Linux may name them differently | SESSION-1 |
| Pad triggering with a known map | Which pad sounds for each General MIDI note on a given kit | SESSION-2 |
| Program Change channel | Whether the MPC takes a Program Change on any channel or only on one | SESSION-1 |
| Card project edits | An edited project loaded on the MPC, showing the new level, pan, mute and sequence name | SESSION-3 |

## Before you start

Read [../SAFETY.md](../SAFETY.md) once. The device-specific parts:

- **Pick the mode for the job.** Sequence select and notes need the MPC running
  standalone. Card and project reads need Controller Mode, the card in a
  reader, or the network route below. A verb in the wrong mode refuses and says
  which mode it needs.
- **Set one Preference.** Preferences > MIDI / Sync > Program Change must be
  **Sequence**, or a Program Change selects a track instead.
- **Clock.** If the MPC is your clock master, leave Receive off. Audio recording
  is disabled while the MPC follows external clock.
- **The card over the network.** On MPC OS 3.10 the Developer settings have an
  SSH switch. With it on, set `MCP_MPC_SSH=auto`: the MPC announces itself on
  the network and is found each time, so its address does not matter. An
  address or host name (`mpc-one.local`) works too, and when it stops
  answering the MPC is looked for the same way. `MCP_MPC_SSH_OPTS` takes extra
  ssh options separated by `;`.
  The MPC then stays standalone, card in the unit, and files and MIDI work at
  the same time. It is used only when no card is mounted on the computer. With
  two MPCs on the network, name the one to use by its host name.
- **The card.** Reading it needs Controller Mode, the card in a reader, or the network route. Remove it
  from the MPC only with the MPC powered down or after its own eject step, and
  use your operating system's safe-removal when taking it out of the reader.
- **What we will never ask you to do.** No firmware update, no Online Update, no
  factory reset.

## Asks, ranked

### SESSION-1: Select a sequence from the server
**Tier: SESSION | ~3 minutes | changes the selected sequence only | unlocks: `switch_preset`**

Load a project with at least three sequences. In your MCP host, with the MPC
connected over USB:

> "Switch my MPC to sequence 3, then back to sequence 1."

Report the tool response, the sequence the MPC screen showed after each step,
and the names of the MIDI ports your computer lists for the MPC.

### SESSION-2: Play a drum pattern into a kit
**Tier: SESSION | ~5 minutes | plays notes, records nothing | unlocks: `apply_pattern`**

Put a drum program on the current track. In your MCP host:

> "Play a one-bar rock beat on my MPC."

Report which pads lit for the kick, the snare and the hats, and which kit was
loaded.

### SESSION-3: Edit a copy of a project on the card
**Tier: SESSION | ~10 minutes | writes one project file you copied first | unlocks: `apply_preset` on the card**

On the MPC, Save As a project of yours under a new name, so the test touches a
copy. Put the MPC in Controller Mode. In your MCP host:

> "In my MPC project <the copy's name>, set track 1 to -6 dB, pan it 30 left,
> mute track 2, rename sequence 1 to Test Edit, and save that to the card."

Leave Controller Mode, load the copy on the MPC, and report the tool response
and what the mixer and the sequence list show.

## Submitting

See [../SUBMITTING.md](../SUBMITTING.md) for the general form. For this device,
always include:

- MPC model and MPC OS version (Preferences > Info),
- operating system of the computer,
- the MIDI port names the computer lists for the MPC,
- the Program Change Preference setting,
- what the MPC screen did, in your own words.

## When an ask closes

1. Move the capability's row in **Support status** to its new status word and
   cite the new evidence.
2. Add a line to **Confirmed on hardware** if a device confirmed it.
3. Delete the closed ask from **Asks, ranked**.
4. Update `capabilities.support_tier` and `capabilities.verification` on the
   descriptor if the tier moved. Preflight fails if the page and the descriptor
   disagree.
5. Update this device's row in [../README.md](../README.md).
