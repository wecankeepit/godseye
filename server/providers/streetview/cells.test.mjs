// Personal fork: what a Street View indoor probe remembers of its searches,
// so a revisit within 30 days costs no Places search.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { cellsInCircle, createIndoorDb } from './db.js';
import {
  PLACES_RETRY_MS,
  POI_TYPE_GROUPS,
  createIndoorService,
  placesFailureClass,
} from './indoor.js';

const DAY = 86_400_000;
const CENTRE = { lat: 39.2965, lon: -76.6155 };

/**
 * Google's "Place types" page for Places API (New)
 * (developers.google.com/maps/documentation/places/web-service/place-types),
 * read 2026-11-25; the page shows no "Last updated" date. Table B types may
 * appear in answers but "may NOT be used as part of a request".
 */
const TABLE_B = Object.freeze([
  'administrative_area_level_3',
  'administrative_area_level_4',
  'administrative_area_level_5',
  'administrative_area_level_6',
  'administrative_area_level_7',
  'archipelago',
  'colloquial_area',
  'continent',
  'establishment',
  'finance',
  'food',
  'general_contractor',
  'geocode',
  'health',
  'intersection',
  'landmark',
  'natural_feature',
  'neighborhood',
  'place_of_worship',
  'plus_code',
  'point_of_interest',
  'political',
  'postal_code_prefix',
  'postal_code_suffix',
  'postal_town',
  'premise',
  'route',
  'street_address',
  'sublocality',
  'sublocality_level_1',
  'sublocality_level_2',
  'sublocality_level_3',
  'sublocality_level_4',
  'sublocality_level_5',
  'subpremise',
  'town_square',
]);
/** The same page's Table A "Places of Worship". */
const WORSHIP = Object.freeze([
  'buddhist_temple',
  'church',
  'hindu_temple',
  'mosque',
  'shinto_shrine',
  'synagogue',
]);

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gev-cells-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const json = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

/** Static metadata that finds nothing: each target costs one request. */
function emptyStatic() {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url) => {
      calls.push(Object.fromEntries(new URL(url).searchParams));
      return json(200, { status: 'ZERO_RESULTS' });
    },
  };
}

/**
 * Places nearby search: each group answers its own places, or refuses the
 * way Google does when a type in it is not taken (400).
 */
function fakePlaces({ refuse = null } = {}) {
  const calls = [];
  const near = (i) => ({
    id: `place-${i}`,
    name: `Place ${i}`,
    latitude: CENTRE.lat + i * 0.0004,
    longitude: CENTRE.lon,
  });
  async function searchNearby({ includedTypes }) {
    calls.push(includedTypes);
    const group = POI_TYPE_GROUPS.findIndex((g) =>
      g.includes(includedTypes[0]),
    );
    if (refuse && refuse(group, includedTypes))
      return {
        ok: false,
        status: 400,
        places: [],
        error: 'Unsupported types: x.',
      };
    return {
      ok: true,
      status: 200,
      places: [near(group * 3), near(group * 3 + 1), near(group * 3 + 2)],
    };
  }
  return { searchNearby, calls };
}

function setup(
  t,
  {
    places = fakePlaces(),
    env = {},
    clock = { t: Date.UTC(2026, 10, 25, 19) },
    dir = tempDir(t),
  } = {},
) {
  const google = emptyStatic();
  const warnings = [];
  const db = createIndoorDb({ dir, now: () => clock.t });
  const svc = createIndoorService({
    db,
    resolveApiKey: () => 'server-key',
    fetchImpl: google.fetchImpl,
    searchNearby: places.searchNearby,
    env: { STREETVIEW_INDOOR_LINKS: '0', ...env },
    now: () => clock.t,
    pacer: async () => {},
    logger: { warn: (...args) => warnings.push(args.join(' ')), log() {} },
  });
  return { svc, db, google, places, clock, warnings, dir };
}

const unprobed = (db, radiusM = 500) =>
  db.unprobedCells(cellsInCircle(CENTRE.lat, CENTRE.lon, radiusM)).length;

test('every type group uses only Table A types; the places of worship by their own types', () => {
  for (const group of POI_TYPE_GROUPS)
    for (const type of group) assert.ok(!TABLE_B.includes(type), type);
  const asked = new Set(POI_TYPE_GROUPS.flat());
  for (const type of WORSHIP) assert.ok(asked.has(type), type);
  for (const group of POI_TYPE_GROUPS) assert.ok(group.length <= 50);
});

test('a completed probe marks its cells; a revisit within 30 days costs no Places search', async (t) => {
  const { svc, db, places, clock } = setup(t);
  const first = await svc.probe({ ...CENTRE, radiusKm: 0.5 });
  assert.equal(first.incomplete, false);
  assert.equal(places.calls.length, 2);
  assert.equal(unprobed(db), 0);
  assert.equal(db.counts().targets, 0, 'every target checked');
  clock.t += 20 * DAY;
  const again = await svc.probe({ ...CENTRE, radiusKm: 0.5 });
  assert.equal(again.skipped, true);
  assert.equal(places.calls.length, 2, 'no Places search on the revisit');
  assert.equal(
    (await svc.hitsNear({ ...CENTRE, radiusKm: 0.5 })).unprobedCells,
    0,
  );
  clock.t += 11 * DAY;
  await svc.probe({ ...CENTRE, radiusKm: 0.5 });
  assert.equal(places.calls.length, 4, 'searched again after 30 days');
});

