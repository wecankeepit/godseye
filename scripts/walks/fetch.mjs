// Personal fork: the Walking Tours layer's fetch (docs/WALKING-TOURS-
// PLAN.md, "Build (phase 1)"): walking route relations from the local
// Overpass, ids first, then each relation with its members' geometry in
// small batches by id, one request at a time with a pause between. Not part
// of upstream God's Eye View.
//
// raw/ holds:
//   ids.json        the relation ids of the last listing, and its scope
//   batches/*.json.gz  fetched relations, compacted (compactRelation)
//   index.json      id → [batch file, fingerprint] for every relation kept,
//   index.log       the batches since index.json was last written, a line
//                   each ([file, [[id, fingerprint], …]]); readIndex folds
//                   it in, and the fetch rewrites index.json every
//                   INDEX_EVERY batches and at its end
// A stopped fetch resumes: what is in index.json is not asked again. A
// later fetch asks only for ids new to the listing; with `check` it also
// lists every kept relation's tags and members (no geometry) and fetches
// again those whose fingerprint changed. The clone keeps no versions, so
// a way moved inside an unchanged relation is not seen.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * Walking routes, and the super-routes made of them (type=superroute: the
 * Rheinsteig, the London LOOP, the Coast to Coast Walk), kept as one route
 * with its parts.
 */
export const ROUTE_FILTER =
  '[type~"^(route|superroute)$"][route~"^(hiking|foot|walking)$"]';
export const DEFAULT_BATCH = 50;
export const DEFAULT_PAUSE_MS = 300;
/** An answer larger than this is cut short and its batch halved. */
export const MAX_ANSWER_BYTES = 150 * 1024 * 1024;
const CHECK_BATCH = 1000;
/** index.json is rewritten every this many batches (index.log meanwhile). */
const INDEX_EVERY = 50;
/** Memory relief (relieveMemory) is tried under this much free memory… */
export const RELIEVE_BELOW_BYTES = 2.6 * 1024 ** 3;
/** …at most this often, and memory is measured again this long after. */
export const RELIEVE_EVERY_MS = 60 * 1000;
export const RELIEVE_WAIT_MS = 30 * 1000;
/** Falling under the floor, relief at once if the last was this long ago. */
export const PAUSE_RELIEVE_AFTER_MS = 30 * 1000;
/**
 * Relief every this many batches whatever the reading and however recent
 * the last (the VM's cache grows by about 2 GB a minute at full pace, so
 * it is bounded by count, not by time); memory is read again at once.
 */
export const RELIEVE_EVERY_BATCHES = 10;
/** Any reading under this and the fetch exits at once (no pause). */
export const HARD_FLOOR_BYTES = 1.5 * 1024 ** 3;
/** A line with the time, free memory and the VM's size every this many. */
const CURVE_EVERY = 20;
/**
 * Under minFreeBytes the fetch asks nothing: it measures every WAIT_STEP_MS
 * (trying relief when its limit allows) until RESUME_BYTES are free, and
 * gives up after WAIT_LIMIT_MS under the floor without a break.
 */
export const RESUME_BYTES = 2.6 * 1024 ** 3;
export const WAIT_STEP_MS = 30 * 1000;
export const WAIT_LIMIT_MS = 30 * 60 * 1000;

/** A box s,w,n,e from text, or null. */
export function parseBox(text) {
  if (!text) return null;
  const parts = String(text).split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)))
    throw new Error('a box is south,west,north,east');
  const [south, west, north, east] = parts;
  if (!(south < north && Math.abs(south) <= 90 && Math.abs(north) <= 90))
    throw new Error('a box is south,west,north,east');
  return { south, west, north, east };
}

const scopeOf = (box) =>
  box ? `(${box.south},${box.west},${box.north},${box.east})` : '';

/** The query listing walking route relation ids (worldwide, or in a box). */
export const idsQuery = (box) =>
  `[out:json][timeout:600];rel${scopeOf(box)}${ROUTE_FILTER};out ids;`;
