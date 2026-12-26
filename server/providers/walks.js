// Personal fork: the Walking Tours layer's routes (docs/WALKING-TOURS-
// PLAN.md, "Service (phase 1)"), from the build `npm run walks:build`
// writes. Not part of upstream God's Eye View.
import { admitSameSite } from './common/same-site.js';
import { defaultSourceRoot } from './common/source-root.js';
import { createWalksService } from './walks/service.js';
import { walksDir } from './walks/sources.js';
import { WALKS_ENDPOINT } from '../../src/data/walks.js';

/**
 *   GET /api/walks/catalog
 *   GET /api/walks/tiles/<band>/<x>/<y>     the band's lon/lat grid
 *   GET /api/walks/route?id=r<relation id>
 *   GET /api/walks/search?q=<text>[&lat=&lon=]
 *
 * Same-site, GET only, read-only. Tiles and routes carry an ETag on the
 * build and on ANSWER_REV, so a repeated question is a 304 until the walks
 * are rebuilt or the service answers differently.
 */

/**
 * Raise this whenever the service answers a different body from the same
 * build (a new field, a changed rule): the ETag carries it, so a browser
 * that holds an answer from before asks again. Without it the route
 * answer's new `parent` stayed unseen behind a 304 until the next rebuild
 * (2026-11-24).
 */
export const ANSWER_REV = 2;

function send(res, status, body, { etag = '', cache = 'no-store' } = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cache);
  if (etag) res.setHeader('ETag', etag);
  res.end(JSON.stringify(body));
}

const TILE_PATH = /^\/tiles\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})$/;

/** The routes under /api/walks. */
export function createWalksHandler({ service }) {
  return function handle(req, res, next) {
    if (admitSameSite(req, res)) return;
    const url = new URL(req.url || '/', 'http://localhost');
    const route = url.pathname.replace(/\/+$/, '') || '/';
    const tile = TILE_PATH.exec(route);
    if (!tile && !['/catalog', '/route', '/search'].includes(route)) {
      if (typeof next === 'function') return next();
      return send(res, 404, { error: 'Not found' });
    }
    if (req.method !== 'GET')
      return send(res, 405, { error: 'Method not allowed' });
    const params = url.searchParams;
    try {
      let answer;
      if (route === '/catalog') answer = service.catalog();
      else if (tile)
        answer = service.tile(
          Number(tile[1]),
          Number(tile[2]),
          Number(tile[3]),
        );
      else if (route === '/route') answer = service.route(params.get('id'));
      else {
        const number = (name) =>
          params.get(name) === null || params.get(name) === ''
            ? null
            : Number(params.get(name));
        answer = service.search(String(params.get('q') || '').slice(0, 100), {
          lat: number('lat'),
          lon: number('lon'),
        });
      }
      if (answer.status !== 200 || !answer.etag)
        return send(res, answer.status, answer.body);
      const etag = `"walks-${answer.etag}.${ANSWER_REV}-${Buffer.from(
        route + url.search,
      )
        .toString('base64url')
        .slice(0, 80)}"`;
      const cache = 'private, no-cache';
      if (req.headers?.['if-none-match'] === etag) {
        res.statusCode = 304;
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', cache);
        return res.end();
      }
      return send(res, 200, answer.body, { etag, cache });
    } catch (error) {
      console.warn('[Walks] route failed:', error?.message);
      return send(res, 500, { error: 'Walks unavailable' });
    }
  };
}

let shared = null;
/** One service for the server, reading the walks directory. */
export function sharedWalks(sourceRoot = defaultSourceRoot) {
  shared ||= createWalksService({ dir: walksDir(process.env, sourceRoot) });
  return shared;
}

/** Vite plugin: /api/walks. */
export function walksProxy({ sourceRoot = defaultSourceRoot, service } = {}) {
  function install(middlewares) {
    middlewares.use(
      WALKS_ENDPOINT,
      createWalksHandler({ service: service || sharedWalks(sourceRoot) }),
    );
  }
  return {
    name: 'walks',
    configureServer(server) {
      install(server.middlewares);
    },
    configurePreviewServer(server) {
      install(server.middlewares);
    },
  };
}
