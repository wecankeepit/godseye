// Personal fork: panorama links (Map Tiles Street View metadata) and the tour
// walk of the Street View indoor provider.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createIndoorDb, metresBetween } from './db.js';
import {
  LINKS_RETRY_MS,
  TOUR_MAX_PANOS,
  createIndoorService,
} from './indoor.js';
import {
  PANO_METADATA_PATH,
  SESSION_PATH,
  TILES_ORIGIN,
  panoMetadataUrl,
  parsePanoMetadata,
  sessionUrl,
} from './links.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DAY = 86_400_000;
const KEY = 'server-key-123';
const BALTIMORE = { lat: 39.2904, lon: -76.6122 };
const PANO = (name) => name.padEnd(22, 'x');

function offset(origin, north, east = 0) {
  return {
    lat: origin.lat + north / 110_540,
    lon: origin.lon + east / (111_320 * Math.cos((origin.lat * Math.PI) / 180)),
  };
}

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gev-links-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * The world: S (kept) links A (contributed), C (Google, not outdoor) and B
 * (Google's outdoor imagery, which links on to E); A links F (contributed)
 * and D (contributed, 400 m away).
 */
function world() {
  const at = (north, east) => offset(BALTIMORE, north, east);
  return {
    [PANO('S')]: {
      ...at(0, 0),
      copyright: '© A Photographer',
      links: ['A', 'C', 'B'],
    },
    [PANO('A')]: {
      ...at(20, 0),
      copyright: '© A Photographer',
      links: ['S', 'F', 'D'],
    },
    [PANO('C')]: { ...at(0, 30), copyright: '© Google', links: ['S'] },
    [PANO('B')]: {
      ...at(-40, 0),
      copyright: '© 2024 Google',
      links: ['S', 'E'],
      outdoor: true,
    },
    [PANO('E')]: { ...at(-60, 0), copyright: '© A Photographer', links: ['B'] },
    [PANO('F')]: { ...at(50, 0), copyright: '© Someone Else', links: ['A'] },
    [PANO('D')]: { ...at(400, 0), copyright: '© A Photographer', links: ['A'] },
  };
}

const json = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

/** tile.googleapis.com over a world; every URL asked is recorded. */
function fakeTiles(
  panos,
  { sessionStatus = 200, expirySec = null, clock } = {},
) {
  const calls = [];
  let sessions = 0;
  async function fetchImpl(url, init = {}) {
    calls.push({ url, method: init.method || 'GET', body: init.body });
    const u = new URL(url);
    assert.equal(u.origin, TILES_ORIGIN);
    if (u.pathname === SESSION_PATH) {
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(init.body), {
        mapType: 'streetview',
        language: 'en-US',
        region: 'US',
      });
      if (sessionStatus !== 200)
        return json(sessionStatus, { error: { message: 'API key not valid' } });
      sessions++;
      return json(200, {
        session: `session-${sessions}`,
        expiry: String(expirySec ?? Math.floor((clock.t + 14 * DAY) / 1000)),
        tileWidth: 512,
        tileHeight: 512,
        imageFormat: 'jpeg',
      });
    }
    assert.equal(u.pathname, PANO_METADATA_PATH);
    assert.equal(u.searchParams.get('key'), KEY);
    assert.match(u.searchParams.get('session'), /^session-\d+$/);
    const id = u.searchParams.get('panoId');
    const pano = panos[id];
    if (!pano) return json(404, { error: { code: 404 } });
    return json(200, {
      panoId: id,
      lat: pano.lat,
      lng: pano.lon,
      heading: 0,
      tilt: 90,
      copyright: pano.copyright,
      imageWidth: 8192,
      imageHeight: 4096,
      tileWidth: 512,
      tileHeight: 512,
      ...(pano.links.length
        ? {
            links: pano.links.map((name, i) => ({
              panoId: PANO(name),
              heading: i * 90,
              text: '',
            })),
          }
        : {}),
    });
  }
  return { fetchImpl, calls, sessions: () => sessions };
}

