// Personal fork: the Walking Tours layer's fetch and build (scripts/walks)
// and service (/api/walks), against a fake Overpass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  compactRelation,
  fetchWalks,
  fingerprint,
  parseBox,
} from '../../scripts/walks/fetch.mjs';
import {
  buildWalks,
  mergeWays,
  wayLength,
} from '../../scripts/walks/build.mjs';
import { parseArgs, parseTasklistMemory } from '../../scripts/walks/index.mjs';
import { ANSWER_REV, createWalksHandler } from './walks.js';
import { createWalksService, decodeLines } from './walks/service.js';
import { walkBand, walkTileOf } from '../../src/data/walks.js';

const way = (ref, points) => ({
  type: 'way',
  ref,
  role: '',
  geometry: points.map(([lon, lat]) => ({ lon, lat })),
});
const node = (ref, role, lon, lat) => ({ type: 'node', ref, role, lon, lat });
const rel = (ref) => ({ type: 'relation', ref, role: '' });

/** The fake world: five walking routes, one of them in two parts. */
function world() {
  return {
    1001: {
      type: 'relation',
      id: 1001,
      tags: {
        type: 'route',
        route: 'foot',
        network: 'lwn',
        name: 'Old Town Heritage Walk',
        website: 'https://example.org/walk',
      },
      members: [
        // Two ways meeting end to end, the second drawn backwards.
        way(11, [
          [2.3, 48.85],
          [2.31, 48.85],
        ]),
        way(12, [
          [2.32, 48.86],
          [2.31, 48.85],
        ]),
        node(91, 'guidepost', 2.3, 48.85),
        node(92, 'stop', 2.32, 48.86),
        node(93, '', 2.33, 48.87),
      ],
    },
    1002: {
      type: 'relation',
      id: 1002,
      tags: {
        type: 'route',
        route: 'hiking',
        network: 'nwn',
        name: 'Coast Path',
        'name:en': 'Coast Path',
      },
      members: [
        way(21, [
          [-5.0, 50.0],
          [-4.9, 50.1],
          [-4.8, 50.1],
        ]),
      ],
    },
    1003: {
      type: 'relation',
      id: 1003,
      tags: { type: 'route', route: 'hiking', network: 'iwn', name: 'E9' },
      members: [rel(1004), rel(5555)],
    },
    1004: {
      type: 'relation',
      id: 1004,
      tags: {
        type: 'route',
        route: 'hiking',
        network: 'lwn',
        name: 'E9 stage 1',
        distance: '12,5',
      },
      members: [
        way(41, [
          [-1.0, 47.0],
          [-0.9, 47.0],
        ]),
        {
          ...way(42, [
            [-0.9, 47.0],
            [-0.9, 47.1],
          ]),
          role: 'alternative',
        },
      ],
    },
    // A transit operator's walk between two stations: left out.
    1007: {
      type: 'relation',
      id: 1007,
      tags: {
        type: 'route',
        route: 'foot',
        network: 'Baltimore Light RailLink',
        operator: 'Maryland Transit Administration',
        name: 'Walking Alternative to the Shuttle',
        from: 'Mount Royal Station',
        to: 'Penn Station',
      },
      members: [
        way(71, [
          [-76.62, 39.3],
          [-76.61, 39.31],
        ]),
      ],
    },
    1005: {
      type: 'relation',
      id: 1005,
      tags: {
        type: 'route',
        route: 'walking',
        name: 'Riverside',
        network: 'rwn',
      },
      members: [
        way(51, [
          [10.0, 50.0],
          [10.1, 50.0],
        ]),
      ],
    },
  };
}

/** A fetch answering the ids, geometry and body queries from `relations`. */
function fakeOverpass(relations, calls) {
  return async (url, init) => {
    const query = decodeURIComponent(
      String(init.body).slice('data='.length).replace(/\+/g, ' '),
    );
    calls.push(query);
    let elements;
    if (/out ids;$/.test(query))
      elements = Object.values(relations).map((r) => ({
        type: 'relation',
        id: r.id,
      }));
    else {
      const ids = /rel\(id:([\d,]+)\)/.exec(query)[1].split(',').map(Number);
      const geometry = /out geom;$/.test(query);
      elements = ids
        .filter((id) => relations[id])
        .map((id) => {
          const r = relations[id];
          return geometry
            ? r
            : {
                ...r,
                members: r.members.map(({ type, ref, role }) => ({
                  type,
                  ref,
                  role,
                })),
              };
        });
    }
    const text = JSON.stringify({
      osm3s: { timestamp_osm_base: '2026-11-23T00:00:00Z' },
      elements,
    });
    return {
      ok: true,
      status: 200,
      body: (async function* () {
        yield Buffer.from(text);
      })(),
    };
  };
}

async function tempDir(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gev-walks-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}
const noWait = async () => {};

test('mergeWays joins ways end to end, either way round; lengths in metres', () => {
  const chains = mergeWays([
    [0, 0, 1, 0],
    [2, 0, 1, 0],
    [2, 0, 3, 0],
    [9, 9, 8, 8],
  ]);
  assert.equal(chains.length, 2);
  const joined = chains.find((c) => c.length > 4);
  assert.deepEqual(joined, [0, 0, 1, 0, 2, 0, 3, 0]);
  // A degree of longitude at the equator, in 1e-6°.
  assert.ok(Math.abs(wayLength([0, 0, 1e6, 0]) - 111195) < 10);
});

