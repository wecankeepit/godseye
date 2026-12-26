// Personal fork: finds Google Street View indoor imagery and user photospheres.
import {
  PANO_RECHECK_DAYS,
  cellKey,
  cellsInCircle,
  metresBetween,
} from './db.js';
import { createTilesClient } from './links.js';

/**
 * Street View Static API metadata. Metadata requests are free (only images are
 * billed, and this module never asks for one) but share a per-minute quota.
 */
export const METADATA_ENDPOINT =
  'https://maps.googleapis.com/maps/api/streetview/metadata';
/** Search radius for each metadata request, metres. */
export const METADATA_RADIUS_M = 25;
/** A panorama further than this from its target belongs to something else. */
export const MAX_TARGET_DISTANCE_M = 40;
/** At most this many metadata requests per second, across every caller. */
export const METADATA_PER_SECOND = 5;
export const DEFAULT_DAILY_CAP = 3000;
/** Places nearby searches are billed: their own, smaller daily budget. */
export const DEFAULT_PLACES_DAILY_CAP = 200;
export const MAX_POI_TARGETS = 40;
export const GRID_SPACING_M = 40;
export const MAX_GRID_TARGETS = 400;
export const MIN_PROBE_RADIUS_M = 50;
export const MAX_PROBE_RADIUS_M = 2000;
/** After a failed Places search (e.g. its daily quota), skip Places this long. */
export const PLACES_RETRY_MS = 10 * 60_000;
/** After REQUEST_DENIED (API not enabled yet), wait this long before asking again. */
export const DENIED_RETRY_MS = 5 * 60_000;
/** First sweep after startup, then every interval. */
export const SWEEP_DELAY_MS = 30_000;
export const SWEEP_INTERVAL_MS = 12 * 3_600_000;
/**
 * Links (Map Tiles Street View metadata, not billed; links.js): a daily cap of
 * their own, and the bounds of one tour walk from a kept panorama.
 */
export const DEFAULT_LINKS_DAILY_CAP = 3000;
export const TOUR_MAX_PANOS = 80;
export const TOUR_MAX_DISTANCE_M = 300;
/** After Google refuses a session or a links call, ask again after this. */
export const LINKS_RETRY_MS = 10 * 60_000;
/** A panorama's tour is walked again at most this often. */
export const WALK_AGAIN_MS = 86_400_000;
const METADATA_TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;

/**
 * Places (New) types worth probing, in two searches of up to 20 results each:
 * where Business View photographers and visitors shoot interiors. Only Table A
 * types may filter a search (Google's "Place types" page for Places API (New),
 * read 2026-11-25): place_of_worship is Table B, and a group holding it was
 * refused whole ("Unsupported types"), so its cells were never marked
 * searched. The places of worship are asked for by their Table A types.
 */
export const POI_TYPE_GROUPS = Object.freeze([
  Object.freeze([
    'restaurant',
    'cafe',
    'bar',
    'lodging',
    'museum',
    'art_gallery',
    'tourist_attraction',
  ]),
  Object.freeze([
    'store',
    'shopping_mall',
    'train_station',
    'subway_station',
    'transit_station',
    'church',
    'buddhist_temple',
    'hindu_temple',
    'mosque',
    'shinto_shrine',
    'synagogue',
  ]),
]);

/**
 * Whether a metadata copyright line names a contributor rather than Google
 * ("© Google", "© 2024 Google"); a missing line is not evidence.
 */
export function isContributed(copyright) {
  const text = String(copyright || '').trim();
  if (!text) return false;
  return !/^(©|\(c\))?\s*(\d{4}\s*)?Google\b/i.test(text);
}

/** The search group ids cells are marked with (db.js ALL_CELL_GROUPS). */
export const POI_GROUP_IDS = Object.freeze(
  POI_TYPE_GROUPS.map((_, i) => `g${i}`),
);

/**
 * A failed Places search as a class of ours, never Google's text:
 * bad_request (400: a type or field Google does not take), denied (401/403),
 * quota (429), unreachable (no answer, or a server error).
 */
export function placesFailureClass(result, thrown = false) {
  if (thrown) return 'unreachable';
  const status = Number(result?.status);
  if (status === 400) return 'bad_request';
  if (status === 401 || status === 403) return 'denied';
  if (status === 429) return 'quota';
  return 'unreachable';
}

/** Probe stopped early: the API is not configured, a cap was reached, or Google throttled. */
export class IndoorStop extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'IndoorStop';
    this.code = code;
  }
}

