/**
 * Python's `random.Random(seed_string).randrange(a, b)`, number for number.
 *
 * Owns: the seeded draw the MPC track writers use for the per-pad and
 * per-layer seeds the device draws itself (`randomPlaySeed`,
 * `sliceIncrementRngSeed`). Any generator would make a loadable file. This
 * one is Python's because the track writers are checked byte-for-byte against
 * a Python reference writer, and its seeds are in the bytes.
 *
 * It is CPython's algorithm: a string seed becomes the big-endian integer of
 * `utf8(seed) + sha512(utf8(seed))`, fed to MT19937's `init_by_array` as
 * 32-bit words, least significant first. `randrange(a, b)` is `a +
 * randbelow(b - a)`, and `randbelow(n)` redraws the top `bit_length(n)` bits
 * of one 32-bit output until the value is below `n`.
 */
import { createHash } from 'node:crypto';

const N = 624;
const M = 397;

export class PyRandom {
  private readonly mt = new Uint32Array(N);
  private index = N;

  constructor(seed: string) {
    const text = Buffer.from(seed, 'utf8');
    let bytes = Buffer.concat([text, createHash('sha512').update(text).digest()]);
    let lead = 0;
    while (lead < bytes.length - 1 && bytes[lead] === 0) lead++;
    bytes = bytes.subarray(lead);
    const key: number[] = [];
    for (let end = bytes.length; end > 0; end -= 4) {
      let word = 0;
      for (let k = Math.max(0, end - 4); k < end; k++) word = (word * 256 + bytes[k]) >>> 0;
      key.push(word);
    }
    this.initByArray(key);
  }

  private initGenrand(s: number): void {
    const mt = this.mt;
    mt[0] = s >>> 0;
    for (let i = 1; i < N; i++) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = (Math.imul(1812433253, prev) + i) >>> 0;
    }
    this.index = N;
  }

  private initByArray(key: readonly number[]): void {
    const mt = this.mt;
    this.initGenrand(19650218);
    let i = 1;
    let j = 0;
    for (let k = Math.max(N, key.length); k > 0; k--) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = ((mt[i] ^ Math.imul(prev, 1664525)) + key[j] + j) >>> 0;
      i++;
      j++;
      if (i >= N) { mt[0] = mt[N - 1]; i = 1; }
      if (j >= key.length) j = 0;
    }
    for (let k = N - 1; k > 0; k--) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = ((mt[i] ^ Math.imul(prev, 1566083941)) - i) >>> 0;
      i++;
      if (i >= N) { mt[0] = mt[N - 1]; i = 1; }
    }
    mt[0] = 0x80000000;
  }

  private next32(): number {
    const mt = this.mt;
    if (this.index >= N) {
      for (let k = 0; k < N; k++) {
        const y = (mt[k] & 0x80000000) | (mt[(k + 1) % N] & 0x7fffffff);
        mt[k] = mt[(k + M) % N] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      this.index = 0;
    }
    let y = mt[this.index++];
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }

  /** A whole number in [start, stop). `stop - start` must fit 32 bits. */
  randrange(start: number, stop: number): number {
    const n = stop - start;
    if (!Number.isInteger(n) || n < 1 || n > 0xffffffff) throw new RangeError(`randrange(${start}, ${stop})`);
    const bits = 32 - Math.clz32(n);
    for (;;) {
      const r = this.next32() >>> (32 - bits);
      if (r < n) return start + r;
    }
  }
}