/** Static metadata: source=outdoor answers the outdoor panorama within 25 m. */
function fakeStatic(panos) {
  const calls = [];
  async function fetchImpl(url) {
    const query = Object.fromEntries(new URL(url).searchParams);
    calls.push(query);
    if (query.pano) {
      const pano = panos[query.pano];
      return json(
        200,
        pano
          ? {
              status: 'OK',
              pano_id: query.pano,
              location: { lat: pano.lat, lng: pano.lon },
              date: '2023-04',
              copyright: pano.copyright,
            }
          : { status: 'NOT_FOUND' },
      );
    }
    const [lat, lon] = query.location.split(',').map(Number);
    const near = Object.entries(panos)
      .filter(([, p]) => query.source !== 'outdoor' || p.outdoor)
      .map(([id, p]) => ({ id, p, d: metresBetween({ lat, lon }, p) }))
      .filter(({ d }) => d <= Number(query.radius))
      .sort((a, b) => a.d - b.d)[0];
    if (!near) return json(200, { status: 'ZERO_RESULTS' });
    return json(200, {
      status: 'OK',
      pano_id: near.id,
      location: { lat: near.p.lat, lng: near.p.lon },
      copyright: near.p.copyright,
    });
  }
  return { fetchImpl, calls };
}

function setup(
  t,
  {
    env = {},
    panos = world(),
    tiles = {},
    clock = { t: Date.UTC(2026, 10, 25, 12) },
    dir = tempDir(t),
  } = {},
) {
  const google = fakeStatic(panos);
  const tileServer = fakeTiles(panos, { clock, ...tiles });
  const warnings = [];
  const db = createIndoorDb({ dir, now: () => clock.t });
  const svc = createIndoorService({
    db,
    resolveApiKey: () => KEY,
    fetchImpl: google.fetchImpl,
    tilesFetchImpl: tileServer.fetchImpl,
    searchNearby: async () => ({ ok: true, places: [] }),
    env,
    now: () => clock.t,
    pacer: async () => {},
    logger: { warn: (...args) => warnings.push(args.join(' ')), log() {} },
  });
  /** The start panorama, as a probe would have kept it. */
  const seed = async (name = 'S') => {
    await svc.status(); // the database loaded, as a probe has it
    const pano = panos[PANO(name)];
    db.putPano({
      panoId: PANO(name),
      placeId: 'place-1',
      name: 'The Museum',
      lat: pano.lat,
      lon: pano.lon,
      date: '2022-03',
      copyright: pano.copyright,
      checkedAt: clock.t,
      foundAt: clock.t,
      method: 'poi',
      kind: 'contributed',
    });
  };
  return { svc, db, google, tiles: tileServer, warnings, clock, dir, seed };
}

test('only the two free URLs are ever built for tile.googleapis.com', async (t) => {
  assert.equal(TILES_ORIGIN, 'https://tile.googleapis.com');
  assert.equal(
    sessionUrl(KEY),
    'https://tile.googleapis.com/v1/createSession?key=server-key-123',
  );
  assert.equal(
    panoMetadataUrl('tok', KEY, PANO('S')),
    `https://tile.googleapis.com/v1/streetview/metadata?session=tok&key=server-key-123&panoId=${PANO('S')}`,
  );
  // The module's source names no other path on that host.
  const source = readFileSync(path.join(HERE, 'links.js'), 'utf8');
  const paths = [...source.matchAll(/'(\/v1\/[^']*)'/g)].map((m) => m[1]);
  assert.deepEqual(paths.sort(), [
    '/v1/createSession',
    '/v1/streetview/metadata',
  ]);
  // A whole walk asks nothing else.
  const { svc, tiles, seed } = setup(t);
  await seed();
  await svc.walk([PANO('S')]);
  await svc.walkIdle();
  assert.ok(tiles.calls.length > 3);
  for (const call of tiles.calls) {
    const u = new URL(call.url);
    assert.equal(u.origin, TILES_ORIGIN);
    assert.ok(
      [SESSION_PATH, PANO_METADATA_PATH].includes(u.pathname),
      u.pathname,
    );
    assert.doesNotMatch(u.pathname, /tiles|thumbnail|panoIds/i);
  }
});

