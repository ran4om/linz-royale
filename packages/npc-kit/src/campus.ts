/**
 * JKU Linz campus landmarks in GAME coordinates (metres, +X east, +Z south).
 *
 * Positions come from the game's map builder (`tools/map-builder/build_jku_map.py`).
 * Entries marked `approx: true` have no fixed spot in the map yet; the game should
 * override them with `NavData.landmarks` once the map ships. Use `resolveLandmark()`
 * so NPC tools accept ids, names and loose spellings ("sci park", "teich", "kepler").
 */

export interface CampusLandmark {
  /** Matches the game's `LandmarkId` where one exists. */
  id: string;
  name: string;
  /** [x, z] metres. */
  xz: [number, number];
  /** Extra words players and models use for this place. */
  aliases: string[];
  /** One-line in-world description NPCs can riff on. */
  blurb: string;
  approx?: boolean;
}

export const CAMPUS_LANDMARKS: readonly CampusLandmark[] = [
  {
    id: 'science_park',
    name: 'Science Park',
    xz: [194, 10],
    aliases: ['science park', 'sci park', 'sp1', 'sp2', 'sp3', 'sp4', 'sp5', 'science'],
    blurb: 'Five glass blocks, hot loot, and Wi-Fi towers on the roofs.',
  },
  {
    id: 'kepler',
    name: 'Kepler Gebäude',
    xz: [-32, 32],
    aliases: ['kepler', 'keplergebaeude', 'kepler building', 'kepler plaza', 'hoersaal', 'lecture hall'],
    blurb: 'Lecture halls, wide stairs and a defense turret on the plaza.',
  },
  {
    id: 'tnf',
    name: 'TNF Turm',
    xz: [-118, -4],
    aliases: ['tnf', 'tnf tower', 'tower', 'turm'],
    blurb: 'The tallest sightline on campus. DMR players love it.',
  },
  {
    id: 'pond',
    name: 'JKU Teich',
    xz: [-66, -42],
    aliases: ['pond', 'teich', 'uniteich', 'lake', 'water'],
    blurb: 'The campus pond. Deep water slows you down; ducks judge you.',
  },
  {
    id: 'teichwerk',
    name: 'Teichwerk',
    xz: [-48, -24],
    aliases: ['teichwerk', 'pavilion', 'dj', 'stage'],
    blurb: 'The floating wooden pavilion on the Teich, home of the pond DJ.',
  },
  {
    id: 'mensa',
    name: 'Mensa',
    xz: [-8, 110],
    aliases: ['mensa', 'cafeteria', 'canteen', 'food', 'kaffee', 'coffee', 'espresso'],
    blurb: 'The canteen. Espresso heals, schnitzel does not count as armor.',
  },
  {
    id: 'library',
    name: 'Learning Center / Library',
    xz: [35, 91],
    aliases: ['library', 'bibliothek', 'learning center', 'lc'],
    blurb: 'Quiet floors, a mesh Wi-Fi node, and very loud footsteps.',
  },
  {
    id: 'lit',
    name: 'LIT Open Innovation Center',
    xz: [70, 40],
    aliases: ['lit', 'oic', 'open innovation', 'innovation center'],
    blurb: 'Glass, prototypes, and a suspicious number of 3D printers.',
    approx: true,
  },
  {
    id: 'castle',
    name: 'Schloss Auhof',
    xz: [-140, 60],
    aliases: ['castle', 'schloss', 'auhof', 'schloss auhof'],
    blurb: 'The old castle on campus. Thick walls, great for a last stand.',
    approx: true,
  },
  {
    id: 'tram',
    name: 'Altenberger Straße Tram Stop',
    xz: [-215, -8],
    aliases: ['tram', 'strassenbahn', 'bim', 'altenberger', 'tram stop', 'linz ag'],
    blurb: 'Tram line terminus. The overhead grid can be hacked to arc anyone nearby.',
  },
];

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** Find a landmark by id, name or alias (case/accent-insensitive). */
export function resolveLandmark(query: string, extra: readonly CampusLandmark[] = []): CampusLandmark | null {
  const q = norm(query);
  if (!q) return null;
  const all = [...extra, ...CAMPUS_LANDMARKS];
  for (const lm of all) {
    if (norm(lm.id) === q || norm(lm.name) === q || lm.aliases.some((a) => norm(a) === q)) return lm;
  }
  // Loose pass: whole-word containment either way ("the tnf tower" -> TNF, "science" -> Science Park).
  const padded = ` ${q} `;
  const containsWord = (hay: string, word: string) => word.length >= 2 && ` ${hay} `.includes(` ${word} `);
  for (const lm of all) {
    const words = [norm(lm.id.replace(/_/g, ' ')), norm(lm.name), ...lm.aliases.map(norm)];
    if (words.some((w) => padded.includes(` ${w} `) || containsWord(w, q))) return lm;
  }
  return null;
}

/** First landmark mentioned anywhere in a free-text sentence. */
export function findLandmarkInText(text: string): CampusLandmark | null {
  const t = ` ${norm(text)} `;
  for (const lm of CAMPUS_LANDMARKS) {
    const words = [lm.id.replace(/_/g, ' '), norm(lm.name), ...lm.aliases.map(norm)];
    if (words.some((w) => w.length >= 3 && t.includes(` ${w} `))) return lm;
  }
  return null;
}

export function distanceXZ(a: [number, number], b: [number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/** Compass direction from `from` to `to` in game axes (-Z is north). */
export function compassDirection(from: [number, number], to: [number, number]): string {
  const dx = to[0] - from[0];
  const dz = to[1] - from[1];
  const bearing = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  const names = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  return names[Math.round(bearing / 45) % 8] ?? 'north';
}
