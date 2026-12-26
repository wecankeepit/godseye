/**
 * Personal fork: the Walking Tours layer's data, from the local server's
 * /api/walks (docs/WALKING-TOURS-PLAN.md, "Service (phase 1)"): the catalog
 * (classes, counts, bands, build), tiles of lines per band on a lon/lat
 * grid, and one route's card. Every shape is checked here on the way in, so
 * the rest of the layer reads only clean values. Nothing here imports
 * Cesium.
 */
import { walkClassOf, walkEvidenceOf } from './classes.js';

export const WALKS_ENDPOINT = '/api/walks';
/**
 * Statuses that mean "no data yet", not a failure: nothing built (404) or
 * a build the service cannot serve (503, e.g. another format).
 */
export const NO_DATA_STATUSES = Object.freeze([404, 503]);
export const isNoData = (error) => NO_DATA_STATUSES.includes(error?.status);
/** At most this many tiles are asked for a view; more is too far out. */
export const MAX_VIEW_TILES = 24;
/** Tiles kept in memory, across views. */
export const TILE_CACHE_MAX = 256;
/** Route cards kept in memory. */
export const ROUTE_CACHE_MAX = 64;

const text = (value, max = 200) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

const ROUTE_ID = /^[A-Za-z0-9:_-]{1,40}$/;

/** A [lon, lat] that can be drawn, rounded to 5 decimals; else null. */
export function toPoint(value) {
  if (!Array.isArray(value)) return null;
  const lon = Number(value[0]);
  const lat = Number(value[1]);
  if (
    !Number.isFinite(lon) ||
    !Number.isFinite(lat) ||
    Math.abs(lon) > 180 ||
    Math.abs(lat) > 90
  )
    return null;
  return [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5];
}

/** Lines of two points or more, each point drawable. */
export function toLines(value) {
  return (Array.isArray(value) ? value : [])
    .map((line) =>
      (Array.isArray(line) ? line : []).map(toPoint).filter(Boolean),
    )
    .filter((line) => line.length >= 2);
}

/** [w, s, e, n] around some lines and points; null when there are none. */
export function boundsOf(lines, points = []) {
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  for (const [lon, lat] of [...lines.flat(), ...points]) {
    w = Math.min(w, lon);
    e = Math.max(e, lon);
    s = Math.min(s, lat);
    n = Math.max(n, lat);
  }
  return Number.isFinite(w) ? [w, s, e, n] : null;
}

/** The catalog, checked; `configured` false when nothing is built yet. */
export function toCatalog(body) {
  const bands = (Array.isArray(body?.bands) ? body.bands : [])
    .filter(
      (band) =>
        Number.isInteger(band?.band) &&
        Number(band.tileDeg) > 0 &&
        Number(band.tileDeg) <= 90 &&
        Number(band.maxHeightM) > 0,
    )
    .map((band) => ({
      band: band.band,
      tileDeg: Number(band.tileDeg),
      maxHeightM: Number(band.maxHeightM),
      classes: (Array.isArray(band.classes) ? band.classes : [])
        .map(walkClassOf)
        .filter((id, i, all) => all.indexOf(id) === i),
    }))
    // The closest band first: the one asked is the first whose reach
    // covers the camera.
    .sort((a, b) => a.maxHeightM - b.maxHeightM);
  const counts = {};
  for (const row of Array.isArray(body?.classes) ? body.classes : []) {
    const count = Number(row?.count);
    if (Number.isFinite(count) && count >= 0)
      counts[walkClassOf(row?.id)] = count;
  }
  return {
    configured: body?.configured === true && bands.length > 0,
    message: text(body?.message, 300),
    // The build's day (the service sends the full time).
    builtAt: body?.builtAt ? text(body.builtAt, 40).slice(0, 10) : null,
    attribution: text(body?.attribution, 300),
    version: /^[A-Za-z0-9._-]{1,40}$/.test(String(body?.version ?? ''))
      ? String(body.version)
      : '',
    counts,
    bands,
  };
}

