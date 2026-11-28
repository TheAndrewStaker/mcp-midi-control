/**
 * What kind of instrument a keygroup is, read from its name, and the amp
 * release Akai gives that kind.
 *
 * The numbers are the median release of Akai's own stock keygroups, by the
 * family prefix Akai names them with (`Keys-Grand Piano`, `Pad-...`): 160
 * factory instrument tracks from the MPC 3 content (saved by 3.8.0 and 3.9.1),
 * each read for `keygroup.synthSection.ampEnvelope.Release` and converted with
 * the knob scale measured on a One G2. Spread within a family is wide (pads
 * run 0.03 to 2.9 s), so this is a starting point that sits with stock
 * content, not a rule; `release` overrides it.
 *
 * Akai ships no mallet, wind or choir keygroups. Those names map to the
 * nearest stock family and say so in `basis`.
 */
export type KeygroupFamily = 'bass' | 'synth' | 'pad' | 'lead' | 'pluck' | 'string' | 'keys' | 'guitar' | 'brass' | 'sfx';

interface StockFamily {
  /** Median release, seconds. */
  release: number;
  /** Stock keygroups measured. */
  count: number;
  /** Akai's prefix for the family. */
  label: string;
}

export const STOCK_FAMILY: Readonly<Record<KeygroupFamily, StockFamily>> = {
  bass: { release: 0.087, count: 39, label: 'Bass' },
  synth: { release: 0.068, count: 35, label: 'Synth' },
  pad: { release: 0.661, count: 25, label: 'Pad' },
  lead: { release: 0.025, count: 22, label: 'Lead' },
  pluck: { release: 0.375, count: 14, label: 'Pluck' },
  string: { release: 0.166, count: 9, label: 'String' },
  keys: { release: 0.098, count: 8, label: 'Keys' },
  guitar: { release: 0.141, count: 3, label: 'Guitar' },
  brass: { release: 0.085, count: 2, label: 'Brass' },
  sfx: { release: 0.087, count: 2, label: 'SFX' },
};

/** Median release of all 160 stock keygroups, for a name that fits no family. */
export const STOCK_RELEASE_ALL = 0.107;
const STOCK_COUNT_ALL = 160;

/** Words that place a name in a family. The first group is Akai's own prefix; the rest are near kin. */
const WORDS: readonly [KeygroupFamily, readonly string[], readonly string[]][] = [
  ['bass', ['bass'], ['sub', '808']],
  ['pad', ['pad', 'pads'], ['choir', 'choirs', 'vox', 'voices', 'atmosphere', 'drone']],
  ['lead', ['lead'], []],
  ['pluck', ['pluck'], ['mallet', 'mallets', 'bell', 'bells', 'vibraphone', 'vibes', 'marimba', 'xylophone', 'glockenspiel', 'kalimba', 'celesta', 'harp', 'koto', 'santur']],
  ['string', ['string', 'strings'], ['violin', 'violins', 'viola', 'violas', 'cello', 'cellos']],
  ['keys', ['keys'], ['piano', 'pianos', 'rhodes', 'wurli', 'wurlitzer', 'clav', 'clavinet', 'organ', 'harpsichord', 'mellotron', 'ep']],
  ['guitar', ['guitar', 'guitars'], ['banjo', 'ukulele', 'mandolin']],
  ['brass', ['brass'], ['horn', 'horns', 'trumpet', 'trombone', 'sax', 'saxophone', 'flute', 'clarinet', 'oboe', 'woodwind', 'woodwinds', 'wind', 'winds']],
  ['sfx', ['sfx', 'fx'], []],
  ['synth', ['synth'], []],
];

/**
 * How a keygroup called `name` is leveled: a bass against the bass reference,
 * everything else against the piano reference; a piano gets the steeper
 * velocity response official pianos have.
 */
export function levelClass(name: string): { role: 'bass' | 'harmonic'; piano: boolean } {
  const words = name.toLowerCase().split(/[^a-z0-9]+/);
  return { role: stockRelease(name).family === 'bass' ? 'bass' : 'harmonic', piano: words.includes('piano') || words.includes('pianos') };
}

export interface StockRelease {
  /** Seconds. */
  release: number;
  /** Undefined when the name fits no family. */
  family?: KeygroupFamily;
  /** Where the number comes from, for the user. */
  basis: string;
}

/**
 * The stock release for a keygroup called `name`. Akai's `Family-Name` prefix
 * decides first; failing that, a family word anywhere in the name.
 */
export function stockRelease(name: string): StockRelease {
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== '');
  const prefix = name.includes('-') ? name.split('-', 1)[0].trim().toLowerCase() : undefined;
  const hit = (pick: (own: readonly string[], kin: readonly string[]) => string | undefined): StockRelease | undefined => {
    for (const [family, own, kin] of WORDS) {
      const word = pick(own, kin);
      if (word === undefined) continue;
      const f = STOCK_FAMILY[family];
      const near = own.includes(word) ? '' : `, the nearest stock family to "${word}"`;
      return { release: f.release, family, basis: `median of Akai's ${f.count} stock ${f.label} keygroups${near}` };
    }
    return undefined;
  };
  const all = (own: readonly string[], kin: readonly string[]): readonly string[] => [...own, ...kin];
  return (prefix !== undefined ? hit((own, kin) => all(own, kin).find((w) => w === prefix)) : undefined)
    ?? hit((own, kin) => all(own, kin).find((w) => words.includes(w)))
    ?? { release: STOCK_RELEASE_ALL, basis: `median of all ${STOCK_COUNT_ALL} Akai stock keygroups (the name names no instrument family)` };
}
