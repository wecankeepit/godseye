// Personal fork: the Wikipedia coverage grid and its server routes
// (server/providers/wikipediaCoverage.js, server/providers/wikipediaCoverage/grid.js).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  BASE_CELL_DEG,
  BASE_HEIGHT,
  BASE_WIDTH,
  LEVELS,
  TILE_MAGIC,
  buildPyramid,
  cellOf,
  checkBase,
  createAccumulator,
  downsample,
  encodeTile,
  levelForZoom,
  levelShape,
  mercatorLat,
  openGrid,
  quantile,
  readGridHeader,
  rowAreaKm2,
  rowAreas,
  tileValues,
  useTestBase,
  variantDomains,
  writeGrid,
  PRODUCTION_BASE_CELL_DEG,
} from './wikipediaCoverage/grid.js';
import {
  ATTRIBUTION,
  MAX_ZOOM,
  NEEDS_BUILD,
  coverageGridFile,
  createWikipediaCoverageHandler,
  createWikipediaCoverageService,
} from './wikipediaCoverage.js';

/**
 * Tests that build a grid run on a coarser base than the production 0.05°
 * (1920 × 960 cells of 0.1875°, grid.js useTestBase): a production-size grid
 * with article sizes holds over a gigabyte. Levels 0–4 are then 0.1875°,
 * 0.375°, 0.75°, 1.5° and 3°. The geometry of the production base is checked
 * on its own, without arrays.
 */
const TEST_CELL_DEG = 0.1875;
function onTestBase(t) {
  t.after(useTestBase(TEST_CELL_DEG));
}
// Every test leaves the production base in place.
after(() => assert.equal(BASE_CELL_DEG, PRODUCTION_BASE_CELL_DEG));

async function tempRoot(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'gev-wcov-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  return root;
}

/** A grid with the given articles at (lat, lon[, bytes]), written to a file. */
function writeTestGrid(file, points, { text = false, header = {} } = {}) {
  const accumulator = createAccumulator({ text });
  for (const [lat, lon, bytes = 0] of points) {
    const index = accumulator.add(lat, lon);
    accumulator.addBytes(index, bytes);
  }
  const levels = buildPyramid({
    counts: accumulator.counts,
    bytes: text ? accumulator.bytes : null,
  });
  writeGrid(file, {
    header: {
      builtAt: '2026-10-17T12:00:00.000Z',
      dump: {
        date: '2026-10-01',
        lastModified: 'Wed, 01 Oct 2026 03:14:15 GMT',
      },
      rows: { read: points.length, kept: points.length },
      text: { included: text },
      domains: variantDomains(levels[0]),
      ...header,
    },
    levels,
  });
  return accumulator;
}

const decodeTile = (buffer) => {
  assert.equal(buffer.toString('latin1', 0, 4), TILE_MAGIC);
  const width = buffer.readUInt32LE(4);
  const height = buffer.readUInt32LE(8);
  assert.equal(buffer.readUInt32LE(12), 1, 'float32');
  const values = new Float32Array(width * height);
  Buffer.from(values.buffer).set(buffer.subarray(16));
  return { width, height, values };
};

test('cells: row 0 is the north edge, the poles and 180° fall in the last cells, outside is null', () => {
  assert.deepEqual(levelShape(0), {
    level: 0,
    width: 7200,
    height: 3600,
    cellDeg: 0.05,
  });
  assert.deepEqual(levelShape(4), {
    level: 4,
    width: 450,
    height: 225,
    cellDeg: 0.8,
  });
  assert.throws(() => levelShape(LEVELS), RangeError);
  assert.deepEqual(cellOf(90, 0), { row: 0, col: 3600 });
  assert.deepEqual(cellOf(-90, 0), { row: BASE_HEIGHT - 1, col: 3600 });
  assert.deepEqual(cellOf(0, 180), { row: 1800, col: BASE_WIDTH - 1 });
  assert.deepEqual(cellOf(0, -180), { row: 1800, col: 0 });
  assert.deepEqual(cellOf(0, 0), { row: 1800, col: 3600 });
  assert.deepEqual(cellOf(39.29, -76.61), { row: 1014, col: 2067 });
  assert.deepEqual(cellOf(89.99, 179.99), { row: 0, col: 7199 });
  assert.deepEqual(cellOf(-89.99, -179.99), { row: 3599, col: 0 });
  assert.deepEqual(cellOf(39.29, -76.61, 4), { row: 63, col: 129 });
  assert.equal(cellOf(90.01, 0), null);
  assert.equal(cellOf(0, 180.01), null);
  assert.equal(cellOf(-90.5, 0), null);
  assert.equal(cellOf(NaN, 0), null);
  assert.equal(cellOf(0, undefined), null);
});