/** One route as a tile draws it: id, class, name, evidence, lines, stops, pin. */
export function toTileRoute(row) {
  const id = String(row?.id ?? '');
  if (!ROUTE_ID.test(id)) return null;
  const evidence = walkEvidenceOf(row?.evidence);
  const lines = evidence === 'start' ? [] : toLines(row?.lines);
  const stops = (Array.isArray(row?.stops) ? row.stops : [])
    .map(toPoint)
    .filter(Boolean);
  const start = toPoint(row?.start);
  if (!lines.length && !start) return null;
  return {
    id,
    class: walkClassOf(row?.class),
    name: text(row?.name),
    evidence,
    lines,
    ...(evidence === 'stops' ? { stops } : {}),
    ...(start ? { start } : {}),
    bbox: boundsOf(lines, start ? [start] : stops),
  };
}

/** A tile's answer, checked. */
export function toTile(body) {
  return {
    routes: (Array.isArray(body?.routes) ? body.routes : [])
      .map(toTileRoute)
      .filter(Boolean),
    truncated: body?.truncated === true,
  };
}

/** OpenStreetMap's `lang:Title` as a Wikipedia link, or null. */
export function wikipediaUrl(value) {
  const match = /^([a-z]{2,3}(?:-[a-z]+)?):(.+)$/i.exec(text(value, 300));
  if (!match) return null;
  const title = match[2].trim().replace(/ /g, '_');
  return `https://${match[1].toLowerCase()}.wikipedia.org/wiki/${encodeURIComponent(title)}`;
}

/** A website as a link only when it is http(s). */
export function websiteUrl(value) {
  const raw = text(value, 500);
  if (!raw) return null;
  // Another scheme (ftp:, javascript:, mailto:) is not a website link.
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw))
    return null;
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/** One route's card, checked. */
export function toRoute(body) {
  const id = String(body?.id ?? '');
  if (!ROUTE_ID.test(id)) return null;
  const lines = toLines(body?.lines);
  const stops = (Array.isArray(body?.stops) ? body.stops : [])
    .map((stop) => {
      const at = toPoint([stop?.lon, stop?.lat]);
      return at
        ? {
            lon: at[0],
            lat: at[1],
            name: text(stop?.name, 120),
            role: text(stop?.role, 30),
          }
        : null;
    })
    .filter(Boolean);
  const box = Array.isArray(body?.bbox) ? body.bbox.map(Number) : [];
  const bbox =
    box.length === 4 && box.every(Number.isFinite)
      ? box
      : boundsOf(
          lines,
          stops.map((s) => [s.lon, s.lat]),
        );
  const lengthM = Number(body?.lengthM);
  // Side paths (approaches, alternatives, excursions), not in lengthM; an
  // older build sends none.
  const sideLengthM = Number(body?.sideLengthM);
  const distanceKm = Number(body?.distanceKm);
  // The route it is a part (or a side path) of; null when none, or from an
  // older service that does not say.
  const parentId = String(body?.parent?.id ?? '');
  const parent = ROUTE_ID.test(parentId)
    ? {
        id: parentId,
        name: text(body.parent.name) || null,
        side: body.parent.side === true,
      }
    : null;
  const wikidata = /^Q\d{1,12}$/.test(String(body?.wikidata ?? ''))
    ? String(body.wikidata)
    : null;
  return {
    id,
    class: walkClassOf(body?.class),
    evidence: walkEvidenceOf(body?.evidence),
    name: text(body?.name),
    nameLocal: text(body?.nameLocal),
    network: text(body?.network, 20),
    operator: text(body?.operator, 160),
    website: websiteUrl(body?.website),
    wikidata,
    wikipedia: wikipediaUrl(body?.wikipedia),
    lengthM: Number.isFinite(lengthM) && lengthM > 0 ? lengthM : null,
    sideLengthM:
      Number.isFinite(sideLengthM) && sideLengthM > 0 ? sideLengthM : 0,
    // A node network's junction-to-junction segment.
    nodeNetwork: body?.nodeNetwork === true,
    parent,
    distanceKm:
      Number.isFinite(distanceKm) && distanceKm > 0 ? distanceKm : null,
    roundtrip: body?.roundtrip === true,
    parts: Number.isInteger(body?.parts) ? body.parts : null,
    bbox,
    lines,
    stops,
    attribution: text(body?.attribution, 200),
  };
}

