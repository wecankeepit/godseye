// Personal fork: the Walking Tours layer's data (source.js), its fixture
// (fixture.js) and its share-link state (store.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bandFor,
  boundsOf,
  createWalksSource,
  tilesFor,
  toCatalog,
  toRoute,
  toTileRoute,
  websiteUrl,
  wikipediaUrl,
  MAX_VIEW_TILES,
  thinLines,
  THIN_MAX_POINTS,
  aroundView,
  inBox,
  metresApart,
} from './source.js';
import {
  FIXTURE_CATALOG,
  FIXTURE_CLASSES,
  FIXTURE_ROUTES,
  createFixtureSource,
} from './fixture.js';
import {
  createWalksStore,
  decodeWalksParam,
  encodeWalksParam,
  WALKS_PARAM,
} from './store.js';
import { WALK_CLASSES } from './classes.js';

test('the catalog is checked: bands closest first, unknown classes as local, unbuilt without bands', () => {
  const catalog = toCatalog(FIXTURE_CATALOG);
  assert.equal(catalog.configured, true);
  assert.deepEqual(
    catalog.bands.map((b) => b.band),
    [2, 1, 0],
    'the closest band first',
  );
  assert.deepEqual(catalog.counts, {
    heritage: 3,
    long: 1,
    regional: 1,
    local: 2,
  });
  assert.equal(catalog.version, 'fixture-1');
  // The service sends the build's full time: the row says its day.
  assert.equal(
    toCatalog({ ...FIXTURE_CATALOG, builtAt: '2026-11-23T21:05:40.894Z' })
      .builtAt,
    '2026-11-23',
  );
  const odd = toCatalog({
    configured: true,
    bands: [
      { band: 0, tileDeg: 0, maxHeightM: 10 },
      { band: 1, tileDeg: 5, maxHeightM: 100, classes: ['mystery', 'long'] },
    ],
    version: 'bad version!',
  });
  assert.deepEqual(odd.bands, [
    { band: 1, tileDeg: 5, maxHeightM: 100, classes: ['local', 'long'] },
  ]);
  assert.equal(odd.version, '');
  assert.equal(toCatalog({ configured: true, bands: [] }).configured, false);
  assert.equal(toCatalog(null).configured, false);
});

test('a tile’s route is checked: drawable points only, evidence decides lines, stops and pin', () => {
  const line = toTileRoute({
    id: 'r1',
    class: 'heritage',
    name: '  Old  Town   Walk ',
    evidence: 'line',
    lines: [
      [
        [-76.612345678, 39.2858],
        [-76.6085, 39.2861],
        [999, 1],
      ],
      [[1, 1]],
    ],
  });
  assert.deepEqual(line.lines, [
    [
      [-76.61235, 39.2858],
      [-76.6085, 39.2861],
    ],
  ]);
  assert.equal(line.name, 'Old Town Walk');
  assert.deepEqual(line.bbox, [-76.61235, 39.2858, -76.6085, 39.2861]);
  const dashed = toTileRoute({
    id: 'r2',
    evidence: 'stops',
    lines: [
      [
        [0, 0],
        [1, 1],
      ],
    ],
    stops: [[0, 0], [1, 1], 'x'],
  });
  assert.equal(dashed.class, 'local', 'no class: local');
  assert.deepEqual(dashed.stops, [
    [0, 0],
    [1, 1],
  ]);
  const pin = toTileRoute({
    id: 'r3',
    evidence: 'start',
    start: [2, 3],
    lines: [
      [
        [0, 0],
        [1, 1],
      ],
    ],
  });
  assert.deepEqual(pin.lines, [], 'a pin draws no line');
  assert.deepEqual(pin.start, [2, 3]);
  assert.equal(toTileRoute({ id: 'bad id!', lines: [] }), null);
  assert.equal(toTileRoute({ id: 'r4', lines: [] }), null, 'nothing to draw');
  assert.equal(
    toTileRoute({
      id: 'r5',
      evidence: 'odd',
      lines: [
        [
          [0, 0],
          [1, 1],
        ],
      ],
    }).evidence,
    'line',
  );
});