test('cell areas follow cos(lat) and sum to the sphere', () => {
  const equator = rowAreaKm2(0, 1800);
  // 0.05° of a great circle is 5.56 km; an equatorial cell is about 31 km².
  assert.ok(Math.abs(equator - 30.9) < 0.1, `${equator} km² on the equator`);
  const sixty = rowAreaKm2(0, cellOf(60.025, 0).row);
  assert.ok(
    Math.abs(sixty / equator - Math.cos((60.025 * Math.PI) / 180)) < 1e-3,
  );
  const pole = rowAreaKm2(0, 0);
  assert.ok(pole > 0 && pole < equator / 1000, 'the polar cell is a sliver');
  for (const level of [0, 2, 4]) {
    const { height, width } = levelShape(level);
    let total = 0;
    const areas = rowAreas(level);
    for (let row = 0; row < height; row++) total += areas[row] * width;
    const sphere = 4 * Math.PI * 6371.0088 ** 2;
    assert.ok(
      Math.abs(total / sphere - 1) < 1e-9,
      `level ${level}: ${total} km²`,
    );
  }
  assert.throws(() => rowAreaKm2(0, 3600), RangeError);
});

test('the pyramid sums 2 × 2 blocks and keeps the total at every level', (t) => {
  onTestBase(t);
  const small = downsample(Uint32Array.from([1, 2, 3, 4, 5, 6, 7, 8]), 4, 2);
  assert.deepEqual([...small], [1 + 2 + 5 + 6, 3 + 4 + 7 + 8]);
  assert.throws(() => downsample(new Uint32Array(6), 3, 2), RangeError);
  const accumulator = createAccumulator({ text: true });
  let seed = 11;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let total = 0;
  let bytes = 0;
  for (let i = 0; i < 2000; i++) {
    const index = accumulator.add(random() * 180 - 90, random() * 360 - 180);
    const size = Math.floor(random() * 5000);
    accumulator.addBytes(index, size);
    total += 1;
    bytes += size;
  }
  assert.equal(accumulator.add(91, 0), -1);
  const levels = buildPyramid({
    counts: accumulator.counts,
    bytes: accumulator.bytes,
  });
  assert.equal(levels.length, LEVELS);
  for (const level of levels) {
    assert.equal(level.counts.length, level.width * level.height);
    let sum = 0;
    let sumBytes = 0;
    for (const count of level.counts) sum += count;
    for (const size of level.bytes) sumBytes += size;
    assert.equal(sum, total, `level ${level.level}`);
    assert.ok(
      Math.abs(sumBytes - bytes) < bytes * 1e-6,
      `level ${level.level} bytes`,
    );
    assert.ok(level.bytes instanceof Float32Array);
  }
  // The coarse cell over a base cell holds at least that cell's count.
  const base = cellOf(39.29, -76.61);
  const coarse = cellOf(39.29, -76.61, 4);
  assert.ok(
    levels[4].counts[coarse.row * levels[4].width + coarse.col] >=
      levels[0].counts[base.row * BASE_WIDTH + base.col],
  );
  assert.equal(quantile([], 0.5), 0);
  assert.equal(quantile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(quantile([1, 2, 3, 4, 5], 1), 5);
});

test('the grid file round-trips its header and arrays, reading a level only when asked', async (t) => {
  onTestBase(t);
  const root = await tempRoot(t);
  const file = path.join(root, 'grid.bin');
  const accumulator = writeTestGrid(
    file,
    [
      [39.27, -76.63, 1000],
      [39.27, -76.63, 2000],
      [51.47, -0.13, 500],
      [0, 0, 1],
    ],
    { text: true },
  );
  const { header } = readGridHeader(file);
  assert.equal(header.version, 1);
  // The file records the base it was built on.
  assert.equal(header.cellDeg, TEST_CELL_DEG);
  assert.equal(header.levels[0].width, BASE_WIDTH);
  assert.equal(header.levels[4].width, BASE_WIDTH / 16);
  assert.equal(header.levels.length, LEVELS);
  assert.equal(header.levels[0].arrays.counts.dtype, 'u32');
  assert.equal(header.levels[0].arrays.bytes.dtype, 'f32');
  assert.equal(header.levels[0].arrays.counts.offset % 8, 0);
  const grid = openGrid(file);
  assert.deepEqual(grid.loaded(), []);
  const base = grid.level(0);
  assert.deepEqual(grid.loaded(), [0]);
  // Baltimore's two articles: one base cell, one level-4 cell.
  const baltimore = cellOf(39.27, -76.63);
  assert.equal(base.counts[baltimore.row * BASE_WIDTH + baltimore.col], 2);
  assert.equal(base.bytes[baltimore.row * BASE_WIDTH + baltimore.col], 3000);
  assert.deepEqual([...base.counts], [...accumulator.counts]);
  const coarse = cellOf(39.27, -76.63, 4);
  const level4 = grid.level(4);
  assert.equal(level4.counts[coarse.row * level4.width + coarse.col], 2);
  assert.equal(grid.level(0), base, 'kept once read');
  assert.equal(grid.hasText, true);
  assert.deepEqual(header.domains.count, {
    min: 1,
    max: 2,
    median: 1,
    cells: 3,
  });
  // Without text the arrays are absent, not empty.
  writeTestGrid(path.join(root, 'plain.bin'), [[0, 0]]);
  const plain = openGrid(path.join(root, 'plain.bin'));
  assert.equal(plain.hasText, false);
  assert.equal(plain.level(0).bytes, null);
  assert.equal(plain.header.domains.text, null);
  fs.writeFileSync(path.join(root, 'junk.bin'), 'not a grid at all');
  assert.throws(
    () => readGridHeader(path.join(root, 'junk.bin')),
    /Not a WGRD file/,
  );
});

test('tiles: the level follows the zoom, and a pixel sums the cells under it', async (t) => {
  assert.equal(levelForZoom(0), 4);
  assert.equal(levelForZoom(1), 3);
  assert.equal(levelForZoom(2), 2);
  assert.equal(levelForZoom(3), 1);
  assert.equal(levelForZoom(4), 0);
  assert.equal(levelForZoom(9), 0);
  assert.ok(Math.abs(mercatorLat(0.5)) < 1e-12);
  assert.ok(Math.abs(mercatorLat(0) - 85.0511287798) < 1e-6);
  assert.ok(Math.abs(mercatorLat(1) + 85.0511287798) < 1e-6);

  // The rest on the test base (0.1875° cells): z 0 reads level 2 (0.75°),
  // z 1 level 1 (0.375°), z 2 and finer the base.
  onTestBase(t);
  assert.equal(levelForZoom(0), 2);
  assert.equal(levelForZoom(1), 1);
  assert.equal(levelForZoom(2), 0);
  const root = await tempRoot(t);
  const file = path.join(root, 'grid.bin');
  // One article just north-east of (0, 0), at the centre of base cell row
  // 479, column 960; level-2 cell row 119, column 240.
  const half = BASE_CELL_DEG / 2;
  assert.deepEqual(cellOf(half, half), { row: 479, col: 960 });
  assert.deepEqual(cellOf(half, half, 2), { row: 119, col: 240 });
  writeTestGrid(file, [[half, half, 4000]], { text: true });
  const grid = openGrid(file);

  // z=0: the world in one tile, 1.40625° pixels, level 2 (0.75° cells). Our
  // level-2 cell (row 119, column 240) is centred on (0.375°, 0.375°), just
  // north of the equator. A pixel takes the cells whose centres fall in its
  // half-open span, so the cell goes to pixel row 127, column 128, which
  // spans longitude [0, 1.40625) and latitude [0, 1.4062]: columns 240–241
  // (centres 0.375°, 1.125°) and rows 118–119 (centres 1.125°, 0.375°), four
  // cells, one of them ours.
  const world = tileValues(grid, 'count', 0, 0, 0);
  assert.equal(world.length, 256 * 256);
  assert.equal(world[127 * 256 + 128], 1);
  assert.equal(world[127 * 256 + 127], 0, 'west of the origin');
  assert.equal(world[128 * 256 + 128], 0, 'south of the equator');
  assert.equal(world[126 * 256 + 128], 0, 'further north');
  let total = 0;
  for (const value of world) total += value;
  assert.equal(total, 1, 'every article is under exactly one pixel');
  // Tile values are Float32: compare to seven digits.
  const close = (actual, expected) =>
    assert.ok(
      Math.abs(actual - expected) < Math.abs(expected) * 1e-6,
      `${actual} is not ${expected}`,
    );
  const density = tileValues(grid, 'articles', 0, 0, 0);
  const fourCells = 2 * (rowAreaKm2(2, 118) + rowAreaKm2(2, 119));
  close(density[127 * 256 + 128], 1 / fourCells);
  const text = tileValues(grid, 'text', 0, 0, 0);
  close(text[127 * 256 + 128], 4000 / fourCells);

  // z=3: 0.1758° pixels, finer than a cell, level 0. The article's tile is
  // x=4, y=3; inside it the pixel at column 0, row 255 spans longitude
  // [0, 0.1758) and latitude [0, 0.1758): only base cell (479, 960), whose
  // centre is (0.09375, 0.09375), so the pixel shows that one cell.
  const deep = tileValues(grid, 'articles', 3, 4, 3);
  close(deep[255 * 256], 1 / rowAreaKm2(0, 479));
  assert.equal(deep[254 * 256], 0, 'the cell above is empty');
  assert.equal(deep[255 * 256 + 1], 0, 'the cell to the east is empty');
  assert.equal(tileValues(grid, 'count', 3, 4, 3)[255 * 256], 1);
  // A pixel smaller than a cell inside the same cell reads the whole cell.
  const deeper = tileValues(grid, 'count', 7, 64, 63);
  let seen = 0;
  for (const value of deeper) if (value === 1) seen += 1;
  assert.ok(seen > 100, `${seen} pixels of a 0.1875° cell at z=7`);

  // z=1: 0.703° pixels, level 1 (0.375° cells). Tile (1, 0) is the
  // north-east quarter; the article sits at its bottom-left pixel (column 0,
  // row 255).
  const quarter = tileValues(grid, 'count', 1, 1, 0);
  assert.equal(quarter[255 * 256], 1);
  assert.equal(tileValues(grid, 'count', 1, 0, 0)[255 * 256 + 255], 0);
  assert.equal(tileValues(grid, 'count', 1, 1, 1)[0], 0);

  assert.throws(() => tileValues(grid, 'pages', 0, 0, 0), /No variant/);
  assert.throws(() => tileValues(grid, 'count', 1, 2, 0), /out of range/);
  const encoded = encodeTile(world);
  assert.equal(encoded.length, 16 + 256 * 256 * 4);
  const decoded = decodeTile(encoded);
  assert.equal(decoded.width, 256);
  assert.equal(decoded.values[127 * 256 + 128], 1);
});

test('a grid built without article sizes refuses the text variant', async (t) => {
  onTestBase(t);
  const root = await tempRoot(t);
  const file = path.join(root, 'grid.bin');
  writeTestGrid(file, [[10, 10]]);
  const grid = openGrid(file);
  assert.throws(
    () => tileValues(grid, 'text', 0, 0, 0),
    /without article sizes/,
  );
});

test('the service says to build the grid when there is none, then serves it and sees a rebuild', async (t) => {
  onTestBase(t);
  const root = await tempRoot(t);
  assert.match(
    coverageGridFile({}, root).replace(/\\/g, '/'),
    /\.gev-cache\/wikipedia\/grid\.bin$/,
  );
  assert.match(
    coverageGridFile({ WIKIPEDIA_COVERAGE_DIR: 'elsewhere' }, root).replace(
      /\\/g,
      '/',
    ),
    /\/elsewhere\/grid\.bin$/,
  );
  let clock = 0;
  const service = createWikipediaCoverageService({
    sourceRoot: root,
    env: {},
    now: () => clock,
  });
  const empty = await service.layers();
  assert.equal(empty.configured, false);
  assert.equal(empty.message, NEEDS_BUILD);
  assert.equal(empty.attribution, ATTRIBUTION);
  assert.deepEqual(
    empty.variants.map((variant) => [variant.key, variant.available]),
    [
      ['articles', false],
      ['text', false],
      ['count', false],
      ['capita', false],
      ['textcapita', false],
    ],
  );
  assert.equal((await service.tile('articles', 0, 0, 0)).status, 503);

  const file = coverageGridFile({}, root);
  writeTestGrid(file, [
    [39.27, -76.63],
    [39.27, -76.63],
    [51.47, -0.13],
  ]);
  clock += 10_000;
  const built = await service.layers();
  assert.equal(built.configured, true);
  assert.equal(built.builtAt, '2026-10-17T12:00:00.000Z');
  assert.equal(built.dump.date, '2026-10-01');
  assert.deepEqual(built.rows, { kept: 3, read: 3 });
  assert.equal(built.text, false);
  assert.equal(built.maxZoom, MAX_ZOOM);
  assert.equal(
    built.tileUrl,
    '/api/wikipedia-coverage/tile/{variant}/{z}/{x}/{y}',
  );
  assert.equal(built.attribution, ATTRIBUTION);
  const byKey = Object.fromEntries(
    built.variants.map((variant) => [variant.key, variant]),
  );
  assert.equal(byKey.articles.available, true);
  assert.ok(byKey.articles.domain.max > byKey.articles.domain.min);
  assert.deepEqual(byKey.count.domain, { min: 1, max: 2, median: 1 });
  assert.deepEqual(byKey.text, { key: 'text', available: false });

  const tile = await service.tile('count', 0, 0, 0);
  assert.equal(tile.status, 200);
  assert.equal(tile.contentType, 'application/octet-stream');
  const { values } = decodeTile(tile.body);
  let total = 0;
  for (const value of values) total += value;
  assert.equal(total, 3);
  assert.equal((await service.tile('text', 0, 0, 0)).status, 404);
  assert.equal((await service.tile('pages', 0, 0, 0)).status, 404);
  assert.equal((await service.tile('count', 1, 2, 0)).status, 400);
  assert.equal((await service.tile('count', MAX_ZOOM + 1, 0, 0)).status, 400);
  assert.equal((await service.tile('count', MAX_ZOOM, 0, 0)).status, 200);

  // A rebuild with article sizes is picked up once the file is stat'ed again.
  writeTestGrid(file, [[39.27, -76.63, 2500]], {
    text: true,
    header: { builtAt: '2026-11-17T12:00:00.000Z' },
  });
  clock += 10_000;
  const rebuilt = await service.layers();
  assert.equal(rebuilt.builtAt, '2026-11-17T12:00:00.000Z');
  assert.equal(rebuilt.text, true);
  assert.equal(rebuilt.variants.find((v) => v.key === 'text').available, true);
  assert.equal((await service.tile('text', 0, 0, 0)).status, 200);

  // An unreadable file is reported, not thrown.
  fs.writeFileSync(file, 'garbage');
  clock += 10_000;
  const broken = await service.layers();
  assert.equal(broken.configured, false);
  assert.match(broken.message, /not readable: Not a WGRD file/);
});

test('the routes are same-site only and GET only, and gzip tiles for a browser that accepts it', async (t) => {
  onTestBase(t);
  const root = await tempRoot(t);
  const file = path.join(root, 'grid.bin');
  // At z 0 the article's level-2 cell lands in pixel row 127, column 128
  // (the tiles test above).
  writeTestGrid(file, [[BASE_CELL_DEG / 2, BASE_CELL_DEG / 2]]);
  const service = createWikipediaCoverageService({
    sourceRoot: root,
    env: {},
    gridFile: file,
  });
  const handler = createWikipediaCoverageHandler({ service });
  const call = async (url, { method = 'GET', headers = {} } = {}) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(name, value) {
        this.headers[name.toLowerCase()] = value;
      },
      end(body) {
        this.raw = body;
        this.body =
          Buffer.isBuffer(body) &&
          !/json/.test(this.headers['content-type'] || '')
            ? body
            : JSON.parse(body);
      },
    };
    await handler(
      {
        url,
        method,
        headers: { host: 'localhost:4176', ...headers },
        socket: {},
      },
      res,
      () => (res.nexted = true),
    );
    return res;
  };
  assert.equal(
    (await call('/layers', { headers: { origin: 'https://evil.example' } }))
      .statusCode,
    403,
  );
  assert.equal((await call('/layers', { method: 'POST' })).statusCode, 405);
  const layers = await call('/layers');
  assert.equal(layers.statusCode, 200);
  assert.equal(layers.body.configured, true);
  assert.equal(layers.headers['cache-control'], 'no-store');

  const raw = await call('/tile/count/0/0/0');
  assert.equal(raw.statusCode, 200);
  assert.equal(raw.headers['content-type'], 'application/octet-stream');
  assert.equal(raw.headers['content-encoding'], undefined);
  assert.equal(raw.headers['cache-control'], 'private, max-age=86400');
  assert.equal(Number(raw.headers['content-length']), raw.body.length);
  assert.equal(decodeTile(raw.body).values[127 * 256 + 128], 1);

  const zipped = await call('/tile/count/0/0/0', {
    headers: { 'accept-encoding': 'gzip, deflate, br' },
  });
  assert.equal(zipped.headers['content-encoding'], 'gzip');
  assert.equal(zipped.headers.vary, 'Accept-Encoding');
  assert.ok(
    zipped.body.length < raw.body.length / 10,
    'a sparse tile packs small',
  );
  assert.deepEqual(zlib.gunzipSync(zipped.body), raw.body);

  const unknown = await call('/tile/pages/0/0/0');
  assert.equal(unknown.statusCode, 404);
  assert.deepEqual(unknown.body, { error: 'No such variant' });
  assert.equal((await call('/tile/text/0/0/0')).statusCode, 404);
  assert.equal((await call('/tile/count/1/2/0')).statusCode, 400);
  assert.equal((await call('/tile/../../etc/0/0')).nexted, true);
  assert.equal((await call('/tile/count/x/0/0')).nexted, true);
  assert.equal((await call('/nothing')).nexted, true);

  const none = createWikipediaCoverageHandler({
    service: createWikipediaCoverageService({
      sourceRoot: root,
      env: {},
      gridFile: path.join(root, 'missing.bin'),
    }),
  });
  const res = {
    headers: {},
    setHeader(n, v) {
      this.headers[n] = v;
    },
    end(b) {
      this.body = JSON.parse(b);
    },
  };
  await none(
    {
      url: '/tile/articles/0/0/0',
      method: 'GET',
      headers: { host: 'localhost' },
      socket: {},
    },
    res,
  );
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error, NEEDS_BUILD);
});