function positiveInt(value, fallback) {
  const parsed = Number(String(value ?? '').trim());
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

/** Settings from the environment, read on every use so a .env edit applies. */
export function indoorConfig(env = process.env) {
  const flag = String(env.STREETVIEW_INDOOR_ENABLED ?? '')
    .trim()
    .toLowerCase();
  return {
    enabled: !['0', 'false', 'off', 'no'].includes(flag),
    grid: String(env.STREETVIEW_INDOOR_GRID ?? '').trim() === '1',
    dailyCap: positiveInt(env.STREETVIEW_INDOOR_DAILY_CAP, DEFAULT_DAILY_CAP),
    placesDailyCap: positiveInt(
      env.STREETVIEW_INDOOR_PLACES_DAILY_CAP,
      DEFAULT_PLACES_DAILY_CAP,
    ),
    links: !['0', 'false', 'off', 'no'].includes(
      String(env.STREETVIEW_INDOOR_LINKS ?? '')
        .trim()
        .toLowerCase(),
    ),
    linksDailyCap: positiveInt(
      env.STREETVIEW_INDOOR_LINKS_DAILY_CAP,
      DEFAULT_LINKS_DAILY_CAP,
    ),
  };
}

/** Space calls at least `intervalMs` apart, in the order they ask. */
export function createPacer({
  intervalMs,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  let next = 0;
  return async function wait() {
    const t = now();
    const slot = Math.max(t, next);
    next = slot + intervalMs;
    if (slot > t) await sleep(slot - t);
  };
}

/** Grid points every `spacing` metres inside a circle, widened to fit `max`. */
export function gridTargets({ lat, lon }, radiusM, { spacing, max }) {
  const area = Math.PI * radiusM * radiusM;
  const step = Math.max(spacing, Math.sqrt(area / max));
  const cosLat = Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  const points = [];
  for (let dy = -radiusM; dy <= radiusM; dy += step)
    for (let dx = -radiusM; dx <= radiusM; dx += step) {
      if (Math.hypot(dx, dy) > radiusM) continue;
      points.push({
        lat: lat + dy / 110_540,
        lon: lon + dx / (111_320 * cosLat),
      });
    }
  return points.slice(0, max);
}

/**
 * The probe service over a database (db.js). `fetchImpl` reaches Google;
 * `searchNearby` is the Places nearby helper from places/google.js.
 */
export function createIndoorService({
  db,
  resolveApiKey,
  fetchImpl = (...args) => fetch(...args),
  searchNearby,
  env = process.env,
  now = Date.now,
  sleep,
  logger = console,
  metadataEndpoint = METADATA_ENDPOINT,
  /** Reaches tile.googleapis.com (links.js); the global fetch by default. */
  tilesFetchImpl = (...args) => fetch(...args),
  tiles = null,
  pacer = createPacer({
    intervalMs: Math.ceil(1000 / METADATA_PER_SECOND),
    now,
    ...(sleep ? { sleep } : {}),
  }),
}) {
  let loaded = null;
  let busy = false;
  /** {message, at} after Google answered REQUEST_DENIED. */
  let denied = null;
  let warnedNoKey = false;
  /** No Places searches before this time (ms), after one failed. */
  let placesHoldUntil = 0;
  /** groupId → no search of that group before this time (a bad_request). */
  const groupHoldUntil = new Map();
  /** The last Places failure: {class, at (ISO), group (1-based)}. */
  let placesFailure = null;
  /** The search groups a cell needs before it counts as searched. */
  const requiredGroups = () => [
    ...POI_GROUP_IDS,
    ...(indoorConfig(env).grid ? ['grid'] : []),
  ];
  let sweepTimer = null;
  let sweeping = null;

  const ensureLoaded = () => (loaded ||= db.load().catch(() => {}));
  const apiKey = () => String(resolveApiKey?.() ?? '').trim();
  const tilesClient =
    tiles ||
    createTilesClient({
      dir: db.dir,
      apiKey,
      fetchImpl: tilesFetchImpl,
      now,
    });
  /** {until, reason} after Google refused a session or a links call. */
  let linksHold = null;
  /** Kept panoramas to walk from, and the walk in progress. */
  const walkQueue = new Set();
  let walking = null;
  /** panoId → when its tour was last walked (this process). */
  const walkedAt = new Map();
  /** Linked panoramas left out for distance or a missing answer, today. */
  const passed = new Map();

  function noKey() {
    if (!warnedNoKey) {
      warnedNoKey = true;
      logger.warn?.(
        '[StreetView:indoor] GOOGLE_MAPS_SERVER_API_KEY is not set; indoor probes are off',
      );
    }
  }

  /** Why probing cannot run right now, or null when it can. */
  function blocker() {
    const config = indoorConfig(env);
    if (!config.enabled)
      return { reason: 'disabled', message: 'STREETVIEW_INDOOR_ENABLED=0' };
    if (!apiKey()) {
      noKey();
      return {
        reason: 'no_key',
        message: 'Set GOOGLE_MAPS_SERVER_API_KEY to find indoor views',
      };
    }
    if (denied && now() - denied.at < DENIED_RETRY_MS)
      return {
        reason: 'not_enabled',
        message:
          'Google refused the Street View metadata request — enable "Street View Static API" for the server key',
        detail: denied.message || null,
      };
    return null;
  }

  async function status() {
    await ensureLoaded();
    const config = indoorConfig(env);
    const usage = db.usage();
    const block = blocker();
    return {
      configured: block === null,
      enabled: config.enabled,
      reason: block?.reason ?? null,
      message: block?.message ?? null,
      grid: config.grid,
      dailyCap: config.dailyCap,
      usedToday: usage.metadata,
      remainingToday: Math.max(0, config.dailyCap - usage.metadata),
      placesUsedToday: usage.places,
      placesDailyCap: config.placesDailyCap,
      placesRefusedToday: usage.placesRefused || 0,
      placesFailure,
      busy,
      links: linksStatus(),
      linksDailyCap: config.linksDailyCap,
      linksUsedToday: usage.links || 0,
      linksRemainingToday: Math.max(
        0,
        config.linksDailyCap - (usage.links || 0),
      ),
      counts: db.counts(),
    };
  }

  /** Whether links can be asked now: {state, reason?}. */
  function linksStatus() {
    const config = indoorConfig(env);
    if (!config.enabled || !config.links) return { state: 'off' };
    if (!apiKey()) return { state: 'off', reason: 'no_key' };
    if (linksHold && now() < linksHold.until)
      return { state: 'held', reason: linksHold.reason };
    if ((db.usage().links || 0) >= config.linksDailyCap)
      return { state: 'cap' };
    return { state: walking ? 'walking' : 'ready' };
  }

  /**
   * One panorama's links from the Map Tiles metadata call, paced with the
   * Static metadata and counted against the links cap. null when they cannot
   * be had now (off, cap, refused, unreachable): unknown, never none.
   */
  async function askLinks(panoId, signal) {
    const config = indoorConfig(env);
    if (!config.enabled || !config.links || !apiKey()) return null;
    if (linksHold && now() < linksHold.until) return null;
    if ((db.usage().links || 0) >= config.linksDailyCap) return null;
    await pacer();
    if (signal?.aborted) return null;
    db.countRequest('links');
    const answer = await tilesClient.panorama(panoId, signal);
    if (answer.status === 'OK') return answer.pano;
    if (answer.status === 'NOT_FOUND') return { notFound: true };
    linksHold = {
      until: now() + LINKS_RETRY_MS,
      reason:
        answer.status === 'DENIED'
          ? 'refused'
          : answer.status === 'QUOTA'
            ? 'quota'
            : 'unreachable',
    };
    logger.warn?.(
      `[StreetView:indoor] links unavailable (${linksHold.reason}); trying again in ${LINKS_RETRY_MS / 60_000} min`,
    );
    return null;
  }

  /** Whether the links walk may ask Google now (cap, hold, settings). */
  function canAskLinks() {
    return ['ready', 'walking'].includes(linksStatus().state);
  }

  /**
   * Walk one tour breadth first from a kept panorama: known links cost
   * nothing; an unknown linked panorama is asked once and kept when it is
   * contributed or not Google's outdoor imagery, within TOUR_MAX_DISTANCE_M of
   * the start and TOUR_MAX_PANOS a tour. Google's outdoor imagery ends the
   * walk in its direction.
   */
  async function walkFrom(startId, signal) {
    const start = db.getPano(startId);
    if (!start) return;
    const queue = [startId];
    const seen = new Set([startId]);
    let members = 1;
    const day = new Date(now()).toISOString().slice(0, 10);
    while (queue.length) {
      if (signal?.aborted) return;
      const id = queue.shift();
      const pano = db.getPano(id);
      if (!pano) continue;
      let linkIds = pano.linkIds;
      if (!Array.isArray(linkIds)) {
        if (!canAskLinks()) return;
        const answer = await askLinks(id, signal);
        if (!answer) return;
        if (answer.notFound) continue;
        db.setLinks(
          id,
          answer.links.map((link) => link.panoId),
        );
        linkIds = db.getPano(id)?.linkIds || [];
      }
      for (const linkId of linkIds) {
        if (seen.has(linkId)) continue;
        seen.add(linkId);
        if (db.getPano(linkId)) {
          members++;
          queue.push(linkId);
          continue;
        }
        if (db.isOutdoor(linkId) || passed.get(linkId) === day) continue;
        if (members >= TOUR_MAX_PANOS) continue;
        if (!canAskLinks()) return;
        const linked = await askLinks(linkId, signal);
        if (!linked) return;
        if (
          linked.notFound ||
          metresBetween(start, linked) > TOUR_MAX_DISTANCE_M
        ) {
          passed.set(linkId, day);
          continue;
        }
        const contributed = isContributed(linked.copyright);
        if (!contributed) {
          // The existing test: Google's outdoor imagery is what Static
          // metadata returns for source=outdoor at that spot.
          const outdoor = await metadata(
            { lat: linked.lat, lon: linked.lon, source: 'outdoor' },
            signal,
          );
          if (outdoor.status === 'OK' && outdoor.panoId === linkId) {
            db.markOutdoor(linkId);
            continue;
          }
          if (outdoor.status !== 'OK' && outdoor.status !== 'ZERO_RESULTS') {
            passed.set(linkId, day);
            continue;
          }
        }
        const t = now();
        db.putPano({
          panoId: linkId,
          placeId: start.placeId || null,
          name: start.name || null,
          lat: linked.lat,
          lon: linked.lon,
          date: null,
          copyright: linked.copyright,
          checkedAt: t,
          foundAt: t,
          method: 'link',
          kind: contributed ? 'contributed' : 'indoor',
        });
        db.setLinks(
          linkId,
          linked.links.map((link) => link.panoId),
        );
        members++;
        queue.push(linkId);
      }
    }
  }

  /** Walk the queued tours one after another, in the background. */
  function scheduleWalks(panoIds) {
    if (!indoorConfig(env).links) return null;
    const t = now();
    for (const id of panoIds)
      if (!(t - (walkedAt.get(id) || -Infinity) < WALK_AGAIN_MS))
        walkQueue.add(id);
    if (walking || !walkQueue.size) return walking;
    walking = (async () => {
      try {
        while (walkQueue.size && canAskLinks()) {
          const [id] = walkQueue;
          walkQueue.delete(id);
          walkedAt.set(id, now());
          await walkFrom(id);
        }
      } catch (error) {
        if (!(error instanceof IndoorStop))
          logger.warn?.(
            '[StreetView:indoor] tour walk failed:',
            error?.message || error,
          );
      } finally {
        walking = null;
        await db.save().catch(() => {});
      }
    })();
    return walking;
  }

  /**
   * Hits with `links` (kept panoramas linked to it, null while unknown) and
   * `tour` (its group's id when two or more are linked), and the tours.
   */
  function withTours(hits, extra = []) {
    const graph = new Map();
    const edge = (a, b) => {
      if (!graph.has(a)) graph.set(a, new Set());
      graph.get(a).add(b);
    };
    for (const pano of db.allPanos())
      if (Array.isArray(pano.linkIds))
        for (const id of pano.linkIds)
          if (id !== pano.panoId && db.getPano(id)) {
            edge(pano.panoId, id);
            edge(id, pano.panoId);
          }
    const tourOf = new Map();
    const tours = new Map();
    const groupOf = (startId) => {
      if (tourOf.has(startId)) return tourOf.get(startId);
      const members = [];
      const queue = [startId];
      const seen = new Set(queue);
      while (queue.length) {
        const id = queue.shift();
        members.push(id);
        for (const next of graph.get(id) || [])
          if (!seen.has(next)) {
            seen.add(next);
            queue.push(next);
          }
      }
      if (members.length < 2) {
        tourOf.set(startId, null);
        return null;
      }
      members.sort();
      const id = members[0];
      const edges = [];
      for (const a of members)
        for (const b of graph.get(a) || []) if (a < b) edges.push([a, b]);
      const byPair = (x, y) =>
        x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] < y[1] ? -1 : 1;
      edges.sort(byPair);
      tours.set(id, { id, count: members.length, panos: members, edges });
      for (const member of members) tourOf.set(member, id);
      return id;
    };
    const decorate = (hit) => {
      const pano = db.getPano(hit.panoId);
      return {
        ...hit,
        links: Array.isArray(pano?.linkIds)
          ? graph.get(hit.panoId)?.size || 0
          : null,
        tour: groupOf(hit.panoId),
      };
    };
    const out = hits.map(decorate);
    const more = extra.map(decorate);
    return {
      hits: out,
      extra: more,
      tours: [...tours.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
    };
  }

  /** One metadata request, paced and counted against the daily cap. */
  async function metadata(query, signal) {
    const config = indoorConfig(env);
    if (db.usage().metadata >= config.dailyCap)
      throw new IndoorStop(
        'cap',
        `Daily Street View metadata cap (${config.dailyCap}) reached`,
      );
    await pacer();
    if (signal?.aborted) throw new IndoorStop('aborted', 'Probe cancelled');
    const url = new URL(metadataEndpoint);
    if (query.pano) url.searchParams.set('pano', query.pano);
    else {
      url.searchParams.set(
        'location',
        `${query.lat.toFixed(7)},${query.lon.toFixed(7)}`,
      );
      url.searchParams.set('radius', String(METADATA_RADIUS_M));
      url.searchParams.set('source', query.source || 'default');
    }
    url.searchParams.set('key', apiKey());
    db.countRequest('metadata');
    const timeout = AbortSignal.timeout(METADATA_TIMEOUT_MS);
    let data;
    try {
      const response = await fetchImpl(url.toString(), {
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      data = await response.json().catch(() => ({}));
      if (!data?.status && !response.ok) data = { status: 'UNKNOWN_ERROR' };
    } catch (error) {
      if (signal?.aborted) throw new IndoorStop('aborted', 'Probe cancelled');
      // The URL carries the key: report the failure without it.
      return {
        status: 'UNKNOWN_ERROR',
        error: error?.name || 'fetch failed',
      };
    }
    const status = String(data.status || 'UNKNOWN_ERROR');
    if (status === 'REQUEST_DENIED') {
      denied = { message: String(data.error_message || ''), at: now() };
      throw new IndoorStop('not_configured', blocker()?.message || status);
    }
    if (status === 'OVER_QUERY_LIMIT')
      throw new IndoorStop(
        'quota',
        'Google is throttling Street View metadata — try again later',
      );
    if (status !== 'OK') return { status };
    denied = null;
    const lat = Number(data.location?.lat);
    const lon = Number(data.location?.lng);
    const panoId = String(data.pano_id || '');
    if (!/^[A-Za-z0-9_-]{10,64}$/.test(panoId) || !Number.isFinite(lat))
      return { status: 'INVALID_RESPONSE' };
    return {
      status,
      panoId,
      lat,
      lon,
      date: typeof data.date === 'string' ? data.date.slice(0, 16) : null,
      copyright:
        typeof data.copyright === 'string'
          ? data.copyright.slice(0, 200)
          : null,
    };
  }

  /**
   * Classify the panorama nearest one target. A hit is either contributed (its
   * copyright names someone other than Google: Business View interiors and
   * user photospheres, which Google also returns for source=outdoor) or
   * Google's own imagery that Google returns for any source but not outdoor.
   */
  async function checkTarget(target, run) {
    const any = await metadata({ ...target, source: 'default' }, run.signal);
    if (any.status !== 'OK') return null;
    if (metresBetween(target, any) > MAX_TARGET_DISTANCE_M) return null;
    if (run.outdoor.has(any.panoId)) return null;
    const known = db.getPano(any.panoId);
    const contributed = isContributed(any.copyright);
    if (!known && !contributed) {
      const outdoor = await metadata(
        { ...target, source: 'outdoor' },
        run.signal,
      );
      if (outdoor.status === 'OK' && outdoor.panoId === any.panoId) {
        run.outdoor.add(any.panoId);
        return null;
      }
      // Anything but a clear answer is no evidence either way.
      if (outdoor.status !== 'OK' && outdoor.status !== 'ZERO_RESULTS')
        return null;
    }
    const t = now();
    const placeId = target.placeId || known?.placeId || null;
    if (target.placeId)
      db.putPlace({
        placeId: target.placeId,
        name: target.name,
        lat: target.lat,
        lon: target.lon,
      });
    const isNew = db.putPano({
      panoId: any.panoId,
      placeId,
      name: target.name || known?.name || null,
      lat: any.lat,
      lon: any.lon,
      date: any.date,
      copyright: any.copyright,
      checkedAt: t,
      foundAt: known?.foundAt ?? t,
      method: known?.method || target.method,
      kind: contributed ? 'contributed' : 'indoor',
    });
    return isNew ? any.panoId : null;
  }

  /** Hold Places after a failure, once a hold: one warning line, our words. */
  function placesFailed(groupIndex, failure, run) {
    const group = groupIndex + 1;
    const at = now();
    placesFailure = { class: failure, at: new Date(at).toISOString(), group };
    const until = at + PLACES_RETRY_MS;
    // A request Google cannot take holds only its own group; anything else
    // (denied, quota, no answer) holds every Places search.
    if (failure === 'bad_request')
      groupHoldUntil.set(POI_GROUP_IDS[groupIndex], until);
    else placesHoldUntil = until;
    run.notes.push(
      `Places search refused (${failure}, group ${group}); retried after ${PLACES_RETRY_MS / 60_000} min`,
    );
    logger.warn?.(
      `[StreetView:indoor] Places search refused (${failure}, group ${group}); no ${failure === 'bad_request' ? `group ${group} ` : ''}Places searches for ${PLACES_RETRY_MS / 60_000} min`,
    );
  }

  /**
   * Places searches for the cells that need them, one type group at a time:
   * a group is asked only for cells it has not searched within 30 days, and
   * a completed search marks those cells and stores what it found as
   * targets to check. A refused search marks nothing and is counted apart.
   */
  async function searchGroups(centre, radiusM, cells, run) {
    const config = indoorConfig(env);
    const withPanos = new Set(
      db
        .allPanos()
        .map((pano) => pano.placeId)
        .filter(Boolean),
    );
    const found = [];
    const seen = new Set();
    for (const [index, includedTypes] of POI_TYPE_GROUPS.entries()) {
      const group = POI_GROUP_IDS[index];
      const missing = cells.filter((key) => !db.cellHasGroup(key, group));
      if (!missing.length) continue;
      if (db.usage().places >= config.placesDailyCap) {
        run.notes.push(
          `Places daily cap (${config.placesDailyCap}) reached; POIs skipped`,
        );
        run.poiIncomplete = true;
        break;
      }
      if (now() < placesHoldUntil) {
        run.notes.push('Places searches paused after a failure; POIs skipped');
        run.poiIncomplete = true;
        break;
      }
      if (now() < (groupHoldUntil.get(group) || 0)) {
        run.notes.push(`Places group ${index + 1} paused after a refusal`);
        run.poiIncomplete = true;
        continue;
      }
      if (run.allowPlaces && !run.allowPlaces()) {
        run.notes.push('Places rate limit reached; POIs skipped');
        run.poiIncomplete = true;
        break;
      }
      let result;
      let thrown = false;
      try {
        result = await searchNearby({
          apiKey: apiKey(),
          latitude: centre.lat,
          longitude: centre.lon,
          radiusM: Math.min(radiusM, 5000),
          includedTypes: [...includedTypes],
          rankPreference: 'POPULARITY',
          fetchImpl,
          signal: run.signal,
        });
      } catch {
        if (run.signal?.aborted)
          throw new IndoorStop('aborted', 'Probe cancelled');
        thrown = true;
      }
      if (thrown || !result?.ok) {
        db.countRequest('placesRefused');
        run.requests.placesRefused++;
        run.poiIncomplete = true;
        placesFailed(index, placesFailureClass(result, thrown), run);
        continue;
      }
      db.countRequest('places');
      run.requests.places++;
      const want = new Set(missing);
      for (const place of result.places || []) {
        if (found.length >= MAX_POI_TARGETS) break;
        const lat = Number(place.latitude);
        const lon = Number(place.longitude);
        if (!place.id || !Number.isFinite(lat) || !Number.isFinite(lon))
          continue;
        if (seen.has(place.id) || withPanos.has(place.id)) continue;
        if (metresBetween(centre, { lat, lon }) > radiusM) continue;
        if (!want.has(cellKey(lat, lon))) continue;
        seen.add(place.id);
        found.push({
          lat,
          lon,
          placeId: place.id,
          name: place.name || null,
          method: 'poi',
        });
      }
      db.markCells(missing, [group]);
    }
    return found;
  }

  /**
   * Check stored targets one by one, dropping each once checked; a stop
   * (cap, quota, abort) leaves the rest stored for a later probe or sweep.
   */
  async function checkStored(list, run, newHits, checked = new Set()) {
    for (const target of list) {
      if (run.signal?.aborted)
        throw new IndoorStop('aborted', 'Probe cancelled');
      const panoId = await checkTarget(target, run);
      db.dropTarget(target.id);
      // Counted as it goes, so a stop part-way still reports what was done.
      checked.add(target.id);
      if (panoId) newHits.push(panoId);
    }
    return checked;
  }

  /**
   * Probe an area: the Places searches its cells still need (per type group;
   * then STREETVIEW_INDOOR_GRID=1's coarse grid), whose targets are stored,
   * then every stored target near it is checked. A cell counts as searched
   * once every group's search completed; targets a stop left unchecked stay
   * stored for the next probe or the sweep, with no new Places search.
   */
  async function probe({ lat, lon, radiusKm }, { signal, allowPlaces } = {}) {
    await ensureLoaded();
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      lat < -85 ||
      lat > 85 ||
      lon < -180 ||
      lon > 180
    )
      return {
        ok: false,
        status: 400,
        error: 'Valid lat and lon are required',
      };
    const radiusM = Math.min(
      MAX_PROBE_RADIUS_M,
      Math.max(MIN_PROBE_RADIUS_M, (Number(radiusKm) || 0.5) * 1000),
    );
    const centre = { lat, lon };
    const block = blocker();
    if (block)
      return {
        ok: false,
        configured: false,
        reason: block.reason,
        error: block.message,
        ...(({ hits, tours }) => ({ hits, tours }))(
          withTours(db.hitsNear(centre, radiusM)),
        ),
      };
    if (busy) return { ok: false, status: 409, busy: true, error: 'busy' };
    busy = true;
    const run = {
      signal,
      allowPlaces,
      outdoor: new Set(),
      requests: { metadata: 0, places: 0, placesRefused: 0 },
      notes: [],
      /** POIs could not be listed: the area stays unprobed for a later try. */
      poiIncomplete: false,
    };
    const before = db.usage().metadata;
    const newHits = [];
    let stopped = null;
    let targets = { poi: 0, grid: 0, resumed: 0 };
    /** Stored targets checked in this probe, and those stored before it. */
    const checked = new Set();
    let earlierIds = new Set();
    try {
      const allCells = cellsInCircle(lat, lon, radiusM);
      const unprobed = db.unprobedCells(allCells, requiredGroups());
      // Targets an earlier probe stored and did not get to check.
      const earlier = db.pendingTargets(centre, radiusM);
      if (unprobed.length === 0 && earlier.length === 0)
        return {
          ok: true,
          skipped: true,
          newHits: [],
          ...(({ hits, tours }) => ({ hits, tours }))(
            withTours(db.hitsNear(centre, radiusM)),
          ),
          requests: run.requests,
          usage: await usageSummary(),
        };
      const found = unprobed.length
        ? await searchGroups(centre, radiusM, unprobed, run)
        : [];
      targets.poi = found.length;
      db.addTargets(found);
      if (indoorConfig(env).grid) {
        const gridCells = unprobed.filter(
          (key) => !db.cellHasGroup(key, 'grid'),
        );
        const want = new Set(gridCells);
        const grid = gridTargets(centre, radiusM, {
          spacing: GRID_SPACING_M,
          max: MAX_GRID_TARGETS,
        }).filter((point) => want.has(cellKey(point.lat, point.lon)));
        targets.grid = grid.length;
        db.addTargets(grid.map((point) => ({ ...point, method: 'grid' })));
        if (gridCells.length) db.markCells(gridCells, ['grid']);
      }
      earlierIds = new Set(earlier.map((target) => target.id));
      await checkStored(
        db.pendingTargets(centre, radiusM),
        run,
        newHits,
        checked,
      );
    } catch (error) {
      if (!(error instanceof IndoorStop)) throw error;
      stopped = { code: error.code, message: error.message };
    } finally {
      run.requests.metadata = db.usage().metadata - before;
      busy = false;
      await db.save().catch((error) => {
        logger.warn?.(
          '[StreetView:indoor] could not save the database:',
          error?.message || error,
        );
      });
    }
    targets.resumed = [...checked].filter((id) => earlierIds.has(id)).length;
    const plain = db.hitsNear(centre, radiusM);
    const fresh = new Set(newHits);
    if (!stopped || stopped.code === 'cap')
      scheduleWalks(plain.map((hit) => hit.panoId));
    const { hits, tours } = withTours(plain);
    return {
      ok: !stopped || stopped.code === 'cap' || stopped.code === 'aborted',
      ...(stopped?.code === 'not_configured'
        ? { configured: false, reason: 'not_enabled' }
        : {}),
      stopped: stopped?.code ?? null,
      error: stopped?.message ?? null,
      capReached: stopped?.code === 'cap',
      incomplete:
        Boolean(stopped) ||
        run.poiIncomplete ||
        db.pendingTargets(centre, radiusM).length > 0,
      newHits: hits.filter((hit) => fresh.has(hit.panoId)),
      hits,
      tours,
      targets,
      requests: run.requests,
      notes: run.notes,
      usage: await usageSummary(),
    };
  }

  async function usageSummary() {
    const config = indoorConfig(env);
    const usage = db.usage();
    return {
      usedToday: usage.metadata,
      dailyCap: config.dailyCap,
      remainingToday: Math.max(0, config.dailyCap - usage.metadata),
      placesUsedToday: usage.places,
      placesRefusedToday: usage.placesRefused || 0,
    };
  }

  async function hitsNear({ lat, lon, radiusKm }) {
    await ensureLoaded();
    const radiusM = Math.min(
      20_000,
      Math.max(MIN_PROBE_RADIUS_M, (Number(radiusKm) || 1) * 1000),
    );
    const centre = { lat, lon };
    const probeRadius = Math.min(radiusM, MAX_PROBE_RADIUS_M);
    const { hits, tours } = withTours(db.hitsNear(centre, radiusM));
    return {
      hits,
      tours,
      unprobedCells: db.unprobedCells(
        cellsInCircle(lat, lon, probeRadius),
        requiredGroups(),
      ).length,
    };
  }

  /**
   * Re-check panoramas nearing the 30-day limit by id (one request each), and
   * drop what Google no longer serves or the cap left unchecked past 30 days.
   */
  async function sweep({ signal } = {}) {
    await ensureLoaded();
    const result = {
      checked: 0,
      refreshed: 0,
      linksRefreshed: 0,
      dropped: 0,
      resumed: 0,
      stopped: null,
    };
    if (blocker()) {
      db.expire();
      await db.save().catch(() => {});
      result.stopped = 'not_configured';
      return result;
    }
    const cutoff = now() - PANO_RECHECK_DAYS * DAY_MS;
    /** Stored targets this sweep checked. */
    const resumed = new Set();
    const due = db
      .allPanos()
      .filter((pano) => pano.checkedAt < cutoff)
      .sort((a, b) => a.checkedAt - b.checkedAt);
    try {
      for (const pano of due) {
        if (signal?.aborted || busy) break;
        const answer = await metadata({ pano: pano.panoId }, signal);
        result.checked++;
        if (answer.status === 'OK' && answer.panoId === pano.panoId) {
          db.putPano({
            ...pano,
            lat: answer.lat,
            lon: answer.lon,
            date: answer.date,
            copyright: answer.copyright,
            checkedAt: now(),
          });
          result.refreshed++;
          // Links are refreshed with the panorama (Google content, 30 days).
          if (canAskLinks()) {
            const linked = await askLinks(pano.panoId, signal);
            if (linked && !linked.notFound) {
              db.setLinks(
                pano.panoId,
                linked.links.map((link) => link.panoId),
              );
              result.linksRefreshed++;
            }
          }
        } else if (
          answer.status === 'ZERO_RESULTS' ||
          answer.status === 'NOT_FOUND'
        ) {
          db.dropPano(pano.panoId);
          result.dropped++;
        }
      }
      // Targets stored by probes that were cut short, oldest first.
      if (!busy && !signal?.aborted) {
        const stored = db
          .pendingTargets()
          .sort((a, b) => a.addedAt - b.addedAt);
        const run = { signal, outdoor: new Set() };
        await checkStored(stored, run, [], resumed);
      }
    } catch (error) {
      if (!(error instanceof IndoorStop)) throw error;
      result.stopped = error.code;
    }
    result.resumed = resumed.size;
    db.expire();
    await db.save().catch(() => {});
    // Tours not walked yet (links unknown), as the links cap allows.
    if (!result.stopped)
      scheduleWalks(
        db
          .allPanos()
          .filter((pano) => !Array.isArray(pano.linkIds))
          .map((pano) => pano.panoId),
      );
    return result;
  }

  function runSweep() {
    if (sweeping || !indoorConfig(env).enabled || !apiKey()) return sweeping;
    sweeping = sweep()
      .then((result) => {
        if (result.checked)
          logger.log?.(
            `[StreetView:indoor] sweep re-checked ${result.checked}, dropped ${result.dropped}`,
          );
        return result;
      })
      .catch((error) => {
        logger.warn?.(
          '[StreetView:indoor] sweep failed:',
          error?.message || error,
        );
      })
      .finally(() => {
        sweeping = null;
      });
    return sweeping;
  }

  /** Start the paced background sweep: shortly after startup, then twice a day. */
  function start() {
    if (sweepTimer) return;
    const first = setTimeout(runSweep, SWEEP_DELAY_MS);
    first.unref?.();
    sweepTimer = setInterval(runSweep, SWEEP_INTERVAL_MS);
    sweepTimer.unref?.();
    sweepTimer.first = first;
  }

  function stop() {
    if (!sweepTimer) return;
    clearTimeout(sweepTimer.first);
    clearInterval(sweepTimer);
    sweepTimer = null;
  }

  return {
    status,
    probe,
    hitsNear,
    sweep,
    start,
    stop,
    checkTarget,
    /** Queue tour walks from kept panoramas (they run in the background). */
    walk: async (panoIds) => {
      await ensureLoaded();
      return scheduleWalks(panoIds);
    },
    /** The walk in progress, or null (tests and shutdown). */
    walkIdle: () => walking || Promise.resolve(),
  };
}