/** The query of some relations with their members' geometry. */
export const geometryQuery = (ids) =>
  `[out:json][timeout:600];rel(id:${ids.join(',')});out geom;`;
/** The query of some relations' tags and members, no geometry. */
export const bodyQuery = (ids) =>
  `[out:json][timeout:600];rel(id:${ids.join(',')});out body;`;

/**
 * A relation's fingerprint: its tags and members (type, ref, role), so a
 * later listing tells a changed relation from an unchanged one.
 */
export function fingerprint(element) {
  const tags = Object.entries(element.tags || {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const members = (element.members || []).map(
    (m) => `${m.type[0]}${m.ref}:${m.role || ''}`,
  );
  return crypto
    .createHash('sha1')
    .update(JSON.stringify([tags, members]))
    .digest('hex')
    .slice(0, 12);
}

/**
 * A relation from `out geom` as kept: its tags, its members (t: w, n or
 * r), its ways' points and its nodes' positions in 1e-6 degrees
 * ([lon, lat, …]), each way once.
 */
export function compactRelation(element) {
  const ways = {};
  const nodes = {};
  const members = [];
  for (const member of element.members || []) {
    const t = member.type[0];
    members.push([t, member.ref, member.role || '']);
    if (t === 'w' && !ways[member.ref] && Array.isArray(member.geometry)) {
      const points = [];
      for (const point of member.geometry)
        if (point && Number.isFinite(point.lon) && Number.isFinite(point.lat))
          points.push(Math.round(point.lon * 1e6), Math.round(point.lat * 1e6));
      if (points.length >= 4) ways[member.ref] = points;
    } else if (
      t === 'n' &&
      Number.isFinite(member.lon) &&
      Number.isFinite(member.lat)
    )
      nodes[member.ref] = [
        Math.round(member.lon * 1e6),
        Math.round(member.lat * 1e6),
      ];
  }
  return {
    id: element.id,
    tags: element.tags || {},
    members,
    ways,
    nodes,
    fingerprint: fingerprint(element),
  };
}

/**
 * Ask the Overpass one query (POST), reading at most `maxBytes`.
 * @returns {Promise<{status: number, json?: object, bytes: number, tooLarge?: boolean, error?: string}>}
 */
export async function askOverpass(
  query,
  { url, fetchImpl = fetch, maxBytes = MAX_ANSWER_BYTES, timeoutMs = 900_000 },
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `data=${encodeURIComponent(query)}`,
      signal: controller.signal,
    });
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        controller.abort();
        return { status: response.status, bytes, tooLarge: true };
      }
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString(
      'utf8',
    );
    if (!response.ok)
      return { status: response.status, bytes, error: text.slice(0, 300) };
    const json = JSON.parse(text);
    if (json.remark && /error/i.test(json.remark))
      return { status: 500, bytes, error: String(json.remark).slice(0, 300) };
    return { status: 200, json, bytes };
  } catch (error) {
    return {
      status: 0,
      bytes: 0,
      error: String(error?.message || error).slice(0, 300),
    };
  } finally {
    clearTimeout(timer);
  }
}

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};
function writeAtomic(file, data) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, data);
  fs.renameSync(temporary, file);
}

/**
 * The kept relations' index: index.json with index.log's batches folded in.
 * @returns {Record<string, [string, string]>}
 */
export function readIndex(rawDir) {
  const index = readJson(path.join(rawDir, 'index.json'), {});
  let log = '';
  try {
    log = fs.readFileSync(path.join(rawDir, 'index.log'), 'utf8');
  } catch {
    /* none */
  }
  for (const line of log.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // A line cut short by a stop: its batch is fetched again.
    }
    const [file, pairs] = entry;
    for (const [id, print] of pairs) index[id] = [file, print];
  }
  return index;
}