test('a walk keeps the linked indoor panoramas, stops at Google outdoor and past 300 m, and the answer gives links and tours', async (t) => {
  const { svc, db, google, tiles, seed } = setup(t);
  await seed();
  await svc.walk([PANO('S')]);
  await svc.walkIdle();
  // Kept: S, A (contributed), C (Google, not outdoor), F (contributed, via A).
  assert.deepEqual(
    db
      .allPanos()
      .map((p) => p.panoId)
      .sort(),
    [PANO('A'), PANO('C'), PANO('F'), PANO('S')],
  );
  assert.equal(db.isOutdoor(PANO('B')), true, 'B ends the walk');
  assert.equal(db.getPano(PANO('E')), null, 'nothing beyond Google outdoor');
  assert.equal(db.getPano(PANO('D')), null, 'D is 400 m away');
  assert.equal(db.getPano(PANO('C')).kind, 'indoor');
  assert.equal(db.getPano(PANO('A')).method, 'link');
  assert.equal(db.getPano(PANO('A')).placeId, 'place-1');
  // Only C (Google's copyright) needed the Static outdoor test.
  assert.deepEqual(
    google.calls.map((c) => c.source),
    ['outdoor', 'outdoor'],
    'C and B',
  );
  // One links call a panorama asked: S, A, C, B, F, D.
  assert.equal(
    tiles.calls.filter((c) => c.url.includes('/streetview/metadata')).length,
    6,
  );
  assert.equal(tiles.sessions(), 1);
  const answer = await svc.hitsNear({ ...BALTIMORE, radiusKm: 1 });
  const byId = Object.fromEntries(answer.hits.map((hit) => [hit.panoId, hit]));
  assert.equal(byId[PANO('S')].links, 2, 'A and C (B is not kept)');
  assert.equal(byId[PANO('A')].links, 2, 'S and F');
  assert.equal(byId[PANO('C')].links, 1);
  assert.equal(byId[PANO('F')].links, 1);
  assert.equal(byId[PANO('A')].method, 'link');
  assert.ok(
    Object.values(byId).every((hit) => hit.tour === PANO('A')),
    'the smallest id names the tour',
  );
  assert.deepEqual(answer.tours, [
    {
      id: PANO('A'),
      count: 4,
      panos: [PANO('A'), PANO('C'), PANO('F'), PANO('S')],
      edges: [
        [PANO('A'), PANO('F')],
        [PANO('A'), PANO('S')],
        [PANO('C'), PANO('S')],
      ],
    },
  ]);
  const status = await svc.status();
  assert.equal(status.linksUsedToday, 6);
  assert.equal(status.linksDailyCap, 3000);
  assert.equal(status.linksRemainingToday, 2994);
  // A single photo: links 0, no tour.
  const lone = setup(t, {
    panos: { [PANO('S')]: { ...BALTIMORE, copyright: '© X', links: [] } },
  });
  await lone.seed();
  await lone.svc.walk([PANO('S')]);
  await lone.svc.walkIdle();
  const single = await lone.svc.hitsNear({ ...BALTIMORE, radiusKm: 1 });
  assert.equal(single.hits[0].links, 0);
  assert.equal(single.hits[0].tour, null);
  assert.deepEqual(single.tours, []);
});