test('a route card is checked: links built, only http(s) websites, declared and measured lengths', () => {
  assert.equal(
    wikipediaUrl('en:Inner Harbor'),
    'https://en.wikipedia.org/wiki/Inner_Harbor',
  );
  assert.equal(
    wikipediaUrl('de:Weg über den Berg'),
    'https://de.wikipedia.org/wiki/Weg_%C3%BCber_den_Berg',
  );
  assert.equal(wikipediaUrl('Inner Harbor'), null);
  assert.equal(websiteUrl('example.org/walk'), 'https://example.org/walk');
  assert.equal(websiteUrl('http://example.org'), 'http://example.org/');
  assert.equal(websiteUrl('javascript:alert(1)'), null);
  assert.equal(websiteUrl('mailto:walks@example.org'), null);
  assert.equal(websiteUrl(''), null);
  const route = toRoute({
    id: 'r9',
    class: 'long',
    name: 'Trail',
    lengthM: 182000,
    distanceKm: 'x',
    wikidata: 'Q42',
    wikipedia: 'en:Trail',
    website: 'ftp://nope',
    lines: [
      [
        [0, 0],
        [1, 2],
      ],
    ],
    stops: [{ lon: 0.5, lat: 1, name: 'Hut', role: 'stop' }, { lon: 'x' }],
  });
  assert.equal(route.website, null);
  assert.equal(route.wikipedia, 'https://en.wikipedia.org/wiki/Trail');
  assert.equal(route.wikidata, 'Q42');
  assert.equal(route.lengthM, 182000);
  assert.equal(route.distanceKm, null);
  assert.deepEqual(route.stops, [
    { lon: 0.5, lat: 1, name: 'Hut', role: 'stop' },
  ]);
  assert.deepEqual(route.bbox, [0, 0, 1, 2], 'no bbox given: from its lines');
  assert.equal(toRoute({ id: '' }), null);
});

test('the band follows the camera; the tiles cover the view, across 180°, and not too many', () => {
  const { bands } = toCatalog(FIXTURE_CATALOG);
  assert.equal(bandFor(20_000, bands).band, 2);
  assert.equal(bandFor(300_000, bands).band, 1);
  assert.equal(bandFor(3_000_000, bands).band, 0);
  assert.equal(bandFor(9_000_000, bands), null, 'too high: nothing drawn');
  assert.equal(bandFor(Number.NaN, bands), null);
  const quarter = bands[0];
  assert.deepEqual(tilesFor([-76.7, 39.2, -76.5, 39.35], quarter), [
    { band: 2, x: 413, y: 516 },
    { band: 2, x: 414, y: 516 },
    { band: 2, x: 413, y: 517 },
    { band: 2, x: 414, y: 517 },
  ]);
  // Across the antimeridian: both sides, no column twice.
  const ten = bands[2];
  assert.deepEqual(
    tilesFor([175, -5, -175, 5], ten).map(({ x, y }) => `${x},${y}`),
    ['35,8', '0,8', '35,9', '0,9'],
  );
  assert.equal(tilesFor([-180, -90, 180, 90], quarter), null, 'too many');
  assert.ok(MAX_VIEW_TILES >= 12);
  assert.deepEqual(boundsOf([], []), null);
});

