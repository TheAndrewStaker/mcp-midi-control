/**
 * The note a sample sounds at, and whether a keygroup's samples sit whole
 * octaves away from the numbers in their file names.
 *
 * Owns: one pitch reading per sample (autocorrelation) and the rule that turns
 * several readings into a warning. It never moves a sample: across 162 bounced
 * instruments the reading was unsteady on about ten (plucked strings, drones,
 * sounds with a layered octave), and on those it gives no answer rather than a wrong one, so it is evidence for the user, not a
 * correction. A file number is the key that was played into the instrument;
 * some instruments sound an octave or two away from it (a bass plugin that
 * plays low E on key 40 sounds note 28).
 */

const WINDOW_START_S = 0.15;
const WINDOW_S = 0.6;
const LOWEST_HZ = 20;
const HIGHEST_HZ = 4500;
/** A lag counts as periodic at this share of the signal's own energy. */
const PERIODIC = 0.5;
/** The shortest lag this close to the best one is the period (the best one alone can be two periods). */
const NEAR_BEST = 0.93;

/** The MIDI note (fractional) `audio` sounds at, or undefined when it is too short or not periodic. */
export function soundingNote(audio: Float64Array, rate: number): number | undefined {
  const maxLag = Math.floor(rate / LOWEST_HZ);
  const minLag = Math.max(2, Math.floor(rate / HIGHEST_HZ));
  const start = Math.floor(WINDOW_START_S * rate);
  const n = Math.min(Math.floor(WINDOW_S * rate), audio.length - start - maxLag - 1);
  if (n < maxLag) return undefined;
  let mean = 0;
  for (let i = start; i < start + n + maxLag + 1; i++) mean += audio[i];
  mean /= n + maxLag + 1;
  const at = (lag: number): number => {
    let s = 0;
    for (let i = start; i < start + n; i++) s += (audio[i] - mean) * (audio[i + lag] - mean);
    return s;
  };
  const zero = at(0);
  if (!(zero > 0)) return undefined;
  const ac = new Float64Array(maxLag + 2);
  let best = 0;
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    ac[lag] = at(lag) / zero;
    if (lag >= minLag && lag <= maxLag && ac[lag] > best) best = ac[lag];
  }
  if (best < PERIODIC) return undefined;
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (ac[lag] < NEAR_BEST * best || ac[lag] < ac[lag - 1] || ac[lag] < ac[lag + 1]) continue;
    const curve = ac[lag - 1] - 2 * ac[lag] + ac[lag + 1];
    const period = lag + (curve === 0 ? 0 : (0.5 * (ac[lag - 1] - ac[lag + 1])) / curve);
    return 69 + 12 * Math.log2(rate / period / 440);
  }
  return undefined;
}

export interface PitchReading {
  /** The note in the file name. */
  named: number;
  /** The note it sounds at. */
  sounding: number;
}

/**
 * Whole octaves the samples sound away from their file numbers (negative: lower),
 * when at least three readings, and at least two in three of all of them, land
 * within half a semitone of the same octave. Otherwise undefined: at pitch, or
 * no steady answer. One stray reading in a set is normal (a breathy top note, a
 * bass string whose second harmonic is the loudest), so agreement is not asked
 * of every one.
 */
export function octaveGap(readings: readonly PitchReading[]): number | undefined {
  const votes = new Map<number, number>();
  for (const r of readings) {
    const octaves = Math.round((r.sounding - r.named) / 12);
    if (Math.abs(r.sounding - r.named - octaves * 12) <= 0.5) votes.set(octaves, (votes.get(octaves) ?? 0) + 1);
  }
  for (const [octaves, count] of votes) {
    if (octaves !== 0 && count >= 3 && count * 3 >= readings.length * 2) return octaves;
  }
  return undefined;
}
