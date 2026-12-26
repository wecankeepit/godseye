/**
 * Personal fork: a Walking Tours fixture in the service's shapes (catalog,
 * tiles, routes), for the tests and for looking at the layer before
 * /api/walks has data. Made-up routes around Baltimore's Inner Harbor, one
 * or more per class, with one `stops` route (dashed, with its stops) and one
 * `start` pin, which phase 1's real data does not have. Every name says
 * FIXTURE, so it is never taken for a real route. Shown on the globe only
 * when `gev.walks.fixture` is `1` in localStorage.
 */
import { WALK_CLASSES } from './classes.js';
import { boundsOf, toCatalog, toRoute, toTileRoute } from './source.js';

export const FIXTURE_STORAGE_KEY = 'gev.walks.fixture';

const OSM = '© OpenStreetMap contributors';

export const FIXTURE_CATALOG = Object.freeze({
  schema: 'walks/1',
  configured: true,
  builtAt: '2026-11-23',
  attribution: OSM,
  version: 'fixture-1',
  classes: [
    { id: 'heritage', count: 3 },
    { id: 'long', count: 1 },
    { id: 'regional', count: 1 },
    { id: 'local', count: 2 },
  ],
  bands: [
    { band: 0, tileDeg: 10, maxHeightM: 4_000_000, classes: ['long'] },
    {
      band: 1,
      tileDeg: 2,
      maxHeightM: 600_000,
      classes: ['long', 'regional', 'heritage'],
    },
    {
      band: 2,
      tileDeg: 0.25,
      maxHeightM: 60_000,
      classes: ['long', 'regional', 'local', 'heritage'],
    },
  ],
});

/** The routes, each as its card says it (lines at full resolution). */
export const FIXTURE_ROUTES = Object.freeze(
  [
    {
      id: 'r9000001',
      class: 'heritage',
      evidence: 'line',
      name: 'FIXTURE Inner Harbor Heritage Walk',
      // A stage of the waterfront trail (a super-route, in no tile).
      parent: {
        id: 'r9000010',
        name: 'FIXTURE Baltimore Waterfront Trail',
        side: false,
      },
      network: 'lwn',
      operator: 'FIXTURE Baltimore Heritage',
      website: 'https://example.org/inner-harbor-walk',
      wikipedia: 'en:Inner Harbor',
      wikidata: 'Q1000001',
      lengthM: 3150,
      roundtrip: true,
      parts: 1,
      lines: [
        [
          [-76.6122, 39.2858],
          [-76.6085, 39.2861],
          [-76.6052, 39.2852],
          [-76.6041, 39.2829],
          [-76.6078, 39.2818],
          [-76.6121, 39.2826],
          [-76.6122, 39.2858],
        ],
      ],
      stops: [],
    },
    {
      id: 'r9000002',
      class: 'heritage',
      evidence: 'stops',
      name: 'FIXTURE Mount Vernon Monuments Tour',
      network: 'lwn',
      operator: 'FIXTURE Walking Tours Co.',
      website: 'example.org/mount-vernon',
      wikipedia: 'en:Mount Vernon, Baltimore',
      lengthM: 1900,
      roundtrip: false,
      parts: 1,
      lines: [
        [
          [-76.6155, 39.2975],
          [-76.6156, 39.2992],
          [-76.6157, 39.3012],
          [-76.6142, 39.3021],
        ],
      ],
      stops: [
        {
          lon: -76.6155,
          lat: 39.2975,
          name: 'Washington Monument',
          role: 'stop',
        },
        {
          lon: -76.6156,
          lat: 39.2992,
          name: 'Peabody Institute',
          role: 'stop',
        },
        {
          lon: -76.6157,
          lat: 39.3012,
          name: 'Walters Art Museum',
          role: 'stop',
        },
        { lon: -76.6142, lat: 39.3021, name: 'Basilica', role: 'stop' },
      ],
    },
    {
      id: 'r9000003',
      class: 'heritage',
      evidence: 'start',
      name: 'FIXTURE Volunteer Guides Meeting Point',
      operator: 'FIXTURE City Guides',
      lines: [],
      stops: [
        { lon: -76.6103, lat: 39.2866, name: 'Meeting point', role: 'start' },
      ],
    },
    {
      id: 'r9000004',
      class: 'long',
      evidence: 'line',
      name: 'FIXTURE Chesapeake Long Trail',
      network: 'nwn',
      operator: 'FIXTURE Trail Conference',
      lengthM: 182000,
      // Its approach trails, not in lengthM.
      sideLengthM: 24000,
      distanceKm: 180,
      parts: 2,
      lines: [
        [
          [-77.02, 39.6],
          [-76.8, 39.45],
          [-76.62, 39.3],
          [-76.5, 39.1],
        ],
        [
          [-76.5, 39.1],
          [-76.3, 38.8],
          [-76.1, 38.5],
        ],
      ],
      stops: [],
    },
    {
      id: 'r9000005',
      class: 'regional',
      evidence: 'line',
      name: 'FIXTURE Gwynns Falls Greenway',
      network: 'rwn',
      lengthM: 24000,
      parts: 1,
      lines: [
        [
          [-76.73, 39.34],
          [-76.69, 39.32],
          [-76.66, 39.3],
          [-76.63, 39.28],
        ],
      ],
      stops: [],
    },
    {
      id: 'r9000006',
      class: 'local',
      evidence: 'line',
      name: 'FIXTURE Federal Hill Loop',
      // A side path (an excursion) of the waterfront trail.
      parent: {
        id: 'r9000010',
        name: 'FIXTURE Baltimore Waterfront Trail',
        side: true,
      },
      lengthM: 1400,
      roundtrip: true,
      parts: 1,
      lines: [
        [
          [-76.6113, 39.2797],
          [-76.6085, 39.2798],
          [-76.6084, 39.2779],
          [-76.6112, 39.2778],
          [-76.6113, 39.2797],
        ],
      ],
      stops: [],
    },
    {
      id: 'r9000007',
      class: 'local',
      evidence: 'line',
      name: 'FIXTURE Fells Point junction 21 to 34',
      // A node network's junction-to-junction segment.
      network: 'rwn',
      nodeNetwork: true,
      lengthM: 1200,
      parts: 1,
      lines: [
        [
          [-76.5965, 39.2829],
          [-76.5932, 39.2817],
          [-76.5898, 39.2812],
        ],
      ],
      stops: [],
    },
  ].map((route) => Object.freeze({ attribution: OSM, ...route })),
);