test('the service source asks the contract’s paths, keeps tiles and cards, and says when nothing is built', async () => {
  const asked = [];
  let answer = (path) => {
    if (path.endsWith('/catalog')) return [200, FIXTURE_CATALOG];
    if (path.includes('/tiles/'))
      return [
        200,
        {
          routes: [
            {
              id: 'r1',
              lines: [
                [
                  [0, 0],
                  [1, 1],
                ],
              ],
            },
          ],
          truncated: true,
        },
      ];
    if (path.includes('/route?')) return [200, { id: 'r1', name: 'One' }];
    return [404, { error: 'no' }];
  };
  const source = createWalksSource({
    fetchImpl: async (url) => {
      asked.push(url);
      const [status, body] = answer(url);
      return { ok: status < 400, status, json: async () => body };
    },
  });
  const catalog = await source.catalog();
  assert.equal(catalog.configured, true);
  const tile = await source.tile({ band: 2, x: 413, y: 516 });
  assert.equal(tile.truncated, true);
  await source.tile({ band: 2, x: 413, y: 516 });
  assert.equal((await source.route('r1')).name, 'One');
  await source.route('r1');
  assert.deepEqual(asked, [
    '/api/walks/catalog',
    '/api/walks/tiles/2/413/516',
    '/api/walks/route?id=r1',
  ]);
  // Not built: a 404 catalog says so; a failure says it failed.
  answer = () => [404, { error: 'not built' }];
  const none = await source.catalog({ refresh: true });
  assert.equal(none.configured, false);
  assert.equal(none.message, 'not-built');
  assert.equal(none.failed, false);
  // A build the service cannot serve (503): no data yet, not a failure.
  answer = () => [503, { error: 'The walks build x is format 1' }];
  const other = await source.catalog({ refresh: true });
  assert.equal(other.configured, false);
  assert.equal(other.failed, false);
  assert.match(other.message, /format 1/);
  // The service's own "nothing to serve" catalog: bands, but configured false.
  answer = () => [
    200,
    { ...FIXTURE_CATALOG, configured: false, message: 'run walks:build' },
  ];
  const unbuilt = await source.catalog({ refresh: true });
  assert.equal(unbuilt.configured, false);
  assert.equal(unbuilt.message, 'run walks:build');
  assert.ok(!unbuilt.failed);
  answer = () => [502, { error: 'upstream' }];
  const broken = await source.catalog({ refresh: true });
  assert.equal(broken.failed, true);
});

test('the fixture follows the contract: every class, a dashed route with stops, a pin, cards for all', async () => {
  assert.deepEqual(FIXTURE_CLASSES, WALK_CLASSES);
  const fixture = createFixtureSource();
  const catalog = await fixture.catalog();
  const near = catalog.bands[0];
  const tiles = tilesFor([-76.75, 39.25, -76.55, 39.35], near);
  const routes = new Map();
  for (const at of tiles)
    for (const route of (await fixture.tile(at)).routes)
      routes.set(route.id, route);
  const evidence = [...routes.values()].map((r) => r.evidence);
  assert.ok(evidence.includes('line'));
  assert.ok(evidence.includes('stops'));
  assert.ok(evidence.includes('start'));
  const dashed = [...routes.values()].find((r) => r.evidence === 'stops');
  assert.equal(dashed.stops.length, 4);
  // The far band holds only long routes.
  const far = catalog.bands.at(-1);
  const wide = (await fixture.tile(tilesFor([-77, 39, -76, 40], far)[0]))
    .routes;
  assert.ok(wide.every((r) => r.class === 'long'));
  for (const route of FIXTURE_ROUTES) {
    const card = await fixture.route(route.id);
    assert.ok(card?.bbox, route.id);
    assert.match(card.name, /^FIXTURE /, 'never taken for a real route');
  }
});

