/**
 * A tar archive written as a stream, for sending many files to the MPC in one
 * SSH call (`tar xf -` on the unit). Write only: nothing here reads an archive.
 *
 * Plain ustar headers. A path longer than the 100-byte name field goes out as
 * a GNU long-name record ahead of its header, which the unit's tar (busybox)
 * and every desktop tar read. Parent folders are written as their own entries
 * so the receiving tar never has to guess them.
 */
import { createReadStream, statSync } from 'node:fs';
import type { Writable } from 'node:stream';

const BLOCK = 512;

export interface TarFile {
  /** Path inside the archive, forward slashes, no leading slash. */
  name: string;
  /** The file on this computer. */
  from: string;
}

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0';
}

/** One 512-byte header. `type` is '0' file, '5' folder, 'L' GNU long name. */
export function tarHeader(name: string, size: number, type: '0' | '5' | 'L', mtime = 0): Buffer {
  const h = Buffer.alloc(BLOCK);
  const raw = Buffer.from(name, 'utf8');
  raw.copy(h, 0, 0, Math.min(raw.length, 100));
  h.write(octal(type === '5' ? 0o755 : 0o644, 8), 100, 'latin1');
  h.write(octal(0, 8), 108, 'latin1');
  h.write(octal(0, 8), 116, 'latin1');
  h.write(octal(size, 12), 124, 'latin1');
  h.write(octal(mtime, 12), 136, 'latin1');
  h.fill(0x20, 148, 156); // checksum field counts as spaces while summing
  h.write(type, 156, 'latin1');
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
  return h;
}

const pad = (size: number): Buffer => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/** The header block(s) for one entry: a long-name record first when the path needs it. */
export function tarEntryHead(name: string, size: number, type: '0' | '5', mtime = 0): Buffer {
  const raw = Buffer.from(name, 'utf8');
  if (raw.length <= 100) return tarHeader(name, size, type, mtime);
  const data = Buffer.concat([raw, Buffer.from([0])]);
  return Buffer.concat([tarHeader('././@LongLink', data.length, 'L'), data, pad(data.length), tarHeader(name, size, type, mtime)]);
}

function write(out: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    out.write(chunk, (err) => (err ? reject(err) : resolve()));
  });
}

/** Write `files` to `out` as one archive and end it. Folders come before the files in them. */
export async function writeTar(out: Writable, files: readonly TarFile[]): Promise<void> {
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.name.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  for (const d of [...dirs].sort()) await write(out, tarEntryHead(`${d}/`, 0, '5'));
  for (const f of files) {
    const st = statSync(f.from);
    await write(out, tarEntryHead(f.name, st.size, '0', Math.floor(st.mtimeMs / 1000)));
    let sent = 0;
    for await (const chunk of createReadStream(f.from)) {
      sent += (chunk as Buffer).length;
      await write(out, chunk as Buffer);
    }
    if (sent !== st.size) throw new Error(`${f.from} changed size while it was being sent`);
    await write(out, pad(st.size));
  }
  await write(out, Buffer.alloc(BLOCK * 2));
  await new Promise<void>((resolve) => out.end(resolve));
}