test('fetch: ids then geometry in batches, resumable; a later fetch asks only for what is new or changed', async (t) => {
  const dir = await tempDir(t);
  const rawDir = path.join(dir, 'raw');
  const relations = world();
  const calls = [];
  const fetchImpl = fakeOverpass(relations, calls);
  const options = {
    rawDir,
    url: 'http://overpass.test/api',
    batch: 2,
    fetchImpl,
    sleep: noWait,
  };
  // Stopped after one batch, then resumed.
  const first = await fetchWalks({ ...options, maxBatches: 1 });
  assert.equal(first.relations, 2);
  assert.equal(first.left, 4);
  const second = await fetchWalks(options);
  assert.equal(second.relations, 4);
  assert.equal(second.left, 0);
  const index = JSON.parse(
    fs.readFileSync(path.join(rawDir, 'index.json'), 'utf8'),
  );
  assert.deepEqual(
    Object.keys(index).map(Number).sort(),
    [1001, 1002, 1003, 1004, 1005, 1007],
  );
  // Nothing new: the listing only.
  calls.length = 0;
  const again = await fetchWalks(options);
  assert.equal(again.relations, 0);
  assert.equal(calls.length, 1);
  // A new relation and a changed one (with check).
  relations[1006] = {
    ...relations[1005],
    id: 1006,
    tags: { ...relations[1005].tags, name: 'New' },
  };
  relations[1002] = {
    ...relations[1002],
    tags: { ...relations[1002].tags, name: 'Coast Path (new)' },
  };
  calls.length = 0;
  const checked = await fetchWalks({ ...options, check: true });
  assert.equal(checked.relations, 2);
  assert.ok(calls.some((q) => /out body;$/.test(q)));
  // The queries: walking route relations, then relations by id.
  assert.match(
    calls[0],
    /rel\[type~"\^\(route\|superroute\)\$"\]\[route~"\^\(hiking\|foot\|walking\)\$"\];out ids;/,
  );
  assert.deepEqual(parseBox('39.19,-76.72,39.38,-76.52'), {
    south: 39.19,
    west: -76.72,
    north: 39.38,
    east: -76.52,
  });
  assert.throws(() => parseBox('1,2,3'), /south,west,north,east/);
  // A relation kept compact: members, each way once in 1e-6°, stop nodes.
  const kept = compactRelation(relations[1001]);
  assert.deepEqual(kept.ways[11], [2300000, 48850000, 2310000, 48850000]);
  assert.deepEqual(kept.nodes[92], [2320000, 48860000]);
  assert.equal(kept.fingerprint, fingerprint(relations[1001]));
  assert.equal(
    parseArgs(['fetch', '--box', '1,2,3,4', '--batch', '10']).batch,
    10,
  );
  assert.throws(() => parseArgs(['fetch', '--nope']), /unknown option/);
});

async function builtWorld(t) {
  const dir = await tempDir(t);
  await fetchWalks({
    rawDir: path.join(dir, 'raw'),
    url: 'http://overpass.test/api',
    fetchImpl: fakeOverpass(world(), []),
    sleep: noWait,
  });
  const built = buildWalks({ dir });
  return { dir, built };
}

test('build: classes (a part takes its parent’s), the route answer’s fields, stops in order, bands by class', async (t) => {
  const { dir, built } = await builtWorld(t);
  const { manifest } = built;
  assert.equal(manifest.routes, 5);
  assert.deepEqual(manifest.byClass, {
    heritage: 1,
    long: 3,
    regional: 1,
    local: 0,
  });
  assert.equal(manifest.stops, 2);
  assert.deepEqual(manifest.byEvidence, { line: 5, stops: 0, start: 0 });
  // The transit connection was fetched but is not a route of the layer.
  assert.deepEqual(manifest.excluded, { transit: 1 });
  assert.equal(buildWalks({ dir }).skipped, true);
  const service = createWalksService({ dir });
  // A stage tagged lwn inside an iwn super-route draws as long.
  const stage = service.route('r1004').body;
  assert.equal(stage.id, 'r1004');
  assert.equal(stage.class, 'long');
  assert.equal(stage.distanceKm, 12.5);
  // The alternative way is left out of the measured length.
  assert.ok(Math.abs(stage.lengthM - 7600) < 100, String(stage.lengthM));
  const walk = service.route(1001).body;
  assert.deepEqual(Object.keys(walk), [
    'schema',
    'id',
    'class',
    'evidence',
    'name',
    'network',
    'operator',
    'website',
    'wikidata',
    'wikipedia',
    'distanceKm',
    'lengthM',
    'sideLengthM',
    'nodeNetwork',
    'parent',
    'bbox',
    'parts',
    'roundtrip',
    'lines',
    'stops',
    'attribution',
  ]);
  assert.equal(walk.sideLengthM, 0);
  assert.equal(walk.nodeNetwork, false);
  // A route with no parent.
  assert.equal(walk.parent, null);
  assert.equal(walk.class, 'heritage');
  assert.equal(walk.evidence, 'line');
  assert.equal(walk.website, 'https://example.org/walk');
  assert.deepEqual(walk.stops, [
    { lon: 2.3, lat: 48.85, role: 'guidepost' },
    { lon: 2.32, lat: 48.86, role: 'stop' },
  ]);
  // Its two ways are one line of [lon, lat] points.
  assert.deepEqual(walk.lines, [
    [
      [2.3, 48.85],
      [2.31, 48.85],
      [2.32, 48.86],
    ],
  ]);
  // name:en is the name shown; the local name rides beside it.
  const coast = service.route('r1002').body;
  assert.equal(coast.name, 'Coast Path');
  assert.equal(coast.nameLocal, undefined);
  // A super-route is drawn by its parts; it has no ways of its own.
  const e9 = service.route('r1003').body;
  assert.equal(e9.parts, 1);
  assert.equal(e9.lines.length, 1);
  assert.deepEqual(e9.bbox, [-1, 47, -0.9, 47.1]);
  const pieces = Object.fromEntries(
    manifest.bands.map((b) => [b.band, b.pieces]),
  );
  assert.ok(pieces[0] >= 2);
  assert.ok(pieces[2] > pieces[0]);
  assert.deepEqual(decodeLines(Buffer.from([0])), []);
});

