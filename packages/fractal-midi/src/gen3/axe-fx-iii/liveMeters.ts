/**
 * Gen-3 CPU load decode (fn=0x01 sub=0x2E preset-status payload).
 *
 * The empty-target `fn=0x01 sub=0x2E` reply that carries the live routing grid
 * (`gridLayout.ts`) opens with a preset-status payload. A host that already
 * polls the grid read gets the CPU load for free, with no extra round-trip.
 *
 * WIRE LAYOUT (offsets into the full frame, F0 included):
 *
 *   f[0..6]    F0 00 01 74 <model> 01 2E
 *   f[7..18]   14-bit sub/field words (f[7] = 0)
 *   f[19..20]  payload BYTE COUNT n, 14-bit (lo, hi)
 *   f[21..]    the payload: n bytes packed as ONE continuous MSB-first septet
 *              stream (no per-chunk realignment), ceil(n*8/7) wire bytes
 *   [-2], [-1] checksum, F7
 *
 * Frame length is `21 + ceil(n*8/7) + 2`: 590 for the FM3's 496-byte payload,
 * 755 for the FM9's 640-byte payload. The FM3 also sends a 606-byte variant
 * (same n, same status payload, 16 extra bytes), so the length check is a floor.
 *
 * Unpacked payload: u32 at 0x08 (scene-related, 0 in every capture), the CPU
 * load as a little-endian FLOAT32 PERCENT at 0x0C, then the 32-byte preset
 * name at 0x10 and the 32-byte scene name after it. The name landing exactly
 * where expected is what pins the alignment.
 *
 * EVIDENCE (2026-12-09, research report in the project's docs):
 *   - Whole-frame decodes: FM9 capture "Song # 2" (10 reads of one preset)
 *     reads 66.13 .. 66.26 %; FM3 community capture "ClaudeAutomatedRun" reads
 *     17.27 %. The only wire bytes that change across the 10 FM9 reads are
 *     f[34..36] (plus the checksum): the low mantissa bits of this float.
 *   - Panel readings: bits 17..23 of the float land in wire byte f[37], which
 *     is the byte the OLD decode (`32 + f[37]/2`, ForgeFX's first version) read.
 *     That 7-bit slice repeats every octave of the exponent, so it was right
 *     only between 32 and 64 %; the FM3 "piecewise" calibration (raw >= 64 ->
 *     raw) was the 64..128 octave. The full float matches every panel reading
 *     on record: Axe-Fx III Mk I 20.0 % (old decode: 72 %), FM9 empty preset
 *     14.5 % (old: 58 %), FM9 built preset 35 %, and all 12 FM3 calibration
 *     points (fw 13) within the slice's truncation.
 *   - Independent: ForgeFX (sKuhLight/forgefx-midi, commit f916875,
 *     2026-11-25) replaced its byte decode with this same float read.
 *
 * NO OUTPUT METERS. Earlier versions reported f[35] / f[36] as a stereo output
 * meter because they vary between reads of a static preset. They vary because
 * they are the CPU float's low mantissa bits, which jitter with the load, so
 * they were never a level. A real output level comes from fn=0x01 sub=0x19
 * reads of the Output block (per ForgeFX), which this codec does not decode yet.
 */
import { FN_PARAMETER_SETGET } from './setParam.js';
import { SUB_ACTION_GRID_LAYOUT } from './gridLayout.js';
import { fractalChecksum } from '../../shared/checksum.js';

const SYSEX_START = 0xf0;
const SYSEX_END = 0xf7;
const FRACTAL_PREFIX = [0x00, 0x01, 0x74] as const;

/** f[19..20]: payload byte count, 14-bit. */
const OFFSET_PAYLOAD_LENGTH = 19;
/** f[21..]: the septet-packed payload. */
const OFFSET_PAYLOAD = 21;
/** Payload byte offset of the CPU float32 (little-endian, percent). */
const PAYLOAD_CPU_OFFSET = 0x0c;
const PAYLOAD_BYTES_NEEDED = PAYLOAD_CPU_OFFSET + 4;

/** Live telemetry decoded from a gen-3 sub=0x2E frame. */
export interface Gen3LiveMeters {
  /**
   * DSP / CPU utilization of the active preset, percent, rounded to 0.1 (the
   * panel's precision). Steady for a given preset, with a jitter of about
   * 0.1 %. Absent when the frame does not carry a valid status payload.
   */
  cpu_percent?: number;
}

/** True when `frame` is a gen-3 fn=0x01 sub=0x2E frame (F0-included). */
function isSub2EFrame(frame: readonly number[]): boolean {
  return (
    frame[0] === SYSEX_START &&
    FRACTAL_PREFIX.every((b, i) => frame[i + 1] === b) &&
    frame[5] === FN_PARAMETER_SETGET &&
    frame[6] === SUB_ACTION_GRID_LAYOUT
  );
}

