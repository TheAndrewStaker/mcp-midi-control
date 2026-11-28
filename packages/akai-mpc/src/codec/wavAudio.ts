/**
 * The start of a WAV file as audio, for measuring a sample's level. Read
 * only; the file an MPC track loads is never converted.
 *
 * Owns: decoding the first seconds of a PCM (8, 16, 24, 32-bit) or float (32,
 * 64-bit) WAV to stereo doubles at a wanted rate. A mono file plays on both
 * sides; channels past the second are dropped. A file at another rate is
 * resampled by linear interpolation, which is enough for a loudness reading.
 */
import { closeSync, openSync, readSync } from 'node:fs';

import { readWavInfo, type WavInfo } from './wavInfo.js';

const WAV_PCM = 1;
const WAV_FLOAT = 3;

function decoder(info: WavInfo): (b: Buffer, at: number) => number {
  const bytes = info.bitsPerSample / 8;
  if (info.format === WAV_FLOAT && bytes === 4) return (b, at) => b.readFloatLE(at);
  if (info.format === WAV_FLOAT && bytes === 8) return (b, at) => b.readDoubleLE(at);
  if (info.format === WAV_PCM && bytes === 1) return (b, at) => (b.readUInt8(at) - 128) / 128;
  if (info.format === WAV_PCM && bytes === 2) return (b, at) => b.readInt16LE(at) / 32768;
  if (info.format === WAV_PCM && bytes === 3) return (b, at) => b.readIntLE(at, 3) / 8388608;
  if (info.format === WAV_PCM && bytes === 4) return (b, at) => b.readInt32LE(at) / 2147483648;
  throw new SyntaxError(`its audio is ${info.bitsPerSample}-bit format ${info.format}, which is not PCM or float`);
}

/** The first `seconds` of `file` as two channels at `rate`. Throws SyntaxError on a WAV this cannot decode. */
export function readWavHead(file: string, seconds: number, rate: number): [Float64Array, Float64Array] {
  const info = readWavInfo(file);
  const sample = decoder(info);
  const width = info.bitsPerSample / 8;
  const frameBytes = width * info.channels;
  // One frame past the span, so the last resampled point has a neighbour to lean on.
  const frames = Math.min(info.frames, Math.ceil(seconds * info.sampleRate) + 1);
  const raw = Buffer.alloc(frames * frameBytes);
  const fd = openSync(file, 'r');
  let got: number;
  try {
    got = readSync(fd, raw, 0, raw.length, info.dataOffset);
  } finally {
    closeSync(fd);
  }
  const n = Math.floor(got / frameBytes);
  const left = new Float64Array(n);
  const right = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const at = i * frameBytes;
    left[i] = sample(raw, at);
    right[i] = info.channels > 1 ? sample(raw, at + width) : left[i];
  }
  if (info.sampleRate === rate) {
    const keep = Math.min(n, Math.floor(seconds * rate));
    return [left.subarray(0, keep), right.subarray(0, keep)];
  }
  const out = Math.min(Math.floor((n * rate) / info.sampleRate), Math.floor(seconds * rate));
  const step = info.sampleRate / rate;
  const resample = (src: Float64Array): Float64Array => {
    const dst = new Float64Array(out);
    for (let i = 0; i < out; i++) {
      const x = i * step;
      const a = Math.floor(x);
      const b = Math.min(a + 1, n - 1);
      dst[i] = src[a] + (src[b] - src[a]) * (x - a);
    }
    return dst;
  };
  return [resample(left), resample(right)];
}