test('the service: catalog, a tile’s routes with id, class, name, evidence and lines, search nearest first', async (t) => {
  const { dir } = await builtWorld(t);
  const service = createWalksService({ dir });
  const catalog = service.catalog().body;
  assert.equal(catalog.schema, 'walks/1');
  assert.equal(catalog.configured, true);
  assert.match(catalog.version, /^[0-9a-f]{12}$/);
  assert.deepEqual(catalog.classes, [
    { id: 'heritage', count: 1 },
    { id: 'long', count: 3 },
    { id: 'regional', count: 1 },
    { id: 'local', count: 0 },
  ]);
  assert.deepEqual(catalog.bands[0], {
    band: 0,
    tileDeg: 10,
    maxHeightM: 4000000,
    classes: ['long'],
  });
  assert.equal(catalog.attribution, '© OpenStreetMap contributors');
  const fine = walkBand(2);
  const [x, y] = walkTileOf(fine, 2.305, 48.85);
  const tile = service.tile(2, x, y).body;
  assert.equal(tile.truncated, false);
  assert.deepEqual(
    tile.routes.map((r) => [r.id, r.class, r.name, r.evidence]),
    [['r1001', 'heritage', 'Old Town Heritage Walk', 'line']],
  );
  assert.deepEqual(tile.routes[0].lines[0][0], [2.3, 48.85]);
  // The heritage walk is not in the continent band; the long trails are.
  const coarse = walkBand(0);
  const [px, py] = walkTileOf(coarse, 2.305, 48.85);
  assert.deepEqual(service.tile(0, px, py).body.routes, []);
  const [ex, ey] = walkTileOf(coarse, -0.95, 47.0);
  assert.deepEqual(
    service.tile(0, ex, ey).body.routes.map((r) => [r.id, r.class]),
    [['r1004', 'long']],
  );
  assert.equal(service.tile(9, 0, 0).status, 400);
  assert.equal(service.tile(0, 36, 0).status, 400);
  const search = service.search('e9', { lat: 47, lon: -1 }).body;
  assert.deepEqual(search.routes.map((r) => r.id).sort(), ['r1003', 'r1004']);
  assert.deepEqual(Object.keys(search.routes[0]), [
    'id',
    'class',
    'name',
    'bbox',
    'lengthM',
  ]);
  assert.equal(service.search('coast').body.routes[0].name, 'Coast Path');
  assert.equal(service.search('x').status, 400);
  assert.equal(service.route('r42').status, 404);
  assert.equal(service.route('r1007').status, 404);
  assert.equal(service.route('route').status, 400);
  // Before any build: what to run.
  const empty = createWalksService({ dir: path.join(dir, 'nothing') });
  const unbuilt = empty.catalog().body;
  assert.equal(unbuilt.configured, false);
  assert.match(unbuilt.message, /walks:fetch/);
  assert.equal(empty.route('r1001').status, 503);
});

function call(handler, url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(name, value) {
        this.headers[name.toLowerCase()] = value;
      },
      end(body) {
        resolve({
          status: this.statusCode,
          headers: this.headers,
          body: body ? JSON.parse(body) : null,
        });
      },
    };
    handler(
      {
        method,
        url,
        headers: { host: 'localhost:4173', ...headers },
        socket: {},
      },
      res,
      () => resolve({ status: 'next' }),
    );
  });
}