test('the daily links cap stops the walk; another day it goes on', async (t) => {
  const clock = { t: Date.UTC(2026, 10, 25, 12) };
  const { svc, db, seed } = setup(t, {
    clock,
    env: { STREETVIEW_INDOOR_LINKS_DAILY_CAP: '2' },
  });
  await seed();
  await svc.walk([PANO('S')]);
  await svc.walkIdle();
  assert.equal(db.usage().links, 2);
  assert.deepEqual(
    db
      .allPanos()
      .map((p) => p.panoId)
      .sort(),
    [PANO('A'), PANO('S')],
  );
  const status = await svc.status();
  assert.equal(status.linksRemainingToday, 0);
  assert.equal(status.links.state, 'cap');
  clock.t += DAY;
  await svc.walk([PANO('A')]);
  await svc.walkIdle();
  assert.equal(db.usage().links, 2, 'a new day, two more');
  assert.ok(db.allPanos().length > 2);
});

test('a refused session leaves links unknown, never none, and nothing about the key or token is logged', async (t) => {
  const { svc, seed, warnings, tiles, db } = setup(t, {
    tiles: { sessionStatus: 403 },
  });
  await seed();
  await svc.walk([PANO('S')]);
  await svc.walkIdle();
  assert.equal(tiles.calls.length, 1, 'createSession, then nothing');
  const answer = await svc.hitsNear({ ...BALTIMORE, radiusKm: 1 });
  assert.equal(answer.hits.length, 1);
  assert.equal(answer.hits[0].links, null);
  assert.equal(answer.hits[0].tour, null);
  assert.deepEqual(answer.tours, []);
  const status = await svc.status();
  assert.deepEqual(status.links, { state: 'held', reason: 'refused' });
  assert.ok(warnings.length >= 1);
  for (const text of [
    ...warnings,
    JSON.stringify(status),
    JSON.stringify(answer),
  ]) {
    assert.doesNotMatch(text, new RegExp(KEY));
    assert.doesNotMatch(text, /session-\d|API key not valid/);
  }
  assert.equal(db.usage().links, 1);
  assert.ok(LINKS_RETRY_MS >= 60_000);
});

test('the session token is kept on disk with its expiry, reused, and renewed before it runs out', async (t) => {
  const clock = { t: Date.UTC(2026, 10, 25, 12) };
  const dir = tempDir(t);
  const expirySec = Math.floor((clock.t + 2 * 3_600_000) / 1000);
  const first = setup(t, { clock, dir, tiles: { expirySec } });
  await first.seed();
  await first.svc.walk([PANO('S')]);
  await first.svc.walkIdle();
  assert.equal(first.tiles.sessions(), 1);
  const stored = JSON.parse(
    readFileSync(path.join(dir, 'session.json'), 'utf8'),
  );
  assert.equal(stored.session, 'session-1');
  assert.equal(stored.expiry, expirySec * 1000);
  assert.doesNotMatch(JSON.stringify(stored), new RegExp(KEY));
  // A new process reads it back and needs no new session.
  // (Its walk asks D again: what was passed over is remembered per process.)
  const second = setup(t, { clock, dir, tiles: { expirySec } });
  await second.svc.walk([PANO('S')]);
  await second.svc.walkIdle();
  assert.equal(second.tiles.calls.length, 1, 'D, with the stored token');
  assert.equal(second.tiles.sessions(), 0);
  // Close to its expiry, a new one is made first.
  clock.t = expirySec * 1000 - 10 * 60_000;
  const third = setup(t, {
    clock,
    dir,
    tiles: { expirySec: expirySec + 86_400 },
  });
  await third.svc.walk([PANO('S')]);
  await third.svc.walkIdle();
  assert.equal(third.tiles.sessions(), 1);
  assert.equal(
    JSON.parse(readFileSync(path.join(dir, 'session.json'), 'utf8')).session,
    'session-1',
  );
  assert.equal(third.tiles.calls.length, 2, 'createSession, then D');
});