/**
 * Unpack `nbytes` bytes from one continuous MSB-first 7-bit stream starting at
 * `start`. Returns fewer bytes when the wire runs out.
 */
export function unpackMsbSeptetStream(
  wire: readonly number[],
  start: number,
  nbytes: number,
): number[] {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (let i = start; i < wire.length && out.length < nbytes; i++) {
    acc = ((acc << 7) | (wire[i] & 0x7f)) & 0x7fff;
    bits += 7;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return out;
}

/**
 * The CPU percent carried by a sub=0x2E status reply, unrounded, or
 * `undefined` when the frame is not a complete, checksum-valid status reply
 * or the value is not a finite 0..100.
 */
export function parseGen3CpuPercent(frame: readonly number[]): number | undefined {
  if (!isSub2EFrame(frame) || frame[7] !== 0) return undefined;
  if (frame[frame.length - 1] !== SYSEX_END) return undefined;
  if (fractalChecksum(frame.slice(0, -2)) !== frame[frame.length - 2]) return undefined;
  if (frame.length <= OFFSET_PAYLOAD_LENGTH + 1) return undefined;
  const n = (frame[OFFSET_PAYLOAD_LENGTH] & 0x7f) | ((frame[OFFSET_PAYLOAD_LENGTH + 1] & 0x7f) << 7);
  if (n < PAYLOAD_BYTES_NEEDED) return undefined;
  // >= rather than ===: the FM3 also answers with a 606-byte frame whose
  // payload (same n, same CPU float) is followed by 16 extra bytes.
  if (frame.length < OFFSET_PAYLOAD + Math.ceil((n * 8) / 7) + 2) return undefined;
  const payload = unpackMsbSeptetStream(frame, OFFSET_PAYLOAD, PAYLOAD_BYTES_NEEDED);
  if (payload.length < PAYLOAD_BYTES_NEEDED) return undefined;
  const view = new DataView(new Uint8Array(payload).buffer);
  const percent = view.getFloat32(PAYLOAD_CPU_OFFSET, true);
  return Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent : undefined;
}

/**
 * Decode the live CPU load from a gen-3 sub=0x2E reply frame (the SAME frame
 * `parseGen3GridLayout` reads the routing grid from). Pass the full SysEx
 * frame WITH the leading 0xF0.
 *
 * Throws when `frame` is not a sub=0x2E frame. A sub=0x2E frame without a
 * valid status payload returns `{}` (no CPU figure beats a wrong one).
 * Callers that read meters opportunistically (get_preset) should treat a
 * throw as "no meters" rather than fail the read.
 */
export function parseGen3LiveMeters(frame: readonly number[]): Gen3LiveMeters {
  if (!isSub2EFrame(frame)) {
    throw new Error(
      'parseGen3LiveMeters: not a gen-3 fn=0x01 sub=0x2E frame (expected F0 00 01 74 <model> ' +
        '01 2E at [0..6]).',
    );
  }
  const cpu = parseGen3CpuPercent(frame);
  return cpu !== undefined ? { cpu_percent: Math.round(cpu * 10) / 10 } : {};
}

/**
 * Simulator support: write a preset-status prefix carrying `cpuPercent` into a
 * sub=0x2E frame IN PLACE (bytes f[19..39]: the payload byte count plus the
 * septets of payload bytes 0x00..0x0F), sized from the frame's own length the
 * way the device sizes it (755 -> 640-byte payload, 590 -> 496). The caller
 * recomputes the checksum afterwards. The grid region is tail-anchored, so
 * this never disturbs the grid bitstream.
 */
export function writeGen3StatusCpu(frame: number[], cpuPercent: number): void {
  const n = Math.floor(((frame.length - OFFSET_PAYLOAD - 2) * 7) / 8);
  frame[OFFSET_PAYLOAD_LENGTH] = n & 0x7f;
  frame[OFFSET_PAYLOAD_LENGTH + 1] = (n >> 7) & 0x7f;
  const payload = new Array<number>(PAYLOAD_BYTES_NEEDED).fill(0);
  const f32 = new DataView(new ArrayBuffer(4));
  f32.setFloat32(0, cpuPercent, true);
  for (let i = 0; i < 4; i++) payload[PAYLOAD_CPU_OFFSET + i] = f32.getUint8(i);
  const bits = payload.map((b) => b.toString(2).padStart(8, '0')).join('');
  const septets = Math.ceil(bits.length / 7);
  const padded = bits.padEnd(septets * 7, '0');
  for (let i = 0; i < septets; i++) frame[OFFSET_PAYLOAD + i] = parseInt(padded.slice(i * 7, i * 7 + 7), 2);
}