test('the routes: tiles, route and search by URL, a repeated tile a 304, others passed on', async (t) => {
  const { dir } = await builtWorld(t);
  const handler = createWalksHandler({ service: createWalksService({ dir }) });
  assert.equal((await call(handler, '/catalog')).body.classes.length, 4);
  const [x, y] = walkTileOf(walkBand(2), 2.305, 48.85);
  const tile = await call(handler, `/tiles/2/${x}/${y}`);
  assert.equal(tile.status, 200);
  assert.equal(tile.body.routes.length, 1);
  assert.equal(
    (
      await call(handler, `/tiles/2/${x}/${y}`, {
        headers: { 'if-none-match': tile.headers.etag },
      })
    ).status,
    304,
  );
  // The ETag also carries the service's answer revision: an answer cached
  // under another revision is not a 304, whatever the build.
  assert.ok(tile.headers.etag.includes(`.${ANSWER_REV}-`));
  assert.equal(
    (
      await call(handler, `/tiles/2/${x}/${y}`, {
        headers: {
          'if-none-match': tile.headers.etag.replace(
            `.${ANSWER_REV}-`,
            `.${ANSWER_REV - 1}-`,
          ),
        },
      })
    ).status,
    200,
  );
  assert.equal(
    (await call(handler, '/route?id=r1001')).body.name,
    'Old Town Heritage Walk',
  );
  assert.equal((await call(handler, '/route?id=abc')).status, 400);
  assert.equal(
    (await call(handler, '/search?q=walk&lat=48.8&lon=2.3')).body.routes[0].id,
    'r1001',
  );
  assert.equal(
    (await call(handler, '/catalog', { method: 'POST' })).status,
    405,
  );
  assert.equal((await call(handler, '/tiles/2/1')).status, 'next');
  assert.equal((await call(handler, '/elsewhere')).status, 'next');
});

test('a build the service cannot read is no error: another format or a missing file says why, never 500', async (t) => {
  const { dir, built } = await builtWorld(t);
  const buildDir = path.join(dir, 'build', built.id);
  const manifestFile = path.join(buildDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  assert.equal(manifest.format, 2);
  fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, format: 1 }));
  const old = createWalksService({ dir });
  const catalog = old.catalog();
  assert.equal(catalog.status, 200);
  assert.equal(catalog.body.configured, false);
  assert.match(catalog.body.message, /format 1; this server reads format 2/);
  assert.equal(old.tile(2, 0, 0).status, 503);
  assert.equal(old.route('r1001').status, 503);
  assert.equal(old.search('walk').status, 503);
  const handler = createWalksHandler({ service: old });
  assert.equal((await call(handler, '/tiles/2/0/0')).status, 503);
  // The format back, a file gone: the same.
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  fs.rmSync(path.join(buildDir, 'names.txt'));
  const broken = createWalksService({ dir });
  assert.equal(broken.catalog().body.configured, false);
  assert.match(broken.catalog().body.message, /could not be read/);
  assert.equal(broken.route('r1001').status, 503);
});

test('stops and start pass through a tile when a build holds them; a test build goes to its own directory', async (t) => {
  const { dir, built } = await builtWorld(t);
  const buildDir = path.join(dir, 'build', built.id);
  // Rows are in id order: 1001 (the heritage walk, with two stops), 1002.
  fs.writeFileSync(
    path.join(buildDir, 'evidence.u8'),
    Buffer.from([2, 3, 1, 1, 1]),
  );
  const service = createWalksService({ dir });
  const band = walkBand(2);
  const [x, y] = walkTileOf(band, 2.305, 48.85);
  const walk = service.tile(2, x, y).body.routes[0];
  assert.equal(walk.evidence, 'stops');
  assert.deepEqual(walk.stops, [
    [2.3, 48.85],
    [2.32, 48.86],
  ]);
  assert.equal(walk.lines.length, 1);
  const [cx, cy] = walkTileOf(band, -5.0, 50.0);
  const coast = service.tile(2, cx, cy).body.routes[0];
  assert.deepEqual(coast, {
    id: 'r1002',
    class: 'long',
    name: 'Coast Path',
    evidence: 'start',
    start: [-5, 50],
  });
  assert.equal(service.route('r1002').body.evidence, 'start');
  // --out: the fetched data read where it is, the build written elsewhere.
  const out = path.join(dir, 'test-build');
  const other = buildWalks({ dir, outDir: out, force: true });
  assert.ok(fs.existsSync(path.join(out, 'current.json')));
  assert.ok(fs.existsSync(path.join(out, 'build', other.id, 'band2.lvl')));
  // The live directory still holds its own build.
  assert.ok(fs.existsSync(path.join(buildDir, 'manifest.json')));
  assert.equal(
    createWalksService({ dir: out }).catalog().body.version,
    other.id,
  );
  assert.equal(parseArgs(['build', '--out', 'x']).out, 'x');
});

