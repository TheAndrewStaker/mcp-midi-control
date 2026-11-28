/**
 * The MPC 3 track file container: `.xty` (keygroup track) and `.xtd` (drum
 * track).
 *
 * Owns: the wrapper around a track node. A track file is gzip of five header
 * lines (`ACVS`, the build, `SerialisableTrackData`, `json`, the platform)
 * followed by `{"data": <track>}`. The track is the same node a project holds
 * in `data.tracks[]`, plus what only a track file carries: 128 empty
 * arrangement clips and `recordArm` false. From MPC OS 3.9 a program IS a track
 * file; the unit's own Save > Track writes this shape.
 *
 * The samples a track names sit flat in a sibling folder,
 * `<Name>_[TrackData]/`, under the file names in the track's sample pool.
 *
 * Building the track node itself is `keygroupTrack.ts`.
 */
import { gunzipSync, gzipSync } from 'node:zlib';

import { clonePyJson, dumpsPyJson, parsePyJson, type PyJson, type PyObject } from './pyJson.js';

/** The header the unit's own Save > Track wrote on MPC OS 3.10.1.12. */
export const TRACK_FILE_HEADER: readonly string[] = ['ACVS', '3.10.1.12', 'SerialisableTrackData', 'json', 'Linux'];
/** Folder suffix that holds a track file's samples. */
export const TRACK_DATA_SUFFIX = '_[TrackData]';
/** File extension by program kind. */
export const TRACK_FILE_EXT = { drum: '.xtd', keygroup: '.xty' } as const;
const CLIPS = 128;

/**
 * Add what a track file carries beyond a project's track: the arrangement
 * clips, an empty shared-clip map and `recordArm`. `restName` names clips
 * 1..127 (a drum track's read "Drum 001"); undefined gives them the track's
 * name, as clip 0 always has.
 */
export function asTrackFile(track: PyObject, clip: PyObject, restName?: string): void {
  for (const key of ['arrangementClipMap', 'sharedClipMap', 'recordArm']) {
    if (!(key in track)) throw new RangeError(`the track template has no ${key}`);
  }
  if (!('name' in clip)) throw new RangeError('the clip template has no name');
  const name = track.name as string;
  track.arrangementClipMap = Array.from({ length: CLIPS }, (_x, k) => {
    const value = clonePyJson(clip);
    value.name = k === 0 || restName === undefined ? name : restName;
    return { key: k, value };
  });
  track.sharedClipMap = [];
  track.recordArm = false;
}

/** The text inside the gzip: header lines, then the track as compact JSON. */
export function trackFileText(track: PyObject, header: readonly string[] = TRACK_FILE_HEADER): string {
  return `${header.join('\n')}\n${dumpsPyJson({ data: track })}`;
}

/** The bytes of a `.xty` / `.xtd` file. */
export function serializeTrackFile(track: PyObject, header: readonly string[] = TRACK_FILE_HEADER): Buffer {
  return gzipSync(Buffer.from(trackFileText(track, header), 'utf8'));
}

/** Open a track file. Throws SyntaxError when it is not one. */
export function parseTrackFile(bytes: Uint8Array): { header: string[]; track: PyObject } {
  let text: string;
  try { text = gunzipSync(bytes).toString('utf8'); } catch { throw new SyntaxError('not an MPC track file (it is not gzip)'); }
  const lines = text.split('\n', 5);
  const body = text.slice(lines.join('\n').length + 1);
  if (lines.length < 5 || lines[0] !== 'ACVS' || lines[2] !== 'SerialisableTrackData') {
    throw new SyntaxError('not an MPC track file (its header is not ACVS / SerialisableTrackData)');
  }
  const doc = parsePyJson(body) as { data?: PyJson };
  if (doc === null || typeof doc !== 'object' || doc.data === undefined) throw new SyntaxError('an MPC track file with no data');
  return { header: lines, track: doc.data as PyObject };
}