test('the share-link state: on and the classes shown, left out at the defaults', () => {
  assert.equal(WALKS_PARAM, 'wt');
  assert.equal(encodeWalksParam({ enabled: false, classes: WALK_CLASSES }), '');
  assert.equal(
    encodeWalksParam({ enabled: true, classes: WALK_CLASSES }),
    '1.hnrl',
  );
  assert.equal(
    encodeWalksParam({ enabled: true, classes: ['local', 'heritage', 'x'] }),
    '1.hl',
    'in the legend’s order, unknowns dropped',
  );
  assert.equal(encodeWalksParam({ enabled: false, classes: [] }), '0.');
  assert.deepEqual(decodeWalksParam('1.hl'), {
    enabled: true,
    classes: ['heritage', 'local'],
  });
  assert.deepEqual(decodeWalksParam('0.'), { enabled: false, classes: [] });
  assert.deepEqual(decodeWalksParam('nonsense'), {
    enabled: false,
    classes: WALK_CLASSES,
  });
  const store = createWalksStore({ initial: decodeWalksParam('1.hnrl') });
  const heard = [];
  store.subscribe((state) => heard.push(encodeWalksParam(state)));
  store.setClass('local', false);
  store.setClass('local', false);
  store.setClass('nothing', true);
  store.setEnabled(false);
  assert.deepEqual(heard, ['1.hnr', '0.hnr']);
  assert.equal(store.shows('heritage'), true);
  assert.equal(store.shows('local'), false);
  assert.equal(store.param(), '0.hnr');
});

test('a longer trail is thinned for its highlight: points closer than the tolerance go, ends stay, never more than the cap', () => {
  // A line of 1,001 points 10 m apart along the equator.
  const step = 10 / 111_320;
  const line = Array.from({ length: 1001 }, (_, i) => [i * step, 0]);
  const [same] = thinLines([line], 5);
  assert.equal(same.length, 1001, 'all 10 m apart: kept at a 5 m tolerance');
  const [thin] = thinLines([line], 100);
  assert.ok(thin.length >= 90 && thin.length <= 102, `${thin.length}`);
  assert.deepEqual(thin[0], line[0]);
  assert.deepEqual(thin.at(-1), line.at(-1), 'the end kept');
  // Hundreds of km at full resolution fit the cap.
  const long = Array.from({ length: 60_000 }, (_, i) => [i * step, 0]);
  const capped = thinLines([long, long.map(([x]) => [x, 0.01])], 5);
  const total = capped.reduce((sum, l) => sum + l.length, 0);
  assert.ok(total <= THIN_MAX_POINTS, `${total} points`);
  assert.ok(total > THIN_MAX_POINTS / 4, 'not thinned further than needed');
  assert.deepEqual(thinLines([[[0, 0]]], 5), [], 'a single point is no line');
});

test('the live trails the manager measured thin to the cap: Rheinsteig, E8 in Germany, Via Alpina Purple, the Appalachian Trail', () => {
  // [vertices, km] as the live service answered them (2026-11-24).
  const trails = {
    Rheinsteig: [30_629, 568],
    'E8 in Germany': [64_406, 1_485],
    'Via Alpina Purple': [62_864, 1_200],
    'Appalachian Trail': [50_665, 3_500],
  };
  for (const [name, [vertices, km]] of Object.entries(trails)) {
    // A wandering line of that many points over that length, in 40 parts.
    const perPart = Math.ceil(vertices / 40);
    const stepDeg = (km * 1000) / vertices / 111_320;
    const lines = Array.from({ length: 40 }, (_, part) =>
      Array.from({ length: perPart }, (_, i) => {
        const k = part * perPart + i;
        return [7 + k * stepDeg, 50 + 0.002 * Math.sin(k / 7)];
      }),
    );
    const started = performance.now();
    // From 10 km up: about 23 m a pixel's worth, the tolerance 2 px.
    const thin = thinLines(lines, 46);
    const ms = performance.now() - started;
    const total = thin.reduce((sum, l) => sum + l.length, 0);
    assert.ok(total <= THIN_MAX_POINTS, `${name}: ${total} points`);
    assert.ok(total >= 80, `${name}: still a line (${total})`);
    assert.equal(thin.length, 40, `${name}: every part kept`);
    assert.ok(ms < 1000, `${name}: ${Math.round(ms)} ms`);
  }
});