test('low memory: relief every 10 batches, under 2.6 GB at most every minute, at once falling under 2 GB; nothing asked under 2 GB, measured every 30 s, resume at 2.6 GB, give up after 30 minutes under the floor; exit at once under 1.5 GB; the curve logged; the index kept', async (t) => {
  const {
    HARD_FLOOR_BYTES,
    PAUSE_RELIEVE_AFTER_MS,
    RELIEVE_EVERY_BATCHES,
    RELIEVE_EVERY_MS,
    WAIT_LIMIT_MS,
    WAIT_STEP_MS,
    readIndex,
  } = await import('../../scripts/walks/fetch.mjs');
  assert.equal(RELIEVE_EVERY_MS, 60 * 1000);
  assert.equal(PAUSE_RELIEVE_AFTER_MS, 30 * 1000);
  assert.equal(WAIT_STEP_MS, 30 * 1000);
  assert.equal(RELIEVE_EVERY_BATCHES, 10);
  assert.equal(HARD_FLOOR_BYTES, 1.5 * 1024 ** 3);
  const dir = await tempDir(t);
  const rawDir = path.join(dir, 'raw');
  const GB = 1024 ** 3;
  const SEC = 1000;
  const MIN = 60 * SEC;
  let clock = 0;
  let curve = () => 8 * GB;
  const reliefs = [];
  const asked = [];
  const readings = [];
  const overpass = fakeOverpass(world(), []);
  const base = {
    rawDir,
    url: 'http://overpass.test/api',
    batch: 1,
    fetchImpl: async (url, init) => {
      if (/out geom/.test(decodeURIComponent(String(init.body))))
        asked.push(clock);
      return overpass(url, init);
    },
    freeMemory: () => {
      readings.push(clock);
      return curve(clock);
    },
    minFreeBytes: 2 * GB,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    relieveMemory: async () => {
      reliefs.push(clock);
    },
  };
  // 2.4 GB: relief at once, then not again within a minute; batches go on.
  curve = () => 2.4 * GB;
  const first = await fetchWalks({ ...base, pauseMs: 10 * SEC, maxBatches: 4 });
  assert.deepEqual(reliefs, [0, RELIEVE_EVERY_MS]);
  assert.equal(first.drops.length, 2);
  assert.deepEqual(first.waits, []);
  assert.equal(first.relations, 4);
  // Under the floor for 3 minutes, 2.5 GB for 2 more, then 2.7 GB: relief
  // at once, then every minute; measured every 30 s; nothing asked until
  // 2.6 GB.
  clock = 10 * MIN;
  const dipStart = clock;
  curve = (now) =>
    now < dipStart + 3 * MIN
      ? 1.9 * GB
      : now < dipStart + 5 * MIN
        ? 2.5 * GB
        : 2.7 * GB;
  asked.length = 0;
  readings.length = 0;
  const dip = await fetchWalks({ ...base, maxBatches: 1 });
  assert.equal(dip.relations, 1);
  assert.equal(dip.waits.length, 1);
  assert.equal(dip.waits[0].lowestGB, 1.9);
  assert.equal(asked.length, 1);
  assert.ok(asked[0] >= dipStart + 5 * MIN, 'asked before 2.6 GB');
  const dipReliefs = reliefs.filter((when) => when >= dipStart);
  assert.equal(dipReliefs[0], dipStart);
  for (let i = 1; i < dipReliefs.length; i++)
    assert.ok(dipReliefs[i] - dipReliefs[i - 1] >= RELIEVE_EVERY_MS);
  assert.ok(dipReliefs.length >= 4, String(dipReliefs.length));
  const times = [...new Set(readings)].filter((when) => when <= asked[0]);
  for (let i = 1; i < times.length; i++)
    assert.ok(times[i] - times[i - 1] <= WAIT_STEP_MS, 'a gap in the readings');
  // 2.1 GB (over the floor, under 2.6) restarts the 30-minute count.
  clock = 60 * MIN;
  const longStart = clock;
  curve = (now) =>
    now >= longStart + 25 * MIN && now < longStart + 27 * MIN
      ? 2.1 * GB
      : 1.9 * GB;
  const stopped = await fetchWalks({ ...base });
  assert.equal(stopped.stopped, 'memory');
  assert.ok(
    clock - longStart >= 25 * MIN + WAIT_LIMIT_MS,
    String((clock - longStart) / MIN),
  );
  const during = reliefs.filter((when) => when >= longStart);
  for (let i = 1; i < during.length; i++)
    assert.ok(during[i] - during[i - 1] >= RELIEVE_EVERY_MS);
  assert.equal(stopped.waits.length, 1);
  assert.equal(Object.keys(readIndex(rawDir)).length, 5);
  // Plenty of memory: the rest is fetched, nothing waited for or relieved.
  curve = () => 8 * GB;
  const rest = await fetchWalks(base);
  assert.equal(rest.left, 0);
  assert.deepEqual(rest.waits, []);
  assert.deepEqual(rest.drops, []);
  assert.equal(Object.keys(readIndex(rawDir)).length, 6);
  // The log is folded into index.json at the end.
  assert.equal(fs.existsSync(path.join(rawDir, 'index.log')), false);
  assert.equal(
    Object.keys(
      JSON.parse(fs.readFileSync(path.join(rawDir, 'index.json'), 'utf8')),
    ).length,
    6,
  );
  // Every 10 batches a relief whatever the reading or the time.
  const many = {};
  for (let id = 5001; id <= 5085; id++) many[id] = { ...world()[1001], id };
  const routineDir = path.join(await tempDir(t), 'raw');
  reliefs.length = 0;
  const lines = [];
  const routineStart = clock;
  const routine = await fetchWalks({
    ...base,
    rawDir: routineDir,
    fetchImpl: fakeOverpass(many, []),
    vmMemory: async () => 3 * GB,
    log: (line) => lines.push(line),
  });
  assert.equal(routine.relations, 85);
  assert.equal(routine.drops.length, 8);
  assert.ok(routine.drops.every((drop) => drop.routine));
  // A routine relief is read at once, not 30 s later: 85 pauses of 0.3 s.
  assert.ok(clock - routineStart < 60 * SEC, String(clock - routineStart));
  // The curve every 20 batches: time, batch, free memory, the VM.
  const curveLines = lines.filter((line) => / batch \d+, /.test(line));
  assert.equal(curveLines.length, 4);
  assert.match(
    curveLines[0],
    /^walks: \d{4}-\d\d-\d\dT[\d:.]+Z batch 20, 20 of 85 relations, free 8 GB, vmmem 3 GB, /,
  );
  // Any reading under 1.5 GB ends the fetch at once, kept batches kept.
  const hardDir = path.join(await tempDir(t), 'raw');
  asked.length = 0;
  curve = () => (asked.length >= 2 ? 1.4 * GB : 3 * GB);
  const hardStart = clock;
  const hard = await fetchWalks({ ...base, rawDir: hardDir });
  assert.equal(hard.stopped, 'hard');
  assert.equal(asked.length, 2);
  assert.ok(clock - hardStart < WAIT_STEP_MS, 'waited before the exit');
  assert.equal(Object.keys(readIndex(hardDir)).length, 2);
  // …also when it comes during a pause: no 30-minute wait.
  curve = (now) => (now < hardStart + 2 * MIN ? 1.9 * GB : 1.4 * GB);
  clock = hardStart;
  const paused = await fetchWalks({ ...base, rawDir: hardDir });
  assert.equal(paused.stopped, 'hard');
  assert.ok(clock - hardStart <= 3 * MIN, String((clock - hardStart) / MIN));
  assert.equal(Object.keys(readIndex(hardDir)).length, 2);
  assert.equal(parseArgs(['fetch', '--drop-vm-cache']).dropVmCache, true);
  assert.equal(
    parseTasklistMemory('"vmmem","20228","Services","0","2,100,648 K"\r\n'),
    2100648 * 1024,
  );
  assert.equal(parseTasklistMemory('INFO: No tasks are running.'), null);
});