test('links are refreshed with the 25-day re-check and dropped with the panorama', async (t) => {
  const clock = { t: Date.UTC(2026, 10, 25, 12) };
  const { svc, db, seed } = setup(t, { clock });
  await seed();
  await svc.walk([PANO('S')]);
  await svc.walkIdle();
  const linksAt = db.getPano(PANO('S')).linksAt;
  clock.t += 26 * DAY;
  const sweep = await svc.sweep();
  await svc.walkIdle();
  assert.equal(sweep.refreshed, 4);
  assert.equal(sweep.linksRefreshed, 4);
  assert.ok(db.getPano(PANO('S')).linksAt > linksAt);
  // Past 30 days unchecked, the panorama and its links go.
  clock.t += 31 * DAY;
  db.expire();
  assert.equal(db.allPanos().length, 0);
  const answer = await svc.hitsNear({ ...BALTIMORE, radiusKm: 1 });
  assert.deepEqual(answer, {
    hits: [],
    tours: [],
    unprobedCells: answer.unprobedCells,
  });
});

test('a parsed answer keeps valid links only; a tour stops at 80 panoramas', async (t) => {
  assert.deepEqual(
    parsePanoMetadata({
      panoId: PANO('S'),
      lat: 1,
      lng: 2,
      copyright: '© X',
      links: [
        { panoId: PANO('A'), heading: 10 },
        { panoId: 'bad id' },
        { panoId: PANO('S') },
        { panoId: PANO('A') },
      ],
    }).links,
    [{ panoId: PANO('A'), heading: 10 }],
  );
  assert.deepEqual(
    parsePanoMetadata({ panoId: PANO('S'), lat: 1, lng: 2 }).links,
    [],
  );
  assert.equal(parsePanoMetadata({ panoId: 'x', lat: 1, lng: 2 }), null);
  // A corridor of 100 contributed panoramas, 2 m apart.
  const panos = {};
  for (let i = 0; i < 100; i++)
    panos[PANO(`P${String(i).padStart(3, '0')}`)] = {
      ...offset(BALTIMORE, i * 2),
      copyright: '© A Photographer',
      links: [
        i > 0 ? `P${String(i - 1).padStart(3, '0')}` : null,
        i < 99 ? `P${String(i + 1).padStart(3, '0')}` : null,
      ].filter(Boolean),
    };
  const { svc, db, seed } = setup(t, { panos });
  await seed('P000');
  await svc.walk([PANO('P000')]);
  await svc.walkIdle();
  assert.equal(db.allPanos().length, TOUR_MAX_PANOS);
});

test('a probe walks its hits in the background; its answer and the next carry links and tours', async (t) => {
  const panos = world();
  const google = fakeStatic(panos);
  const clock = { t: Date.UTC(2026, 10, 25, 12) };
  const tileServer = fakeTiles(panos, { clock });
  const db = createIndoorDb({ dir: tempDir(t), now: () => clock.t });
  const svc = createIndoorService({
    db,
    resolveApiKey: () => KEY,
    fetchImpl: google.fetchImpl,
    tilesFetchImpl: tileServer.fetchImpl,
    searchNearby: async () => ({
      ok: true,
      places: [
        {
          id: 'place-1',
          name: 'The Museum',
          ...{ latitude: BALTIMORE.lat, longitude: BALTIMORE.lon },
        },
      ],
    }),
    env: {},
    now: () => clock.t,
    pacer: async () => {},
    logger: { warn() {}, log() {} },
  });
  const probed = await svc.probe({ ...BALTIMORE, radiusKm: 0.2 });
  assert.equal(probed.ok, true);
  assert.deepEqual(
    probed.newHits.map((hit) => hit.panoId),
    [PANO('S')],
  );
  // Answered before the walk: links unknown, no tour yet.
  assert.equal(probed.hits[0].links, null);
  assert.deepEqual(probed.tours, []);
  await svc.walkIdle();
  const later = await svc.hitsNear({ ...BALTIMORE, radiusKm: 0.2 });
  assert.equal(later.tours.length, 1);
  assert.equal(later.tours[0].count, 4);
  assert.equal(later.hits.find((hit) => hit.panoId === PANO('S')).links, 2);
});
