/**
 * Google indoor views' local routes (/api/streetview/indoor) answered from
 * fixtures, so the gate's indoor steps need neither the server's database nor
 * Google. One building (the George Peabody Library, Baltimore) holds a
 * walk-through of three linked panoramas (two edges: a path A–B–C), a single
 * 360° photo (links 0) and one panorama whose links are not known yet. The
 * tour also names a fourth panorama outside the answered area, with an edge
 * to it, which the layer must not draw (it has no position for it). The
 * status reports the link walk ready, so the layer does not keep asking.
 */

/** Where the camera looks: straight down over the library. */
export const INDOOR_PARK = Object.freeze({
  lon: -76.6156,
  lat: 39.2973,
  height: 350,
});

export const INDOOR_TOUR_ID = 'qa-tour-peabody';
export const INDOOR_PANOS = Object.freeze({
  a: 'qaIndoorTourA_000001',
  b: 'qaIndoorTourB_000002',
  c: 'qaIndoorTourC_000003',
  outside: 'qaIndoorTourD_000004',
  single: 'qaIndoorSingle_00005',
  unknown: 'qaIndoorUnknown_0006',
});

/** Metres north and east of the park, as degrees there. */
function at(north, east) {
  return {
    lat: INDOOR_PARK.lat + north / 110_540,
    lon:
      INDOOR_PARK.lon +
      east / (111_320 * Math.cos((INDOOR_PARK.lat * Math.PI) / 180)),
  };
}

function hit(panoId, where, links, tour, extra = {}) {
  return {
    panoId,
    placeId: 'qa-place-peabody',
    name: 'FIXTURE George Peabody Library',
    ...where,
    panoDate: '2021-06',
    copyright: '© FIXTURE Photographer',
    checkedAt: 1,
    links,
    tour,
    method: 'probe',
    ...extra,
  };
}

/** The panoramas the view answers with (the outside one is not among them). */
export function indoorHits() {
  return [
    hit(INDOOR_PANOS.a, at(0, -30), 1, INDOOR_TOUR_ID),
    hit(INDOOR_PANOS.b, at(0, 0), 2, INDOOR_TOUR_ID),
    // Found by the link walk: no date, method 'link'.
    hit(INDOOR_PANOS.c, at(0, 30), 2, INDOOR_TOUR_ID, {
      panoDate: null,
      method: 'link',
    }),
    hit(INDOOR_PANOS.single, at(60, 0), 0, null),
    hit(INDOOR_PANOS.unknown, at(-60, 0), null, null),
  ];
}

/** The tour, whole: four panoramas, three edges (C–D leaves the area). */
export function indoorTours() {
  const { a, b, c, outside } = INDOOR_PANOS;
  return [
    {
      id: INDOOR_TOUR_ID,
      count: 4,
      panos: [a, b, c, outside],
      edges: [
        [a, b],
        [b, c],
        [c, outside],
      ],
    },
  ];
}

/** Edges the layer can draw: both ends among the hits. */
export const INDOOR_DRAWN_EDGES = 2;

const json = (status, payload) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(payload),
  known: true,
});

/**
 * Answer one request to /api/streetview/indoor*; `known` false for a route
 * this fixture does not cover (still answered, so nothing reaches the server).
 */
export function answerIndoorRequest({ method, url }) {
  const address = new URL(url);
  const path = address.pathname;
  if (path === '/api/streetview/indoor/status' && method === 'GET')
    return json(200, {
      configured: true,
      remainingToday: 100,
      links: { state: 'ready' },
    });
  if (path === '/api/streetview/indoor' && method === 'GET')
    return json(200, {
      hits: indoorHits(),
      unprobedCells: 0,
      tours: indoorTours(),
    });
  if (path === '/api/streetview/indoor/probe' && method === 'POST')
    return json(200, {
      ok: true,
      hits: indoorHits(),
      newHits: [],
      tours: indoorTours(),
      usage: { remainingToday: 100 },
    });
  return { ...json(404, { error: 'not in the fixture' }), known: false };
}

/** A call as the gate lists it. */
export function describeIndoorCall(method, address) {
  return `${method} ${address.pathname}`;
}