test('a build stops under 1.5 GB free, its partial directory removed and the live build unchanged; built again under the same id it replaces the old one; six stages logged', async (t) => {
  const { BUILD_HARD_FLOOR_BYTES, BUILD_STAGES } =
    await import('../../scripts/walks/build.mjs');
  assert.equal(BUILD_HARD_FLOOR_BYTES, 1.5 * 1024 ** 3);
  assert.equal(BUILD_STAGES, 6);
  const { dir, built } = await builtWorld(t);
  const GB = 1024 ** 3;
  const buildRoot = path.join(dir, 'build');
  const current = () =>
    JSON.parse(fs.readFileSync(path.join(dir, 'current.json'), 'utf8')).build;
  // The third reading is under the floor (the start gate, stage 1, then
  // inside the first pass).
  let readings = 0;
  const lines = [];
  const stopped = buildWalks({
    dir,
    force: true,
    log: (line) => lines.push(line),
    freeMemory: () => (++readings >= 3 ? 1.4 * GB : 3 * GB),
    minFreeBytes: 2 * GB,
  });
  assert.equal(stopped.stopped, 'memory');
  assert.match(stopped.reason, /1\.40 GB free during routes/);
  assert.equal(current(), built.id);
  assert.deepEqual(fs.readdirSync(buildRoot), [built.id]);
  assert.equal(createWalksService({ dir }).catalog().body.version, built.id);
  assert.ok(lines.some((line) => /live build is unchanged/.test(line)));
  // Not started under the 2 GB gate.
  assert.throws(
    () => buildWalks({ dir, force: true, freeMemory: () => 1.9 * GB }),
    /not building/,
  );
  // Built again under the same id while the server holds it open: the
  // one in use stays and the new one goes (where files cannot be renamed
  // while open), else it is replaced.
  lines.length = 0;
  const held = buildWalks({
    dir,
    force: true,
    log: (line) => lines.push(line),
    freeMemory: () => 3 * GB,
  });
  assert.equal(held.id, built.id);
  if (held.skipped) assert.ok(lines.some((line) => / is in use /.test(line)));
  assert.equal(current(), built.id);
  assert.deepEqual(fs.readdirSync(buildRoot), [built.id]);
  assert.equal(createWalksService({ dir }).route('r1001').status, 200);
  // Not held: built again and replaced, six stages logged.
  const fresh = await builtWorld(t);
  lines.length = 0;
  const again = buildWalks({
    dir: fresh.dir,
    force: true,
    log: (line) => lines.push(line),
    freeMemory: () => 3 * GB,
  });
  assert.equal(again.id, fresh.built.id);
  assert.ok(again.manifest);
  assert.deepEqual(fs.readdirSync(path.join(fresh.dir, 'build')), [again.id]);
  const stages = lines.filter((line) => line.startsWith('walks: stage '));
  assert.equal(stages.length, 6);
  assert.ok(
    stages[0].startsWith(
      'walks: stage 1/6 routes: cards, classes, extents, 3.00 GB free',
    ),
    stages[0],
  );
  assert.ok(stages[5].startsWith('walks: stage 6/6 manifest and switch'));
});