/** Every kept relation of a batch file. */
export function readBatch(file) {
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
}

/**
 * Fetch: list the ids, then ask for every id not kept yet (and, with
 * `check`, every kept one whose tags or members changed).
 * @param {{rawDir: string, url: string, box?: object|null, batch?: number,
 *   pauseMs?: number, maxBatches?: number, check?: boolean,
 *   freeMemory?: () => number, minFreeBytes?: number,
 *   relieveMemory?: () => Promise<void>, relieveBelowBytes?: number,
 *   now?: () => number, fetchImpl?: Function, sleep?: Function,
 *   log?: Function}} options `relieveMemory`: what frees memory when it
 *   runs low (the fetcher's: dropping the Overpass VM's file cache), tried
 *   under relieveBelowBytes at most every RELIEVE_EVERY_MS (falling under
 *   minFreeBytes, at once if the last was PAUSE_RELIEVE_AFTER_MS ago), and
 *   every RELIEVE_EVERY_BATCHES batches whatever the reading; memory is
 *   measured again RELIEVE_WAIT_MS after (a routine one, at once). Under
 *   minFreeBytes nothing is asked until RESUME_BYTES are free (see room()
 *   below); any reading under hardFloorBytes ends the fetch at once
 *   (stopped: 'hard'). `vmMemory`: the VM's working set in bytes (or null),
 *   logged every CURVE_EVERY batches with the time and free memory.
 */
