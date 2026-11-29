/**
 * Finding an MPC on the local network.
 *
 * Owns: one DNS-SD question and the reading of its answers. An MPC on MPC OS
 * announces itself as an `_inmusic-device._tcp` service: the answer carries
 * its name with serial (`device-name`), its network hardware address
 * (`device-instance-location`), its host name and its address. Seen on a One
 * G2, MPC OS 3.10.1 (2026-11-29); the address moved three times in three days
 * while the announcement stayed the same.
 *
 * The question goes out once on every IPv4 network this computer is on, and
 * asks for answers straight back (no multicast listener, so no firewall rule).
 */
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';

export const INMUSIC_SERVICE = '_inmusic-device._tcp.local';
const MDNS_ADDRESS = '224.0.0.251';
const MDNS_PORT = 5353;
const TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33 } as const;

export interface FoundUnit {
  /** As the unit names itself, e.g. `MPC One  f26c9c83e9ed0558`. */
  name: string;
  /** Its host name, e.g. `mpc-one.local`. */
  host?: string;
  /** IPv4 address it answered with (the record it sent, or where the answer came from). */
  address: string;
  /** Network hardware address, the one thing that stays put, e.g. `F0:23:AE:43:16:AD`. */
  hardware?: string;
}

/** The question: PTR for `service`, answers wanted by unicast. */
export function buildQuery(service: string = INMUSIC_SERVICE): Buffer {
  const labels = service.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l, 'ascii')]));
  return Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), ...labels, Buffer.from([0, 0, TYPE.PTR, 0x80, 0x01])]);
}

/** A DNS name at `at`, following compression pointers. Returns the name and the offset after it. */
function readName(msg: Buffer, at: number): [string, number] {
  const parts: string[] = [];
  let i = at;
  let end = -1;
  for (let hops = 0; hops < 32; hops++) {
    if (i >= msg.length) throw new RangeError('name runs past the message');
    const len = msg[i];
    if (len === 0) return [parts.join('.'), end < 0 ? i + 1 : end];
    if ((len & 0xc0) === 0xc0) {
      if (i + 1 >= msg.length) throw new RangeError('pointer runs past the message');
      if (end < 0) end = i + 2;
      i = ((len & 0x3f) << 8) | msg[i + 1];
    } else {
      if (i + 1 + len > msg.length) throw new RangeError('label runs past the message');
      parts.push(msg.toString('latin1', i + 1, i + 1 + len));
      i += 1 + len;
    }
  }
  throw new RangeError('name loops');
}

/** The units one answer describes. `from` is the address it came from. A malformed answer describes none. */
export function parseAnswer(msg: Buffer, from: string, service: string = INMUSIC_SERVICE): FoundUnit[] {
  try {
    if (msg.length < 12) return [];
    let at = 12;
    for (let q = msg.readUInt16BE(4); q > 0; q--) at = readName(msg, at)[1] + 4;
    const records = msg.readUInt16BE(6) + msg.readUInt16BE(8) + msg.readUInt16BE(10);
    const instances: string[] = [];
    const txt = new Map<string, Map<string, string>>();
    const target = new Map<string, string>();
    const address = new Map<string, string>();
    for (let r = 0; r < records; r++) {
      const [name, after] = readName(msg, at);
      const type = msg.readUInt16BE(after);
      const length = msg.readUInt16BE(after + 8);
      const data = after + 10;
      if (data + length > msg.length) return [];
      const key = name.toLowerCase();
      if (type === TYPE.PTR && key === service) instances.push(readName(msg, data)[0]);
      else if (type === TYPE.SRV) target.set(key, readName(msg, data + 6)[0]);
      else if (type === TYPE.A && length === 4) address.set(key, [...msg.subarray(data, data + 4)].join('.'));
      else if (type === TYPE.TXT) {
        const fields = new Map<string, string>();
        for (let i = data; i < data + length;) {
          const n = msg[i];
          const entry = msg.toString('utf8', i + 1, Math.min(i + 1 + n, data + length));
          const eq = entry.indexOf('=');
          if (eq > 0) fields.set(entry.slice(0, eq).toLowerCase(), entry.slice(eq + 1));
          i += 1 + n;
        }
        txt.set(key, fields);
      }
      at = data + length;
    }
    return instances.map((instance) => {
      const fields = txt.get(instance.toLowerCase());
      const host = target.get(instance.toLowerCase());
      const hardware = fields?.get('device-instance-location');
      return {
        name: fields?.get('device-name')?.trim() || instance.slice(0, Math.max(0, instance.length - service.length - 1)) || instance,
        ...(host !== undefined ? { host } : {}),
        address: (host !== undefined ? address.get(host.toLowerCase()) : undefined) ?? from,
        ...(hardware !== undefined && hardware !== '' ? { hardware: hardware.toUpperCase() } : {}),
      };
    });
  } catch {
    return [];
  }
}

/** This computer's IPv4 addresses on real networks. */
const localAddresses = (): string[] =>
  Object.values(networkInterfaces()).flatMap((list) => (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address));

/** Every inMusic unit that answers within `waitMs`, one entry per unit. */
export function findUnits(waitMs = 1500): Promise<FoundUnit[]> {
  return new Promise((resolve) => {
    const found = new Map<string, FoundUnit>();
    const sockets = localAddresses().map((local) => {
      const socket = createSocket({ type: 'udp4', reuseAddr: true });
      socket.on('error', () => { /* a network that cannot send is skipped */ });
      socket.on('message', (msg, from) => {
        for (const unit of parseAnswer(msg, from.address)) found.set(unit.hardware ?? unit.address, unit);
      });
      socket.bind(0, local, () => {
        const query = buildQuery();
        const send = (): void => { try { socket.send(query, MDNS_PORT, MDNS_ADDRESS, () => { /* best effort */ }); } catch { /* closed */ } };
        send();
        // Once more: a wireless unit can sleep through the first.
        setTimeout(send, Math.min(400, waitMs / 2)).unref();
      });
      return socket;
    });
    setTimeout(() => {
      for (const s of sockets) { try { s.close(); } catch { /* never bound */ } }
      resolve([...found.values()]);
    }, waitMs);
  });
}

/** True for a unit that calls itself an MPC. */
export const isMpc = (unit: FoundUnit): boolean => /\bmpc\b/i.test(unit.name) || /^mpc\b/i.test(unit.host ?? '');
