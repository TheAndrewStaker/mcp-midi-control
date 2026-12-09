/**
 * Gen-3 CPU decode goldens (fn=0x01 sub=0x2E preset-status payload).
 *
 * The CPU load is a little-endian float32 percent at payload offset 0x0C, the
 * payload being one continuous MSB-first septet stream from f[21] with its
 * byte count at f[19..20] (see `liveMeters.ts` for the evidence). These cases
 * lock: the decode against real FM9 / FM3 frames, the panel readings that the
 * old one-byte decode got wrong, and the frame-validity gates.
 */
import { parseGen3LiveMeters, parseGen3CpuPercent } from '../../../src/gen3/axe-fx-iii/index.js';
import { fractalChecksum } from '../../../src/shared/checksum.js';
import { FM9_SONG2_A, FM9_SONG2_B, FM3_CLAUDEAUTO } from './sub2eStatusFrames.fixture.js';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

const hex = (s: string): number[] => s.trim().split(/\s+/).map((b) => parseInt(b, 16));

/** Pack bytes into one continuous MSB-first septet stream (the device's packing). */
function packMsbSeptets(bytes: readonly number[]): number[] {
  const bits = bytes.map((b) => b.toString(2).padStart(8, '0')).join('');
  const padded = bits.padEnd(Math.ceil(bits.length / 7) * 7, '0');
  const out: number[] = [];
  for (let i = 0; i < padded.length; i += 7) out.push(parseInt(padded.slice(i, i + 7), 2));
  return out;
}

/** A checksum-valid status reply whose payload carries `cpu` at 0x0C. */
function statusFrame(model: number, cpu: number, payloadLen = 640): number[] {
  const payload = new Array(payloadLen).fill(0);
  const f32 = new DataView(new ArrayBuffer(4));
  f32.setFloat32(0, cpu, true);
  for (let i = 0; i < 4; i++) payload[0x0c + i] = f32.getUint8(i);
  const head = [0xf0, 0x00, 0x01, 0x74, model, 0x01, 0x2e, ...new Array(12).fill(0), payloadLen & 0x7f, payloadLen >> 7];
  const body = [...head, ...packMsbSeptets(payload)];
  return [...body, fractalChecksum(body), 0xf7];
}

const cases: Array<() => void> = [];

// 0. Real FM9 frames: steady ~66.2 % across reads; the old byte decode said 65.
cases.push(() => {
  const a = parseGen3CpuPercent(hex(FM9_SONG2_A));
  const b = parseGen3CpuPercent(hex(FM9_SONG2_B));
  assert(a !== undefined && Math.abs(a - 66.2645) < 1e-3, `FM9 frame A should read 66.26 %, got ${a}`);
  assert(b !== undefined && Math.abs(b - 66.1782) < 1e-3, `FM9 frame B should read 66.18 %, got ${b}`);
  assert(parseGen3LiveMeters(hex(FM9_SONG2_A)).cpu_percent === 66.3, 'FM9 cpu_percent rounds to 66.3');
});

// 1. Real FM3 frame (590 bytes, 496-byte payload): 17.27 %; the old decode said 66.5.
cases.push(() => {
  const c = parseGen3CpuPercent(hex(FM3_CLAUDEAUTO));
  assert(c !== undefined && Math.abs(c - 17.2671) < 1e-3, `FM3 frame should read 17.27 %, got ${c}`);
  assert(parseGen3LiveMeters(hex(FM3_CLAUDEAUTO)).cpu_percent === 17.3, 'FM3 cpu_percent rounds to 17.3');
});

// 2. No output meters any more: f[35]/f[36] were the float's low mantissa bits.
cases.push(() => {
  const m = parseGen3LiveMeters(hex(FM9_SONG2_A)) as Record<string, unknown>;
  assert(!('output_left' in m) && !('output_right' in m), 'output meters must not be reported');
});

// 3. Panel readings the old byte decode got wrong now round-trip, on every model:
//    III 20.0 % (old 72), FM9 empty 14.5 % (old 58), FM9 built 35 %, FM3 82.5 % / 52.8 %.
cases.push(() => {
  for (const [model, cpu] of [[0x10, 20], [0x12, 14.5], [0x12, 35], [0x11, 82.5], [0x11, 52.8], [0x12, 0], [0x10, 100]] as const) {
    const len = model === 0x11 ? 496 : 640;
    const got = parseGen3LiveMeters(statusFrame(model, cpu, len)).cpu_percent;
    assert(got === cpu, `model 0x${model.toString(16)} ${cpu} % decoded as ${got}`);
  }
});

// 4. The wire byte the old decode read (f[37]) is bits 17..23 of the float.
//    Every recorded (f[37], panel) pair is consistent with that: for each, the
//    smallest float in the panel's octave whose f[37] equals the recorded byte
//    sits within 0.5 % of the panel (the 12-point FM3 calibration, fw 13, and
//    the III / FM9 readings that falsified the old decode).
cases.push(() => {
  const points: Array<[number, number]> = [
    [82, 82.5], [72, 72.0], [57, 61.0], [51, 57.7], [43, 54.0], [41, 52.8],
    [78, 78.3], [76, 76.4], [74, 73.8], [66, 66.2], [60, 62.0], [41, 52.9],
    [80, 20.0], [52, 14.5], [53, 14.7], [6, 35.0],
  ];
  for (const [raw, panel] of points) {
    const octave = 2 ** Math.floor(Math.log2(panel));
    const sliceFloor = octave * (1 + (raw & 0x3f) / 64);
    assert(Math.abs(sliceFloor - panel) <= 0.5, `f[37]=${raw} puts ${sliceFloor} % next to a panel ${panel} %`);
    const f = statusFrame(0x11, sliceFloor, 496);
    assert(f[37] === raw, `${sliceFloor} % should put ${raw} in f[37], got ${f[37]}`);
  }
});

// 5. Validity gates: a bad checksum, a wrong length, or a missing status
//    payload gives no CPU figure (never a guessed one).
cases.push(() => {
  const good = statusFrame(0x12, 40);
  const badSum = [...good];
  badSum[badSum.length - 2] ^= 1;
  assert(parseGen3CpuPercent(badSum) === undefined, 'bad checksum rejected');
  const short = [...good.slice(0, -3), ...good.slice(-2)];
  assert(parseGen3CpuPercent(short) === undefined, 'length mismatch rejected');
  const tiny = [0xf0, 0x00, 0x01, 0x74, 0x12, 0x01, 0x2e, 0x00];
  const t = [...tiny, fractalChecksum(tiny), 0xf7];
  assert(parseGen3CpuPercent(t) === undefined, 'no payload, no CPU');
  assert(parseGen3LiveMeters(t).cpu_percent === undefined, 'meters carry no CPU for a bare frame');
  assert(parseGen3CpuPercent(statusFrame(0x12, 250)) === undefined, 'out-of-range value rejected');
  assert(parseGen3CpuPercent(statusFrame(0x12, Number.NaN)) === undefined, 'NaN rejected');
});

// 6. A non-sub=0x2E frame throws (no silent mis-decode of another frame type).
cases.push(() => {
  const f = statusFrame(0x12, 40);
  f[6] = 0x09;
  let threw = false;
  try {
    parseGen3LiveMeters(f);
  } catch {
    threw = true;
  }
  assert(threw, 'a non-sub=0x2E frame must throw');
});

export function runGen3LiveMetersTests(): void {
  for (const c of cases) c();
}
export const GEN3_LIVEMETERS_CASE_COUNT = cases.length;