/** Metres between two [lon, lat] points, equirectangular (short distances). */
export function metresApart([lon0, lat0], [lon, lat]) {
  const dx = (lon - lon0) * 111_320 * Math.cos((lat * Math.PI) / 180);
  const dy = (lat - lat0) * 110_540;
  return Math.hypot(dx, dy);
}

/** Whether a point is in a [w, s, e, n] box (west > east across 180°). */
export function inBox([lon, lat], [w, s, e, n]) {
  if (lat < s || lat > n) return false;
  return w <= e ? lon >= w && lon <= e : lon >= w || lon <= e;
}

/**
 * A view box grown by `screens` of its own size on each side, for "near the
 * view" (clamped to the globe; across 180° it keeps its wrap).
 */
export function aroundView([w, s, e, n], screens = 1) {
  const width = w <= e ? e - w : e + 360 - w;
  const height = n - s;
  if (width * (1 + 2 * screens) >= 360)
    return [
      -180,
      Math.max(-90, s - height * screens),
      180,
      Math.min(90, n + height * screens),
    ];
  const wrap = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;
  return [
    wrap(w - width * screens),
    Math.max(-90, s - height * screens),
    wrap(e + width * screens),
    Math.min(90, n + height * screens),
  ];
}

/** One line thinned: near points at `fine`, others at `coarse`, ends kept. */
function thinLine(line, fine, coarse, isNear) {
  const near = line.map(isNear);
  const kept = [line[0]];
  for (let i = 1; i < line.length - 1; i++) {
    if (near[i] !== near[i - 1]) {
      // Where the line enters or leaves the view's surroundings, both
      // points stay, so no chord runs from a far point into the view.
      if (kept[kept.length - 1] !== line[i - 1]) kept.push(line[i - 1]);
      kept.push(line[i]);
    } else if (
      metresApart(kept[kept.length - 1], line[i]) >= (near[i] ? fine : coarse)
    )
      kept.push(line[i]);
  }
  kept.push(line[line.length - 1]);
  return kept;
}

/**
 * Lines thinned for drawing at a scale: a point is kept when it is at least
 * the tolerance from the last kept one (each line's ends always kept), at
 * most `maxPoints` in all. For lighting a whole trail from its route answer
 * (hundreds of km at full resolution) at a bounded cost.
 *
 * With `near` (a [w, s, e, n] box: the view and about a screen round it),
 * points inside it keep `toleranceM` and the budget goes to them first;
 * points outside get a coarser tolerance, doubling until the whole fits.
 * Only when the near points alone do not fit does their tolerance grow
 * too. Without `near` (or with everything near, from far away) every point
 * is thinned alike, the tolerance doubling until the whole fits.
 */
export function thinLines(
  lines,
  toleranceM,
  maxPoints = THIN_MAX_POINTS,
  { near = null } = {},
) {
  const list = (Array.isArray(lines) ? lines : []).filter(
    (line) => Array.isArray(line) && line.length >= 2,
  );
  const isNear = near ? (point) => inBox(point, near) : () => true;
  let fine = Math.max(0, Number(toleranceM) || 0);
  let coarse = fine;
  for (;;) {
    const out = list.map((line) => thinLine(line, fine, coarse, isNear));
    const total = out.reduce((sum, line) => sum + line.length, 0);
    if (total <= maxPoints || fine > 1e7) return out;
    // Off the view first; then, if that is not enough, near it too.
    if (near && coarse <= 1e7) coarse = Math.max(coarse * 2, 1);
    else {
      fine = Math.max(fine * 2, 1);
      coarse = Math.max(coarse, fine);
    }
  }
}

/** The most points a thinned trail is drawn with. */
export const THIN_MAX_POINTS = 5000;