/**
 * A Rheinsteig-sized trail: 30,629 points over 568 km in 40 parts, heading
 * north along 7.6 degrees E and wiggling 80 m either side every 20 points,
 * so a coarse chord leaves the path by far more than a fine one.
 */
function rheinsteigSized() {
  const vertices = 30_629;
  const stepDeg = 568_000 / vertices / 110_540;
  const wiggleDeg = 80 / (111_320 * Math.cos((50 * Math.PI) / 180));
  const perPart = Math.ceil(vertices / 40);
  const parts = [];
  for (let start = 0; start < vertices; start += perPart) {
    const part = [];
    // Parts share their joining point, as a route's ways do.
    for (let k = start; k <= Math.min(vertices - 1, start + perPart); k++)
      part.push([
        7.6 + wiggleDeg * Math.sin((k * 2 * Math.PI) / 20),
        48 + k * stepDeg,
      ]);
    parts.push(part);
  }
  return parts;
}

/** Metres from a point to a thinned line (equirectangular, short distances). */
function metresToLines(point, lines) {
  let best = Infinity;
  for (const line of lines)
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1];
      const b = line[i];
      // In metres about the point.
      const ax = metresApart([point[0], a[1]], a) * Math.sign(a[0] - point[0]);
      const ay = (a[1] - point[1]) * 110_540;
      const bx = metresApart([point[0], b[1]], b) * Math.sign(b[0] - point[0]);
      const by = (b[1] - point[1]) * 110_540;
      const dx = bx - ax;
      const dy = by - ay;
      const t = Math.max(
        0,
        Math.min(1, dx || dy ? (-ax * dx - ay * dy) / (dx * dx + dy * dy) : 0),
      );
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
  return best;
}

test('a long trail lit from 5 km up: the stretch in view keeps the fine tolerance, the whole stays under the cap', () => {
  const lines = rheinsteigSized();
  assert.equal(
    lines.reduce((sum, l) => sum + l.length, 0) - (lines.length - 1),
    30_629,
  );
  // From 5,000 m on a 1,000 px canvas: 2 px is about 11.5 m.
  const fine = 11.5;
  // A view a few km across, half way along.
  const view = [7.57, 50.55, 7.63, 50.58];
  const near = aroundView(view, 1);
  const thin = thinLines(lines, fine, THIN_MAX_POINTS, { near });
  const total = thin.reduce((sum, l) => sum + l.length, 0);
  assert.ok(total <= THIN_MAX_POINTS, `${total} points`);
  const inside = lines.flat().filter((p) => inBox(p, view));
  assert.ok(inside.length > 100, `${inside.length} points in view`);
  const worst = Math.max(...inside.map((p) => metresToLines(p, thin)));
  assert.ok(
    worst <= fine,
    `in view the line is off by ${worst.toFixed(1)} m at most`,
  );
  // Before, the whole trail at one tolerance left the path by far more.
  const before = thinLines(lines, fine);
  const off = Math.max(...inside.map((p) => metresToLines(p, before)));
  assert.ok(off > 50, `the old thinning was off by ${off.toFixed(0)} m`);
});

test('from far away, with the whole trail in view, the thinning is as before', () => {
  const lines = rheinsteigSized();
  const whole = aroundView([7, 47.5, 8.2, 53.5], 1);
  assert.deepEqual(
    thinLines(lines, 500, THIN_MAX_POINTS, { near: whole }),
    thinLines(lines, 500),
  );
  // A view box round the globe's edge keeps its wrap.
  assert.deepEqual(aroundView([170, 0, -170, 10], 1), [150, -10, -150, 20]);
  assert.equal(inBox([179, 5], [170, 0, -170, 10]), true);
  assert.equal(inBox([0, 5], [170, 0, -170, 10]), false);
  // A wide view grows to the whole globe's width.
  assert.deepEqual(aroundView([-100, 0, 100, 10], 1), [-180, -10, 180, 20]);
});