/** A node network, a long trail over one of its segments, side parts. */
function nodeWorld() {
  const route = (id, tags, members) => ({
    type: 'relation',
    id,
    tags: { type: 'route', route: 'hiking', ...tags },
    members,
  });
  return {
    // A knooppunt segment of a regional network: own class local.
    2001: route(
      2001,
      { network: 'rwn', 'network:type': 'node_network', name: '12-34' },
      [
        way(201, [
          [4.5, 51.0],
          [4.52, 51.0],
        ]),
      ],
    ),
    // One whose name holds a heritage word: local too.
    2002: route(
      2002,
      {
        network: 'lwn',
        'network:type': 'node_network',
        name: 'Schoferdenkmal - Kälbelsebene',
      },
      [
        way(202, [
          [4.6, 51.0],
          [4.62, 51.0],
        ]),
      ],
    ),
    // A segment a long trail runs over: lifted by its parent.
    2003: route(
      2003,
      { network: 'rwn', 'network:type': 'node_network', name: '34-56' },
      [
        way(203, [
          [4.7, 51.0],
          [4.8, 51.0],
        ]),
        {
          ...way(213, [
            [4.8, 51.0],
            [4.8, 51.05],
          ]),
          role: 'alternate',
        },
      ],
    ),
    // A national trail with a mistagged network:type keeps its class.
    2005: route(
      2005,
      {
        network: 'nwn',
        'network:type': 'node_network',
        name: 'Padjelantaleden',
      },
      [
        way(205, [
          [17.0, 67.0],
          [17.2, 67.1],
        ]),
      ],
    ),
    // An approach path to the trail.
    2004: route(2004, { network: 'lwn', name: 'Long Trail approach' }, [
      way(204, [
        [4.8, 50.9],
        [4.8, 51.0],
      ]),
    ]),
    2010: route(2010, { network: 'nwn', name: 'Long Trail' }, [
      rel(2003),
      { ...rel(2004), role: 'approach' },
    ]),
    // A stage that is a main part of a regional loop (listed first) and of
    // an international trail: the higher class lifts it.
    2006: route(2006, { network: 'lwn', name: 'Shared stage' }, [
      way(206, [
        [5.0, 52.0],
        [5.1, 52.0],
      ]),
    ]),
    2011: route(2011, { network: 'rwn', name: 'Regional Loop' }, [rel(2006)]),
    2012: route(2012, { network: 'iwn', name: 'Grand Trail' }, [rel(2006)]),
  };
}