test('a refused group is retried alone after its hold; the group that worked is not paid again', async (t) => {
  let refuse = true;
  const places = fakePlaces({ refuse: (group) => refuse && group === 1 });
  const { svc, db, clock, warnings } = setup(t, { places });
  const first = await svc.probe({ ...CENTRE, radiusKm: 0.5 });
  assert.equal(first.incomplete, true);
  assert.equal(places.calls.length, 2);
  assert.equal(first.targets.poi, 3, 'group 1 found its three');
  assert.deepEqual(first.requests, {
    metadata: 3,
    places: 1,
    placesRefused: 1,
  });
  assert.match(first.notes.join(' '), /refused \(bad_request, group 2\)/);
  assert.ok(unprobed(db) > 0, 'not searched by every group yet');
  const status = await svc.status();
  assert.deepEqual(
    { ...status.placesFailure, at: undefined },
    { class: 'bad_request', group: 2, at: undefined },
  );
  assert.equal(status.placesUsedToday, 1, 'only the search Google answered');
  assert.equal(status.placesRefusedToday, 1);
  assert.equal(warnings.length, 1);
  assert.match(
    warnings[0],
    /^\[StreetView:indoor\] Places search refused \(bad_request, group 2\); no group 2 Places searches for 10 min$/,
  );
  assert.doesNotMatch(
    warnings[0] + JSON.stringify(status),
    /Unsupported types/,
  );
  // During the hold: nothing asked, no second warning.
  const held = await svc.probe({ ...CENTRE, radiusKm: 0.5 });
  assert.equal(places.calls.length, 2);
  assert.match(held.notes.join(' '), /group 2 paused/);
  assert.equal(warnings.length, 1);
  // After it: group 2 alone.
  refuse = false;
  clock.t += PLACES_RETRY_MS + 1;
  const later = await svc.probe({ ...CENTRE, radiusKm: 0.5 });
  assert.equal(places.calls.length, 3);
  assert.ok(POI_TYPE_GROUPS[1].includes(places.calls[2][0]));
  assert.equal(later.incomplete, false);
  assert.equal(unprobed(db), 0);
  assert.equal(placesFailureClass({ status: 403 }), 'denied');
  assert.equal(placesFailureClass({ status: 429 }), 'quota');
  assert.equal(placesFailureClass({ status: 503 }), 'unreachable');
  assert.equal(placesFailureClass(null, true), 'unreachable');
});

test('a probe cut short after its searches resumes from the stored targets, with no Places search', async (t) => {
  const clock = { t: Date.UTC(2026, 10, 25, 19) };
  const { svc, db, google, places } = setup(t, {
    clock,
    env: { STREETVIEW_INDOOR_DAILY_CAP: '2' },
  });
  const first = await svc.probe({ ...CENTRE, radiusKm: 0.5 });
  assert.equal(first.stopped, 'cap');
  assert.equal(first.incomplete, true);
  assert.equal(places.calls.length, 2);
  assert.equal(unprobed(db), 0, 'the searches completed: the area is searched');
  assert.equal(db.counts().targets, 4, 'six found, two checked');
  // The next day the rest is checked, and Places is not asked again.
  clock.t += DAY;
  const next = await svc.probe({ ...CENTRE, radiusKm: 0.5 });
  assert.equal(next.targets.resumed, 2);
  assert.equal(places.calls.length, 2);
  assert.equal(google.calls.length, 4);
  // An abort (the layer switched off) leaves the rest stored too.
  clock.t += DAY;
  const controller = new AbortController();
  controller.abort();
  const aborted = await svc.probe(
    { ...CENTRE, radiusKm: 0.5 },
    { signal: controller.signal },
  );
  assert.equal(aborted.stopped, 'aborted');
  assert.equal(db.counts().targets, 2);
  assert.equal(places.calls.length, 2);
});

test('the sweep checks stored targets a probe left', async (t) => {
  const clock = { t: Date.UTC(2026, 10, 25, 19) };
  const { svc, db, google } = setup(t, {
    clock,
    env: { STREETVIEW_INDOOR_DAILY_CAP: '1' },
  });
  await svc.probe({ ...CENTRE, radiusKm: 0.5 });
  assert.equal(db.counts().targets, 5);
  clock.t += DAY;
  const sweep = await svc.sweep();
  assert.equal(sweep.resumed, 1, 'as far as the cap allows');
  assert.equal(sweep.stopped, 'cap');
  assert.equal(db.counts().targets, 4);
  assert.equal(google.calls.length, 2);
});

test('cells and targets survive a restart; a cells.json from before groups reads as searched', async (t) => {
  const dir = tempDir(t);
  const clock = { t: Date.UTC(2026, 10, 25, 19) };
  const first = setup(t, {
    dir,
    clock,
    env: { STREETVIEW_INDOOR_DAILY_CAP: '2' },
  });
  await first.svc.probe({ ...CENTRE, radiusKm: 0.5 });
  const reloaded = createIndoorDb({ dir, now: () => clock.t });
  await reloaded.load();
  assert.equal(reloaded.counts().targets, 4);
  assert.equal(
    reloaded.unprobedCells(cellsInCircle(CENTRE.lat, CENTRE.lon, 500)).length,
    0,
  );
  // An old file: {key, probedAt} rows.
  const old = path.join(tempDir(t), 'old');
  mkdirSync(old);
  const keys = cellsInCircle(CENTRE.lat, CENTRE.lon, 300);
  writeFileSync(
    path.join(old, 'cells.json'),
    JSON.stringify({
      version: 1,
      cells: keys.map((key) => ({ key, probedAt: clock.t - DAY })),
    }),
  );
  const legacy = createIndoorDb({ dir: old, now: () => clock.t });
  await legacy.load();
  assert.equal(legacy.unprobedCells(keys, ['g0', 'g1', 'grid']).length, 0);
});
