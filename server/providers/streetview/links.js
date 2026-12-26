// Personal fork: which Street View panoramas link to which, from Google's
// Map Tiles API. Not part of upstream God's Eye View.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * The Map Tiles API's session token and Street View metadata calls are not
 * billed ("Session Token and Street View Metadata requests aren't billed",
 * Google's price list, checked 2026-11-17; quota 6,000 a minute). The same
 * product bills its tiles, thumbnails and panoIds calls: this module can only
 * build the two URLs below, and nothing else on this host is ever asked.
 */
export const TILES_ORIGIN = 'https://tile.googleapis.com';
export const SESSION_PATH = '/v1/createSession';
export const PANO_METADATA_PATH = '/v1/streetview/metadata';
export const SESSION_BODY = Object.freeze({
  mapType: 'streetview',
  language: 'en-US',
  region: 'US',
});
/** A session is renewed this long before Google says it expires. */
export const SESSION_RENEW_MS = 30 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const PANO_ID = /^[A-Za-z0-9_-]{10,64}$/;

/** The createSession URL (POST). */
export function sessionUrl(key) {
  const url = new URL(SESSION_PATH, TILES_ORIGIN);
  url.searchParams.set('key', key);
  return url.toString();
}

/** The Street View metadata URL for one panorama (GET). */
export function panoMetadataUrl(session, key, panoId) {
  const url = new URL(PANO_METADATA_PATH, TILES_ORIGIN);
  url.searchParams.set('session', session);
  url.searchParams.set('key', key);
  url.searchParams.set('panoId', panoId);
  return url.toString();
}

/** A short tag of the key, to notice a key change without keeping the key. */
const keyTag = (key) =>
  createHash('sha256').update(String(key)).digest('hex').slice(0, 12);

/** A panorama's answer: {panoId, lat, lon, copyright, links: [{panoId, heading}]}. */
export function parsePanoMetadata(body) {
  const panoId = String(body?.panoId || '');
  const lat = Number(body?.lat);
  const lon = Number(body?.lng);
  if (!PANO_ID.test(panoId) || !Number.isFinite(lat) || !Number.isFinite(lon))
    return null;
  const links = [];
  const seen = new Set();
  for (const link of Array.isArray(body?.links) ? body.links : []) {
    const id = String(link?.panoId || '');
    if (!PANO_ID.test(id) || id === panoId || seen.has(id)) continue;
    seen.add(id);
    const heading = Number(link?.heading);
    links.push({
      panoId: id,
      heading: Number.isFinite(heading) ? heading : null,
    });
  }
  return {
    panoId,
    lat,
    lon,
    copyright:
      typeof body?.copyright === 'string' ? body.copyright.slice(0, 200) : null,
    // No links in the answer means none (Google leaves the field out).
    links,
  };
}

/**
 * The Map Tiles client: one session token kept in `dir`/session.json with its
 * expiry, renewed before it runs out. Answers are statuses, never messages
 * from Google, so neither the key nor the token can reach a log or an answer.
 *   panorama(panoId) → {status: 'OK', pano} | {status: 'NOT_FOUND'} |
 *                       {status: 'DENIED' | 'QUOTA' | 'ERROR'}
 */
export function createTilesClient({
  dir,
  apiKey,
  fetchImpl = (...args) => fetch(...args),
  now = Date.now,
}) {
  const file = path.join(dir, 'session.json');
  /** {session, expiry (ms), keyTag} */
  let held = null;
  let loaded = false;

  async function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = JSON.parse(await fs.readFile(file, 'utf8'));
      if (typeof raw?.session === 'string' && Number.isFinite(raw.expiry))
        held = raw;
    } catch {
      /* none yet */
    }
  }

  async function store(value) {
    held = value;
    await fs.mkdir(dir, { recursive: true });
    const temp = `${file}.${process.pid}.${now()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(value), 'utf8');
    await fs.rename(temp, file).catch(async (error) => {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    });
  }

  /** A valid session token, or a status saying why there is none. */
  async function session(signal) {
    await load();
    const key = String(apiKey() || '');
    if (!key) return { status: 'DENIED' };
    if (
      held &&
      held.keyTag === keyTag(key) &&
      held.expiry - now() > SESSION_RENEW_MS
    )
      return { status: 'OK', session: held.session };
    let response;
    try {
      response = await fetchImpl(sessionUrl(key), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(SESSION_BODY),
        redirect: 'error',
        signal: timeoutSignal(signal),
      });
    } catch {
      return { status: 'ERROR' };
    }
    const failure = statusOf(response);
    if (failure) return { status: failure };
    const body = await response.json().catch(() => null);
    const expiry = Number(body?.expiry) * 1000;
    if (typeof body?.session !== 'string' || !Number.isFinite(expiry))
      return { status: 'ERROR' };
    await store({ session: body.session, expiry, keyTag: keyTag(key) }).catch(
      () => {},
    );
    return { status: 'OK', session: body.session };
  }

  /** One panorama's metadata with its links. */
  async function panorama(panoId, signal) {
    if (!PANO_ID.test(String(panoId))) return { status: 'NOT_FOUND' };
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await session(signal);
      if (token.status !== 'OK') return token;
      let response;
      try {
        response = await fetchImpl(
          panoMetadataUrl(token.session, String(apiKey()), panoId),
          { redirect: 'error', signal: timeoutSignal(signal) },
        );
      } catch {
        return { status: 'ERROR' };
      }
      // A session Google no longer takes: drop it and ask once more.
      if (response.status === 401 && attempt === 0) {
        held = null;
        continue;
      }
      if (response.status === 400 || response.status === 404)
        return { status: 'NOT_FOUND' };
      const failure = statusOf(response);
      if (failure) return { status: failure };
      const pano = parsePanoMetadata(await response.json().catch(() => null));
      return pano ? { status: 'OK', pano } : { status: 'ERROR' };
    }
    return { status: 'DENIED' };
  }

  return { session, panorama, file };
}

function statusOf(response) {
  if (response.ok) return null;
  if (response.status === 401 || response.status === 403) return 'DENIED';
  if (response.status === 429) return 'QUOTA';
  return 'ERROR';
}

function timeoutSignal(signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
