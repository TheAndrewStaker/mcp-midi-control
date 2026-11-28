/**
 * The header of a WAV file: what an MPC track needs to know about a sample.
 *
 * Owns: reading a RIFF/WAVE file's `fmt ` chunk and the size of its `data`
 * chunk without loading the audio (a multisampled instrument is gigabytes).
 * A layer's slice end is the sample's last frame, so the frame count has to be
 * exact.
 *
 * The MPC loads the file as it is; nothing here converts audio.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export interface WavInfo {
  /** Length in sample frames. */
  frames: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  /** 1 = PCM, 3 = IEEE float (an extensible header is resolved to the format it wraps). */
  format: number;
  /** Where the audio starts in the file, in bytes. */
  dataOffset: number;
}

const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
/** Chunks walked before giving up on a file that is not laid out like a WAV. */
const MAX_CHUNKS = 4096;

/** Read a WAV file's header. Throws SyntaxError when the file is not a WAV this can size. */
export function readWavInfo(file: string): WavInfo {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const head = Buffer.alloc(12);
    if (readSync(fd, head, 0, 12, 0) < 12 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') {
      throw new SyntaxError('not a RIFF/WAVE file');
    }
    let fmt: { format: number; channels: number; sampleRate: number; blockAlign: number; bitsPerSample: number } | undefined;
    let dataBytes: number | undefined;
    let dataOffset = 0;
    const chunk = Buffer.alloc(8);
    let at = 12;
    for (let n = 0; n < MAX_CHUNKS && at + 8 <= size && (fmt === undefined || dataBytes === undefined); n++) {
      if (readSync(fd, chunk, 0, 8, at) < 8) break;
      const id = chunk.toString('latin1', 0, 4);
      const len = chunk.readUInt32LE(4);
      if (id === 'fmt ') {
        const body = Buffer.alloc(Math.min(len, 40));
        if (readSync(fd, body, 0, body.length, at + 8) < 16) throw new SyntaxError('its fmt chunk is cut short');
        let format = body.readUInt16LE(0);
        if (format === WAVE_FORMAT_EXTENSIBLE && body.length >= 26) format = body.readUInt16LE(24);
        fmt = { format, channels: body.readUInt16LE(2), sampleRate: body.readUInt32LE(4), blockAlign: body.readUInt16LE(12), bitsPerSample: body.readUInt16LE(14) };
      } else if (id === 'data') {
        // A streamed file can leave the size 0 or 0xFFFFFFFF: the audio then runs to the end of the file.
        dataBytes = len === 0 || len === 0xffffffff || at + 8 + len > size ? size - (at + 8) : len;
        dataOffset = at + 8;
      }
      at += 8 + len + (len % 2);
    }
    if (fmt === undefined) throw new SyntaxError('it has no fmt chunk');
    if (dataBytes === undefined) throw new SyntaxError('it has no data chunk');
    if (fmt.blockAlign < 1 || fmt.channels < 1) throw new SyntaxError('its fmt chunk describes no audio');
    return {
      frames: Math.floor(dataBytes / fmt.blockAlign),
      sampleRate: fmt.sampleRate,
      channels: fmt.channels,
      bitsPerSample: fmt.bitsPerSample,
      format: fmt.format,
      dataOffset,
    };
  } finally {
    closeSync(fd);
  }
}