export async function fetchWalks({
  rawDir,
  url,
  box = null,
  batch = DEFAULT_BATCH,
  pauseMs = DEFAULT_PAUSE_MS,
  maxBatches = Infinity,
  check = false,
  freeMemory = null,
  minFreeBytes = 2 * 1024 ** 3,
  relieveMemory = null,
  relieveBelowBytes = RELIEVE_BELOW_BYTES,
  hardFloorBytes = HARD_FLOOR_BYTES,
  vmMemory = null,
  now = () => Date.now(),
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = () => {},
}) {
  const batchesDir = path.join(rawDir, 'batches');
  fs.mkdirSync(batchesDir, { recursive: true });
  const indexFile = path.join(rawDir, 'index.json');
  const logFile = path.join(rawDir, 'index.log');
  const index = readIndex(rawDir);
  const saveIndex = () => {
    writeAtomic(indexFile, JSON.stringify(index));
    fs.rmSync(logFile, { force: true });
  };
  saveIndex();
  const stats = {
    requests: 0,
    bytes: 0,
    batches: 0,
    relations: 0,
    halved: 0,
    drops: [],
    waits: [],
  };
  let lastRelief = -Infinity;
  const gb = (bytes) => Math.round((bytes / 1024 ** 3) * 100) / 100;
  const started = Date.now();
  /** The first reading under hardFloorBytes, if any. */
  let hardReading = null;
  /** Free memory, every reading checked against the hard floor. */
  const read = () => {
    const free = freeMemory();
    if (free < hardFloorBytes && hardReading === null) hardReading = free;
    return free;
  };

  /**
   * Relief, logged: under relieveBelowBytes when the last was at least
   * `gap` ago (`routine`: whatever the reading or the time). True when it
   * ran (memory is then measured RELIEVE_WAIT_MS after; a routine one at
   * once).
   */
  async function relieve({ gap = RELIEVE_EVERY_MS, routine = false } = {}) {
    if (!freeMemory || !relieveMemory) return false;
    if (!routine && read() >= relieveBelowBytes) return false;
    if (!routine && now() - lastRelief < gap) return false;
    lastRelief = now();
    const before = read();
    try {
      await relieveMemory();
    } catch (error) {
      log(`walks: memory relief failed: ${error?.message || error}`);
    }
    if (!routine) await sleep(RELIEVE_WAIT_MS);
    const after = read();
    const force = routine;
    stats.drops.push({
      at: new Date().toISOString(),
      beforeGB: gb(before),
      afterGB: gb(after),
      ...(force ? { routine: true } : {}),
    });
    log(
      `walks: memory relief${force ? ' (routine)' : ''}: ${gb(before)} GB free before, ${gb(after)} GB after`,
    );
    return true;
  }

  /**
   * Room for a request: relief under relieveBelowBytes (under the floor,
   * at once if the last was PAUSE_RELIEVE_AFTER_MS ago); under the floor
   * still, ask nothing and wait, measuring every WAIT_STEP_MS (relief
   * every RELIEVE_EVERY_MS meanwhile), until RESUME_BYTES are free.
   * 'memory' after WAIT_LIMIT_MS under the floor without a break (a reading
   * at or over it starts the count again); 'hard' as soon as any reading
   * was under hardFloorBytes; else 'ok'.
   */
  async function room() {
    if (!freeMemory) return 'ok';
    const hard = () => {
      if (hardReading === null) return false;
      log(
        `walks: stopped: ${gb(hardReading)} GB free, under the hard floor of ${gb(hardFloorBytes)} GB`,
      );
      return true;
    };
    if (hard()) return 'hard';
    const start = now();
    const reading = read();
    if (hard()) return 'hard';
    if (reading < relieveBelowBytes)
      await relieve({
        gap: reading < minFreeBytes ? PAUSE_RELIEVE_AFTER_MS : RELIEVE_EVERY_MS,
      });
    if (hard()) return 'hard';
    const afterRelief = read();
    if (hard()) return 'hard';
    if (afterRelief >= minFreeBytes) return 'ok';
    let underSince = start;
    let lowest = Math.min(reading, afterRelief);
    let resumed = false;
    while (now() - underSince < WAIT_LIMIT_MS) {
      // A relief is measured WAIT_STEP_MS (RELIEVE_WAIT_MS) after it.
      if (!(await relieve())) await sleep(WAIT_STEP_MS);
      const free = read();
      lowest = Math.min(lowest, free);
      if (hardReading !== null) break;
      if (free >= RESUME_BYTES) {
        resumed = true;
        break;
      }
      if (free >= minFreeBytes) underSince = now();
    }
    stats.waits.push({
      start: new Date(start).toISOString(),
      end: new Date(now()).toISOString(),
      lowestGB: gb(lowest),
    });
    log(
      `walks: waited ${Math.round((now() - start) / 1000)} s for memory (lowest ${gb(lowest)} GB free)${resumed ? '' : ': giving up'}`,
    );
    if (hard()) return 'hard';
    if (!resumed)
      log(
        `walks: stopped: ${(freeMemory() / 1024 ** 3).toFixed(1)} GB free, under ${(minFreeBytes / 1024 ** 3).toFixed(1)} GB for ${WAIT_LIMIT_MS / 60000} minutes`,
      );
    return resumed ? 'ok' : 'memory';
  }

  /** One line of the memory curve: time, batch, free memory, the VM. */
  async function curveLine(at, total) {
    let vm = null;
    try {
      vm = vmMemory ? await vmMemory() : null;
    } catch {
      /* not known */
    }
    const free = freeMemory ? read() : null;
    log(
      `walks: ${new Date(now()).toISOString()} batch ${stats.batches}, ${at} of ${total} relations, free ${free === null ? '?' : gb(free)} GB, vmmem ${vm === null ? '?' : gb(vm)} GB, ${(stats.bytes / 1e6).toFixed(0)} MB asked, ${((Date.now() - started) / 1000).toFixed(0)} s`,
    );
  }

  const first = await room();
  if (first !== 'ok') return { ...stats, stopped: first };
  const listing = await askOverpass(idsQuery(box), { url, fetchImpl });
  stats.requests++;
  if (listing.status !== 200)
    throw new Error(
      `the id listing failed: ${listing.status} ${listing.error || ''}`,
    );
  const ids = listing.json.elements
    .filter((e) => e.type === 'relation')
    .map((e) => e.id)
    .sort((a, b) => a - b);
  writeAtomic(
    path.join(rawDir, 'ids.json'),
    JSON.stringify({
      scope: box ? 'box' : 'world',
      box,
      listedAt: new Date().toISOString(),
      osmBase: listing.json.osm3s?.timestamp_osm_base || null,
      ids,
    }),
  );
  log(
    `walks: ${ids.length} relations listed ${box ? 'in the box' : 'worldwide'}`,
  );

  let wanted = ids.filter((id) => !index[id]);
  if (check) {
    const kept = ids.filter((id) => index[id]);
    let changed = 0;
    for (let at = 0; at < kept.length; at += CHECK_BATCH) {
      await sleep(pauseMs);
      const part = kept.slice(at, at + CHECK_BATCH);
      const answer = await askOverpass(bodyQuery(part), { url, fetchImpl });
      stats.requests++;
      if (answer.status !== 200)
        throw new Error(
          `a check failed: ${answer.status} ${answer.error || ''}`,
        );
      for (const element of answer.json.elements)
        if (index[element.id]?.[1] !== fingerprint(element)) {
          wanted.push(element.id);
          changed++;
        }
    }
    log(`walks: ${changed} of ${kept.length} kept relations changed`);
  }
  wanted = [...new Set(wanted)].sort((a, b) => a - b);
  log(`walks: ${wanted.length} relations to fetch`);

  let size = batch;
  let at = 0;
  let batchNumber = fs.readdirSync(batchesDir).length;
  while (at < wanted.length && stats.batches < maxBatches) {
    const state = await room();
    if (state !== 'ok') {
      saveIndex();
      return {
        ...stats,
        stopped: state,
        left: wanted.length - at,
        ids: ids.length,
      };
    }
    if (stats.requests) await sleep(pauseMs);
    const part = wanted.slice(at, at + size);
    const answer = await askOverpass(geometryQuery(part), { url, fetchImpl });
    stats.requests++;
    if (answer.tooLarge && size > 1) {
      size = Math.max(1, Math.floor(size / 2));
      stats.halved++;
      log(
        `walks: an answer passed ${MAX_ANSWER_BYTES / 1024 ** 2} MB; batches of ${size}`,
      );
      continue;
    }
    if (answer.status !== 200)
      throw new Error(
        `a batch failed at id ${part[0]}: ${answer.status} ${answer.error || ''}`,
      );
    const relations = answer.json.elements
      .filter((e) => e.type === 'relation')
      .map(compactRelation);
    const name = `${String(batchNumber++).padStart(6, '0')}.json.gz`;
    writeAtomic(
      path.join(batchesDir, name),
      zlib.gzipSync(JSON.stringify(relations), { level: 6 }),
    );
    for (const relation of relations)
      index[relation.id] = [name, relation.fingerprint];
    // Asked for but not answered (deleted since the listing): not kept.
    fs.appendFileSync(
      logFile,
      `${JSON.stringify([name, relations.map((r) => [r.id, r.fingerprint])])}\n`,
    );
    stats.bytes += answer.bytes;
    stats.batches++;
    if (stats.batches % INDEX_EVERY === 0) saveIndex();
    stats.relations += relations.length;
    at += part.length;
    if (size < batch && answer.bytes < MAX_ANSWER_BYTES / 8)
      size = Math.min(batch, size * 2);
    // The VM's cache cleared every few batches whatever the reading, so it
    // never grows far and a dip someone else causes does not find it full.
    if (stats.batches % RELIEVE_EVERY_BATCHES === 0)
      await relieve({ routine: true });
    if (stats.batches % CURVE_EVERY === 0) await curveLine(at, wanted.length);
  }
  saveIndex();
  return {
    ...stats,
    ids: ids.length,
    left: wanted.length - at,
    seconds: Math.round((Date.now() - started) / 1000),
  };
}