test('a grid built on another base is refused, by its header and by the service, never read at the wrong cells', async (t) => {
  const root = await tempRoot(t);
  const file = path.join(root, 'grid.bin');
  // Built on the test base…
  const restore = useTestBase(TEST_CELL_DEG);
  try {
    writeTestGrid(file, [[39.27, -76.63]]);
    assert.equal(
      openGrid(file).header.cellDeg,
      TEST_CELL_DEG,
      'its own base opens it',
    );
  } finally {
    restore();
  }
  // …read on the production one.
  const why =
    /grid\.bin was built on a 0\.1875° base \(1920 × 960\), not a 0\.05° base \(7200 × 3600\)/;
  assert.throws(() => readGridHeader(file), why);
  assert.throws(() => openGrid(file), why);
  const service = createWikipediaCoverageService({
    sourceRoot: root,
    env: {},
    gridFile: file,
  });
  const layers = await service.layers();
  assert.equal(layers.configured, false);
  assert.match(
    layers.message,
    /not readable: grid\.bin was built on a 0\.1875° base/,
  );
  assert.equal((await service.tile('count', 0, 0, 0)).status, 503);
  // A header with a level missing or misshapen is refused too.
  const good = {
    cellDeg: 0.05,
    levels: [0, 1, 2, 3, 4].map((level) => ({
      level,
      width: 7200 >> level,
      height: 3600 >> level,
    })),
  };
  assert.equal(checkBase(good, 'grid.bin'), good);
  assert.throws(
    () => checkBase({ ...good, levels: good.levels.slice(0, 4) }, 'grid.bin'),
    /built on a 0\.05° base/,
  );
  assert.throws(
    () =>
      checkBase(
        {
          ...good,
          levels: good.levels.map((level) =>
            level.level === 2 ? { ...level, width: 1799 } : level,
          ),
        },
        'grid.bin',
      ),
    /not a 0\.05° base/,
  );
  assert.throws(
    () => checkBase({ ...good, cellDeg: 0.1 }, 'grid.bin'),
    /0\.1° base/,
  );
});
