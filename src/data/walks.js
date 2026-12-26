// Personal fork: the Walking Tours layer's shared data (docs/WALKING-
// TOURS-PLAN.md): its classes, evidence kinds, zoom bands and route, for
// the build (scripts/walks), the service (/api/walks) and the layer. Not
// part of upstream God's Eye View.
import { msg } from '../i18n/index.js';

export const WALKS_ENDPOINT = '/api/walks';
export const WALKS_ATTRIBUTION = '© OpenStreetMap contributors';
export const WALKS_LICENSE = 'ODbL 1.0';

/**
 * The classes, highest first: a route takes the first that fits it (the
 * build's rule, src/data/walkClass.js), and a route inside another takes
 * the higher of its own and its parent's. Which bands hold a class decides
 * how far out it shows (WALK_BANDS).
 */
export const WALK_CLASSES = Object.freeze(
  [
    { id: 'heritage', code: 1, label: msg('Heritage and city walks') },
    { id: 'long', code: 2, label: msg('Long-distance trails') },
    { id: 'regional', code: 3, label: msg('Regional trails') },
    { id: 'local', code: 4, label: msg('Local walks') },
  ].map((entry) => Object.freeze(entry)),
);
const CLASS_BY_ID = new Map(WALK_CLASSES.map((entry) => [entry.id, entry]));
const CLASS_BY_CODE = new Map(WALK_CLASSES.map((entry) => [entry.code, entry]));
export const walkClass = (id) => CLASS_BY_ID.get(id) || null;
export const walkClassOfCode = (code) => CLASS_BY_CODE.get(code) || null;
/** The higher of two classes (heritage, then long, regional, local). */
export const higherWalkClass = (a, b) =>
  (walkClass(a)?.code ?? 99) <= (walkClass(b)?.code ?? 99) ? a : b;

/** How a drawn route is known (phase 1 holds `line` only). */
export const WALK_EVIDENCE = Object.freeze({
  line: 'line',
  stops: 'stops',
  start: 'start',
});
/** A build's evidence code a route (evidence.u8). */
export const WALK_EVIDENCE_CODES = Object.freeze({
  line: 1,
  stops: 2,
  start: 3,
});
export const walkEvidenceOfCode = (code) =>
  Object.keys(WALK_EVIDENCE_CODES).find(
    (key) => WALK_EVIDENCE_CODES[key] === code,
  ) || WALK_EVIDENCE.line;

/**
 * The format of a build (its manifest's `format`): 2 since the lon/lat
 * grid. A service meeting another one says it is not configured.
 */
export const WALKS_FORMAT = 2;

/**
 * Bands (docs/WALKING-TOURS-PLAN.md, "Shapes"): a plain lon/lat grid each,
 * tile (x, y) = (floor((lon + 180) / tileDeg), floor((lat + 90) / tileDeg)).
 * The layer asks the deepest band whose `maxHeightM` is above the camera;
 * a band holds its `classes`, its lines simplified to `toleranceM`. The
 * catalogue lists them, so they may change between builds.
 */
export const WALK_BANDS = Object.freeze(
  [
    {
      band: 0,
      tileDeg: 10,
      maxHeightM: 4_000_000,
      toleranceM: 1500,
      classes: ['long'],
    },
    {
      band: 1,
      tileDeg: 2,
      maxHeightM: 600_000,
      toleranceM: 150,
      classes: ['long', 'regional', 'heritage'],
    },
    {
      band: 2,
      tileDeg: 0.25,
      maxHeightM: 60_000,
      toleranceM: 4,
      classes: ['long', 'regional', 'local', 'heritage'],
    },
  ].map((band) =>
    Object.freeze({ ...band, classes: Object.freeze(band.classes) }),
  ),
);
export const walkBand = (band) =>
  WALK_BANDS.find((entry) => entry.band === band) || null;
/** A band's tile holding a point. */
export const walkTileOf = (band, lon, lat) => [
  Math.floor((lon + 180) / band.tileDeg),
  Math.floor((lat + 90) / band.tileDeg),
];
/** A band's tiles across and down. */
export const walkTileCounts = (band) => [
  Math.ceil(360 / band.tileDeg),
  Math.ceil(180 / band.tileDeg),
];
/** Stored coordinates: whole units of 1e-5° from (−180°, −90°). */
export const WALK_UNITS_PER_DEGREE = 1e5;
/** A route's id in the answers: 'r' and its relation id. */
export const walkRouteId = (relationId) => `r${relationId}`;
/** A relation id from 'r123' (or 123), or null. */
export function walkRelationId(id) {
  const match = /^r?(\d{1,15})$/.exec(String(id ?? '').trim());
  const n = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