/** The band to ask at a camera height: the closest whose reach covers it. */
export function bandFor(heightM, bands) {
  if (!Number.isFinite(heightM)) return null;
  return (bands || []).find((band) => heightM <= band.maxHeightM) || null;
}

/**
 * The tiles of `band` over a view [w, s, e, n] in degrees (west > east
 * across the antimeridian), at most `max`; null when there would be more.
 */
export function tilesFor(view, band, max = MAX_VIEW_TILES) {
  if (!view || !band) return [];
  const [w, s, e, n] = view;
  const size = band.tileDeg;
  const columns = Math.ceil(360 / size);
  const rows = Math.ceil(180 / size);
  const column = (lon) =>
    Math.min(columns - 1, Math.max(0, Math.floor((lon + 180) / size)));
  const row = (lat) =>
    Math.min(rows - 1, Math.max(0, Math.floor((lat + 90) / size)));
  const xs = [];
  const across = w > e;
  const spans = across
    ? [
        [w, 180],
        [-180, e],
      ]
    : [[w, e]];
  for (const [from, to] of spans)
    for (let x = column(from); x <= column(to); x++)
      if (!xs.includes(x)) xs.push(x);
  const tiles = [];
  for (let y = row(s); y <= row(n); y++)
    for (const x of xs) {
      tiles.push({ band: band.band, x, y });
      if (tiles.length > max) return null;
    }
  return tiles;
}

export const tileKey = ({ band, x, y }) => `${band}/${x}/${y}`;

/** A tile's [w, s, e, n] in degrees on its band's lon/lat grid. */
export const tileBox = ({ x, y }, band) => [
  x * band.tileDeg - 180,
  y * band.tileDeg - 90,
  (x + 1) * band.tileDeg - 180,
  (y + 1) * band.tileDeg - 90,
];

/** Whether a point is in a tile's box (its west and south edges included). */
export const inTile = ([lon, lat], [w, s, e, n]) =>
  lon >= w && lon < e && lat >= s && lat < n;

/** A Map that forgets its oldest entries past `max`. */
function boundedSet(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

/**
 * @param {{fetchImpl?: typeof fetch, endpoint?: string}} [options]
 */
export function createWalksSource({
  fetchImpl = (...args) => globalThis.fetch(...args),
  endpoint = WALKS_ENDPOINT,
} = {}) {
  let catalog = null;
  const tiles = new Map();
  const routes = new Map();
  let controller = null;
  const signal = () => (controller ||= new AbortController()).signal;

  async function getJson(path) {
    const response = await fetchImpl(`${endpoint}${path}`, {
      signal: signal(),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(
        text(body?.error, 200) || `walks ${response.status}`,
      );
      error.status = response.status;
      throw error;
    }
    return body;
  }

  return {
    id: 'service',
    /** The catalog (asked once; again with refresh). A 404 or 503: no data yet. */
    async catalog({ refresh = false } = {}) {
      if (catalog && !refresh) return catalog;
      try {
        catalog = toCatalog(await getJson('/catalog'));
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        catalog = {
          ...toCatalog(null),
          message:
            error?.status === 404
              ? 'not-built'
              : text(error?.message, 200) || 'failed',
          failed: !isNoData(error),
        };
      }
      return catalog;
    },
    /** One tile (kept across views). */
    async tile(at) {
      const key = `${catalog?.version || ''}|${tileKey(at)}`;
      if (tiles.has(key)) return tiles.get(key);
      const answer = toTile(await getJson(`/tiles/${at.band}/${at.x}/${at.y}`));
      boundedSet(tiles, key, answer, TILE_CACHE_MAX);
      return answer;
    },
    /** One route's card and full line. */
    async route(id) {
      if (routes.has(id)) return routes.get(id);
      const answer = toRoute(
        await getJson(`/route?id=${encodeURIComponent(id)}`),
      );
      if (answer) boundedSet(routes, id, answer, ROUTE_CACHE_MAX);
      return answer;
    },
    /** Drop the requests in flight (the layer turned off). */
    abort() {
      controller?.abort();
      controller = null;
    },
  };
}
