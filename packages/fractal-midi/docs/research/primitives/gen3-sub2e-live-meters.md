---
name: gen3-sub2e-live-meters
class: struct-layout
status: matched
discovered: 2026-06-30 (ForgeFX FM3 offsets + FM9 capture behavioral oracle); corrected 2026-12-09 (CPU is a float32 in the preset-status payload)
verified_on:
  - fm9-receive-preset-from-device-harp-2026-06-04
  - fm3-community-2026-06-12 (job3, three same-preset block-targeted sub=0x2E reads)
  - fm3-cpu-calibration-2026-10-23 (FM3 Mk II Turbo fw 13, 12 hand readings vs FM3-Edit's CPU display)
  - axe-fx-iii Mk I fw 32.06 panel reading (20.0 %) and FM9 fw 12 panel readings (14.5 %, 14.7 %, 35 %; issue #23)
golden: packages/fractal-midi/test/gen3/axe-fx-iii/livemeters.test.ts
relates_to: [gen3-sub2e-grid-region-tail-anchor, gen3-fn01-grid-routing, xor-7f-envelope-checksum]
consumed_in:
  - packages/fractal-midi/src/gen3/axe-fx-iii/liveMeters.ts (parseGen3LiveMeters, parseGen3CpuPercent)
  - packages/fractal-midi/test/gen3/axe-fx-iii/livemeters.test.ts
  - packages/fractal-gen3/src/reader.ts (get_preset live_meters)
  - scripts/verify-gen3-grid-layout.ts (capture cross-validation + complete-varying-set oracle)
---

# Gen-3 CPU load in the sub=0x2E preset-status payload

The empty-target `fn=0x01 sub=0x2E` reply, the same 755 B (FM9) / 590 or 606 B
(FM3) frame that carries the live routing grid, opens with a **preset-status
payload**. Its float32 at payload offset 0x0C is the active preset's CPU load in
percent. A host that already polls the grid read gets it for free.

## Wire layout (into the FULL frame WITH leading 0xF0)

```
f[0..6]    F0 00 01 74 <model> 01 2E
f[7..18]   14-bit sub/field words (f[7] = 0)
f[19..20]  payload byte count n, 14-bit (lo, hi)
f[21..]    n bytes as ONE continuous MSB-first septet stream, ceil(n*8/7) wire bytes
payload:   0x08 u32 (0 in every capture), 0x0C float32 LE CPU %, 0x10 32-byte
           preset name, then the 32-byte scene name
```

n is 496 on the FM3 (590 B frame) and 640 on the FM9 (755 B frame). The FM3 also
answers with a 606 B frame carrying the same payload plus 16 bytes, so the
length check is a floor. The float spans wire bytes f[34..39].

## Evidence

- **Whole-frame decodes.** FM9 "Song # 2", 10 reads of one static preset: 66.13
  to 66.26 %. FM3 "ClaudeAutomatedRun": 17.27 %. The preset name decodes at 0x10
  right after the float, which pins the alignment.
- **Panel readings.** The old decode read wire byte f[37] as `32 + raw/2`. That
  byte is bits 17..23 of the float, a slice that repeats every octave of the
  exponent, so the old decode was right only between 32 and 64 %, and the FM3
  "piecewise" calibration (raw >= 64 -> raw) was the 64..128 octave. The float
  matches every recorded panel reading: Axe-Fx III 20.0 % (old: 72 %), FM9 empty
  preset 14.5 % (old: 58 %), FM9 built preset 35 %, and all 12 FM3 calibration
  points within the slice's truncation.
- **Independent.** ForgeFX (sKuhLight/forgefx-midi commit f916875, 2026-11-25)
  replaced its own byte decode with the same float read.

## f[35] / f[36] are NOT output meters (negative result)

They vary across reads of a static preset because they are the CPU float's low
mantissa bits, which jitter with the load. The complete set of bytes that vary
across the 10 FM9 reads (excluding the checksum) is exactly f[34..36], the low
end of the float. `scripts/verify-gen3-grid-layout.ts` locks this. Real output
levels come from fn=0x01 sub=0x19 reads of the Output block (per ForgeFX), not
decoded here.

## INPUT meter is NOT decoded (negative result, unchanged)

ForgeFX once read an input meter at `f[588]`. On FM9 that index lands inside the
static grid bitstream (constant across all 10 reads), so it is not a portable
input level.

## Refinement history

- 2026-12-09: CORRECTED. CPU is a float32 LE at payload 0x0C of the continuous
  septet stream from f[21] (byte count f[19..20]); one decode for every gen-3
  model. The f[37] byte decode (linear, and the FM3 piecewise variant) and the
  f[35]/f[36] output meters are withdrawn. Goldens: real FM9 and FM3 frames plus
  synthetic frames for each panel reading.
- 2026-10-23: FM3 CPU decode fitted as piecewise from 12 hand readings (fw 13).
  Superseded 2026-12-09: the fit was the float's 64..128 octave.
- 2026-07-01: promoted `matched-singleton` -> `matched` on the FM3 capture axis;
  block-target refusal removed (block-targeted frames carry the same payload).
- 2026-06-30: registered from ForgeFX FM3 offsets + FM9 capture varies-iff-telemetry
  oracle (that oracle read jitter in the CPU float as an output meter).