/**
 * Longer trails the routes above are parts of: super-routes, which the
 * service answers by id but no tile carries. The waterfront trail is itself
 * a part of the heritage network, so a card can go up twice.
 */
export const FIXTURE_PARENTS = Object.freeze(
  [
    {
      id: 'r9000010',
      class: 'heritage',
      evidence: 'line',
      name: 'FIXTURE Baltimore Waterfront Trail',
      parent: { id: 'r9000011', name: null, side: false },
      network: 'rwn',
      lengthM: 4550,
      sideLengthM: 1400,
      parts: 2,
      lines: [
        ...FIXTURE_ROUTES[0].lines,
        ...FIXTURE_ROUTES.find((r) => r.id === 'r9000006').lines,
      ],
      stops: [],
    },
    {
      id: 'r9000011',
      class: 'long',
      evidence: 'line',
      name: 'FIXTURE Chesapeake Heritage Network',
      network: 'nwn',
      lengthM: 186550,
      parts: 2,
      lines: [
        ...FIXTURE_ROUTES[0].lines,
        ...FIXTURE_ROUTES.find((r) => r.id === 'r9000004').lines,
      ],
      stops: [],
    },
  ].map((route) => Object.freeze({ attribution: OSM, ...route })),
);

/** A route as a tile holds it: lines, or its stops, or its pin. */
function tileRow(route) {
  return {
    id: route.id,
    class: route.class,
    name: route.name,
    evidence: route.evidence,
    lines: route.lines,
    ...(route.evidence === 'stops'
      ? { stops: route.stops.map((s) => [s.lon, s.lat]) }
      : {}),
    ...(route.evidence === 'start'
      ? { start: [route.stops[0].lon, route.stops[0].lat] }
      : {}),
  };
}

/** A source with the service's methods, answering from the fixture. */
export function createFixtureSource({
  routes = FIXTURE_ROUTES,
  parents = FIXTURE_PARENTS,
} = {}) {
  const catalog = toCatalog(FIXTURE_CATALOG);
  const bandOf = (n) => catalog.bands.find((band) => band.band === n);
  return {
    id: 'fixture',
    async catalog() {
      return catalog;
    },
    async tile({ band, x, y }) {
      const b = bandOf(band);
      if (!b) return { routes: [], truncated: false };
      const w = x * b.tileDeg - 180;
      const s = y * b.tileDeg - 90;
      const e = w + b.tileDeg;
      const n = s + b.tileDeg;
      return {
        routes: routes
          .filter((route) => b.classes.includes(route.class))
          .map((route) => toTileRoute(tileRow(route)))
          .filter(Boolean)
          .filter(({ bbox }) => {
            const [bw, bs, be, bn] = bbox;
            return bw <= e && be >= w && bs <= n && bn >= s;
          }),
        truncated: false,
      };
    },
    async route(id) {
      // A longer trail is answered by id, never carried in a tile.
      const route = [...routes, ...parents].find((r) => r.id === id);
      return route
        ? toRoute({
            ...route,
            bbox: boundsOf(
              route.lines,
              route.stops.map((s) => [s.lon, s.lat]),
            ),
          })
        : null;
    },
    abort() {},
  };
}

/** Every class appears in the fixture (the tests rely on it). */
export const FIXTURE_CLASSES = WALK_CLASSES.filter((id) =>
  FIXTURE_ROUTES.some((route) => route.class === id),
);