test('node networks and side parts: a segment is local unless a parent lifts it, one class everywhere; a super-route counts its approach parts in sideLengthM', async (t) => {
  const { SIDE_ROLES, isNodeNetwork, keepsOwnClass } =
    await import('../../scripts/walks/build.mjs');
  assert.deepEqual([...SIDE_ROLES].sort(), [
    'alternate',
    'alternative',
    'approach',
    'connection',
    'excursion',
  ]);
  assert.equal(isNodeNetwork({ 'network:type': 'node_network' }), true);
  assert.equal(isNodeNetwork({ network: 'rwn' }), false);
  assert.equal(keepsOwnClass({ network: 'nwn' }), true);
  assert.equal(keepsOwnClass({ network: 'IWN' }), true);
  assert.equal(keepsOwnClass({ network: 'rwn' }), false);
  const dir = await tempDir(t);
  await fetchWalks({
    rawDir: path.join(dir, 'raw'),
    url: 'http://overpass.test/api',
    fetchImpl: fakeOverpass(nodeWorld(), []),
    sleep: noWait,
  });
  const { manifest } = buildWalks({ dir });
  assert.deepEqual(manifest.rules.nodeNetwork, {
    relations: 4,
    lowered: 3,
    kept: 1,
  });
  assert.deepEqual(manifest.rules.sideRoles.superRoutes, 1);
  // Against the first parent's chain: the approach part falls to local, the
  // shared stage rises to long.
  assert.deepEqual(manifest.rules.lift, { lower: 1, higher: 1 });
  // Long: the two trails, the node segment and the stage they share, and the
  // national trail tagged node_network; regional: the loop; local: the two
  // other segments and the approach part (a side-role part is not lifted).
  assert.deepEqual(manifest.byClass, {
    heritage: 0,
    long: 5,
    regional: 1,
    local: 3,
  });
  const service = createWalksService({ dir });
  const answer = (id) => service.route(id).body;
  // One class per route: the tile's, the card's and the route answer's.
  const tileClass = (band, id, lon, lat) =>
    service
      .tile(band, ...walkTileOf(walkBand(band), lon, lat))
      .body.routes.find((r) => r.id === id)?.class;
  for (const [id, cls, lon] of [
    ['r2001', 'local', 4.51],
    ['r2002', 'local', 4.61],
    ['r2003', 'long', 4.75],
  ]) {
    assert.equal(answer(id).class, cls, id);
    assert.equal(answer(id).nodeNetwork, true, id);
    assert.equal(tileClass(2, id, lon, 51.0), cls, `${id} in band 2`);
  }
  // Local segments stay out of the coarse bands; the lifted one is in them.
  assert.equal(tileClass(1, 'r2001', 4.51, 51.0), undefined);
  assert.equal(tileClass(1, 'r2003', 4.75, 51.0), 'long');
  assert.equal(tileClass(0, 'r2003', 4.75, 51.0), 'long');
  assert.equal(answer('r2004').nodeNetwork, false);
  // The Zuweg-like approach part stays local under the long trail, and out
  // of the coarse bands.
  assert.equal(answer('r2004').class, 'local');
  assert.equal(tileClass(2, 'r2004', 4.8, 50.95), 'local');
  assert.equal(tileClass(1, 'r2004', 4.8, 50.95), undefined);
  // The shared stage: long (its second parent), not regional (its first);
  // the card's parent is still the first.
  assert.equal(answer('r2006').class, 'long');
  assert.equal(tileClass(0, 'r2006', 5.05, 52.0), 'long');
  const cards = fs
    .readFileSync(path.join(dir, 'build', manifest.id, 'cards.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(cards.find((c) => c.id === 2006).parent, 2011);
  assert.equal(cards.find((c) => c.id === 2006).class, 'long');
  // The parent: a stage's (a main part), an approach part's (side), none,
  // and the first parent where there are two.
  assert.deepEqual(answer('r2003').parent, {
    id: 'r2010',
    name: 'Long Trail',
    side: false,
  });
  assert.deepEqual(answer('r2004').parent, {
    id: 'r2010',
    name: 'Long Trail',
    side: true,
  });
  assert.equal(answer('r2010').parent, null);
  assert.deepEqual(answer('r2006').parent, {
    id: 'r2011',
    name: 'Regional Loop',
    side: false,
  });
  assert.equal(cards.find((c) => c.id === 2004).parentSide, true);
  assert.equal('parentSide' in cards.find((c) => c.id === 2003), false);
  // A card from before version 6 (no parentSide): side false. A parent
  // missing from the build: null. (The card file is edited byte for byte,
  // so its offsets hold.)
  const cardsFile = path.join(dir, 'build', manifest.id, 'cards.jsonl');
  const text = fs.readFileSync(cardsFile, 'utf8');
  const edited = text
    .replace('"parentSide":true', '"parentSidX":true')
    .replace(/("id":2006,[^\n]*"parent":)2011/, (_, head) => `${head}9999`);
  assert.equal(edited.length, text.length);
  fs.writeFileSync(cardsFile, edited);
  const later = createWalksService({ dir });
  assert.equal(later.route('r2004').body.parent.side, false);
  assert.equal(later.route('r2006').body.parent, null);
  // The exception: network=nwn keeps its own class, in band 0 too.
  assert.equal(answer('r2005').class, 'long');
  assert.equal(answer('r2005').nodeNetwork, true);
  assert.equal(tileClass(0, 'r2005', 17.1, 67.05), 'long');
  // Lengths: the segment's alternate way is side; the trail's approach part too.
  const m = (points) =>
    wayLength(
      points.flatMap(([lon, lat]) => [
        Math.round(lon * 1e6),
        Math.round(lat * 1e6),
      ]),
    );
  const main = m([
    [4.7, 51.0],
    [4.8, 51.0],
  ]);
  const alternate = m([
    [4.8, 51.0],
    [4.8, 51.05],
  ]);
  const approach = m([
    [4.8, 50.9],
    [4.8, 51.0],
  ]);
  const near = (actual, expected) =>
    assert.ok(Math.abs(actual - expected) <= 1, `${actual} is not ${expected}`);
  near(answer('r2003').lengthM, main);
  near(answer('r2003').sideLengthM, alternate);
  near(answer('r2010').lengthM, main);
  near(answer('r2010').sideLengthM, alternate + approach);
  near(answer('r2004').lengthM, approach);
  assert.equal(answer('r2004').sideLengthM, 0);
});

test('a capped tile keeps the higher classes, then the longest routes, then the lower ids', async (t) => {
  const route = (id, east) => ({
    type: 'relation',
    id,
    tags: {
      type: 'route',
      route: 'hiking',
      network: 'lwn',
      name: `Walk ${id}`,
    },
    members: [
      way(id, [
        [6.0, 45.0],
        [east, 45.0],
      ]),
    ],
  });
  const dir = await tempDir(t);
  await fetchWalks({
    rawDir: path.join(dir, 'raw'),
    url: 'http://overpass.test/api',
    // Same class, one tile: 3001 shortest, 3002 longest, 3003 and 3004 equal.
    fetchImpl: fakeOverpass(
      {
        3001: route(3001, 6.01),
        3002: route(3002, 6.2),
        3003: route(3003, 6.1),
        3004: route(3004, 6.1),
      },
      [],
    ),
    sleep: noWait,
  });
  buildWalks({ dir });
  const tile = (max) =>
    createWalksService({ dir, tileMaxRoutes: max }).tile(
      2,
      ...walkTileOf(walkBand(2), 6.05, 45.0),
    ).body;
  const kept = (max) => tile(max).routes.map((r) => r.id);
  assert.deepEqual(kept(2), ['r3002', 'r3003']);
  assert.equal(tile(2).truncated, true);
  assert.deepEqual(kept(3), ['r3002', 'r3003', 'r3004']);
  assert.deepEqual(kept(4), ['r3002', 'r3003', 'r3004', 'r3001']);
  assert.equal(tile(4).truncated, false);
});
