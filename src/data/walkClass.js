// Personal fork: the Walking Tours layer's class rule (docs/WALKING-TOURS-
// PLAN.md, "Classes"), decided per route at build time. Not part of
// upstream God's Eye View.
import words from './walkWords.json' with { type: 'json' };

/** Tags whose presence makes a route a heritage or city walk. */
export const HERITAGE_TAGS = Object.freeze([
  'heritage',
  'historic',
  'tourism',
  'educational',
  'pilgrimage',
  'theme',
]);

/** A name as the word list reads it: lower case, Latin accents removed. */
export const foldWalkName = (text) =>
  Array.from(String(text || '').normalize('NFC'), (char) => {
    // Accents come off Latin letters only: й stays й, が stays が.
    const parts = char.normalize('NFD');
    return /^[A-Za-z]/.test(parts) ? parts.replace(/\p{M}/gu, '') : char;
  })
    .join('')
    .toLowerCase()
    .replace(/[\p{Pi}\p{Pf}`]/gu, "'")
    .replace(/\s+/g, ' ')
    .trim();

/** Every language's words, folded: [language, word][]. */
export const WALK_WORDS = Object.freeze(
  Object.entries(words.languages).flatMap(([language, list]) =>
    list.map((word) => Object.freeze([language, foldWalkName(word)])),
  ),
);

/**
 * The language whose word a name holds, or null. Words are parts of a
 * word: a stem matches its endings ("historic" in "Historical Trail").
 */
export function heritageWordIn(name) {
  const folded = foldWalkName(name);
  if (!folded) return null;
  for (const [language, word] of WALK_WORDS)
    if (folded.includes(word)) return { language, word };
  return null;
}

/** Words of letters and spaces (the data file's), each matched whole. */
const wholeWords = (list) =>
  new RegExp(`\\b(${list.map(foldWalkName).join('|')})\\b`);
const TRANSIT = wholeWords(words.transit.transitWords);
const STATION_WORDS = wholeWords(words.transit.stationWords);
const STATION_PARTS = words.transit.stationParts.map(foldWalkName);

/**
 * Whether a relation is a transit connection rather than a walk: its
 * operator or network names a transit system as a whole word (transit,
 * light rail, bus, tram, metro, ferry…), and its from or to names a
 * station or stop. Such a relation is left out of the layer.
 * @param {Record<string, string>} tags
 */
export function isTransitConnection(tags = {}) {
  const transit = [tags.operator, tags.network].some((value) =>
    TRANSIT.test(foldWalkName(value)),
  );
  if (!transit) return false;
  return [tags.from, tags.to].some((value) => {
    const folded = foldWalkName(value);
    return (
      STATION_WORDS.test(folded) ||
      STATION_PARTS.some((part) => folded.includes(part))
    );
  });
}

/**
 * A route's class from its OpenStreetMap tags: `heritage` (a heritage,
 * historic, tourism, educational, pilgrimage or theme tag, or a heritage
 * word in any of its names), else `long` (network iwn or nwn), `regional`
 * (rwn), `local`.
 * @param {Record<string, string>} tags
 * @returns {'heritage'|'long'|'regional'|'local'}
 */
export function classifyWalk(tags = {}) {
  for (const key of HERITAGE_TAGS)
    if (tags[key] !== undefined && tags[key] !== 'no') return 'heritage';
  for (const [key, value] of Object.entries(tags))
    if ((key === 'name' || key.startsWith('name:')) && heritageWordIn(value))
      return 'heritage';
  const network = String(tags.network || '');
  if (network === 'iwn' || network === 'nwn') return 'long';
  if (network === 'rwn') return 'regional';
  return 'local';
}
