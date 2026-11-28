/**
 * JSON that keeps the difference between `1` and `1.0`, written the way
 * Python's `json.dumps(x, separators=(",", ":"))` writes it.
 *
 * Owns: the number-typed JSON tree the MPC track writers build on. Two reasons
 * it exists instead of `JSON.parse` / `JSON.stringify`:
 *
 *   - The MPC writes doubles with a decimal point (`"tempo":0.0`) and whole
 *     numbers without. `JSON.parse` loses that, so a rewrite through it turns
 *     every `0.0` into `0`. Here a number with a point or an exponent parses
 *     to a `PyFloat`, a whole number to `number` (or `bigint` past 2^53: the
 *     templates hold a 9223372036854775807).
 *   - The reference writer these files are checked against is Python, and the
 *     check is byte-for-byte on the text. So a float prints as Python's `repr`
 *     prints it (`1e-05`, `1.0`, shortest round-trip digits), and strings are
 *     ASCII-only with `\uXXXX` escapes.
 *
 * Objects keep their key order. A key that looks like an array index ("0",
 * "17") is refused, because JavaScript would silently move it to the front.
 */

/** A JSON number that had a decimal point or an exponent. */
export class PyFloat {
  constructor(readonly value: number) {}
}

export type PyJson = null | boolean | number | bigint | string | PyFloat | PyJson[] | { [key: string]: PyJson };
export type PyObject = { [key: string]: PyJson };

/** Python's `repr` of a finite double. */
export function pyFloatRepr(x: number): string {
  if (!Number.isFinite(x)) throw new RangeError(`not a finite number: ${x}`);
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
  const [mantissa, e] = Math.abs(x).toExponential().split('e');
  const digits = mantissa.replace('.', '');
  const exp = Number(e);
  const sign = x < 0 ? '-' : '';
  if (exp < -4 || exp >= 16) {
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    return `${sign}${m}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`;
  }
  if (exp < 0) return `${sign}0.${'0'.repeat(-exp - 1)}${digits}`;
  if (digits.length <= exp + 1) return `${sign}${digits}${'0'.repeat(exp + 1 - digits.length)}.0`;
  return `${sign}${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
}

/** A double rounded to the nearest 32-bit float, which is how the MPC stores most of its values. */
export const f32 = (x: number): number => Math.fround(x);

const INDEX_KEY = /^(0|[1-9]\d*)$/;

export function parsePyJson(text: string): PyJson {
  let i = 0;
  const fail = (what: string): never => { throw new SyntaxError(`${what} at offset ${i}`); };
  const ws = (): void => { while (i < text.length && (text[i] === ' ' || text[i] === '\n' || text[i] === '\r' || text[i] === '\t')) i++; };
  const value = (): PyJson => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const out: PyObject = {};
      ws();
      if (text[i] === '}') { i++; return out; }
      for (;;) {
        ws();
        if (text[i] !== '"') fail('expected a key');
        const key = string();
        if (INDEX_KEY.test(key)) fail(`key "${key}" would be reordered`);
        ws();
        if (text[i++] !== ':') fail('expected ":"');
        out[key] = value();
        ws();
        const d = text[i++];
        if (d === '}') return out;
        if (d !== ',') fail('expected "," or "}"');
      }
    }
    if (c === '[') {
      i++;
      const out: PyJson[] = [];
      ws();
      if (text[i] === ']') { i++; return out; }
      for (;;) {
        out.push(value());
        ws();
        const d = text[i++];
        if (d === ']') return out;
        if (d !== ',') fail('expected "," or "]"');
      }
    }
    if (c === '"') return string();
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    if (text.startsWith('null', i)) { i += 4; return null; }
    const m = /^-?\d+(\.\d+)?([eE][-+]?\d+)?/.exec(text.slice(i, i + 40));
    if (m === null) return fail('unexpected character');
    i += m[0].length;
    if (m[1] !== undefined || m[2] !== undefined) return new PyFloat(Number(m[0]));
    const n = Number(m[0]);
    return Number.isSafeInteger(n) ? n : BigInt(m[0]);
  };
  const string = (): string => {
    const start = i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= text.length) fail('unterminated string');
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const out = value();
  ws();
  if (i !== text.length) fail('trailing text');
  return out;
}

const str = (s: string): string =>
  JSON.stringify(s).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Compact text, as Python's `json.dumps(x, separators=(",", ":"))` writes it. */
export function dumpsPyJson(v: PyJson): string {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    if (!Number.isInteger(v)) throw new TypeError(`a fractional number must be a PyFloat: ${v}`);
    return String(v);
  }
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'string') return str(v);
  if (v instanceof PyFloat) return pyFloatRepr(v.value);
  if (Array.isArray(v)) return `[${v.map(dumpsPyJson).join(',')}]`;
  return `{${Object.entries(v).map(([k, x]) => `${str(k)}:${dumpsPyJson(x)}`).join(',')}}`;
}

/** A deep copy. `PyFloat`s are immutable and shared. */
export function clonePyJson<T extends PyJson>(v: T): T {
  if (Array.isArray(v)) return v.map(clonePyJson) as T;
  if (v !== null && typeof v === 'object' && !(v instanceof PyFloat)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clonePyJson(x)])) as T;
  }
  return v;
}

/** The object at `path` (dot-separated keys; a segment into an array is its index). */
export function nodeAt(root: PyJson, path: string): PyJson {
  let node = root;
  for (const key of path.split('.')) {
    if (Array.isArray(node)) node = node[Number(key)];
    else if (node !== null && typeof node === 'object' && !(node instanceof PyFloat)) node = node[key];
    else throw new RangeError(`no "${key}" on the way to ${path}`);
    if (node === undefined) throw new RangeError(`the template has no ${path}`);
  }
  return node;
}

/**
 * Set the value at `path`, typed like the value already there: a float slot
 * takes the 32-bit rounding of the number, a whole-number slot refuses a
 * fraction, a boolean slot takes a boolean, a string slot a string. A path the
 * template does not hold is refused, so nothing is ever added by a typo.
 */
export function putTyped(root: PyJson, path: string, value: number | boolean | string): void {
  const cut = path.lastIndexOf('.');
  const parent = cut < 0 ? root : nodeAt(root, path.slice(0, cut));
  const key = cut < 0 ? path : path.slice(cut + 1);
  if (parent === null || typeof parent !== 'object' || parent instanceof PyFloat) throw new RangeError(`${path}: its parent is not an object`);
  const holder = parent as Record<string, PyJson>;
  const slot = Array.isArray(parent) ? Number(key) : key;
  const old = holder[slot as string];
  if (old === undefined) throw new RangeError(`the template has no ${path}`);
  let next: PyJson;
  if (typeof old === 'boolean') {
    if (typeof value !== 'boolean') throw new TypeError(`${path} takes true or false, got ${String(value)}`);
    next = value;
  } else if (old instanceof PyFloat) {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${path} takes a number, got ${String(value)}`);
    next = new PyFloat(f32(value));
  } else if (typeof old === 'number' || typeof old === 'bigint') {
    if (typeof value !== 'number' || !Number.isInteger(value)) throw new TypeError(`${path} takes a whole number, got ${String(value)}`);
    next = value;
  } else if (typeof old === 'string') {
    if (typeof value !== 'string') throw new TypeError(`${path} takes text, got ${String(value)}`);
    next = value;
  } else {
    throw new TypeError(`${path} is not a single value`);
  }
  holder[slot as string] = next;
}
