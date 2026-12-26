// Personal fork: the Walking Tours layer's service (docs/WALKING-TOURS-
// PLAN.md, "Service (phase 1)" and "Shapes"), from the build scripts/walks
// writes. Not part of upstream God's Eye View.
import fs from 'node:fs';
import path from 'node:path';
import { decodeCell, openLevel, unzigzag } from '../riversV2/levelFile.js';
import { NEEDS_WALKS_BUILD, currentWalksBuild } from './sources.js';
import {
  WALKS_ATTRIBUTION,
  WALK_BANDS,
  WALK_CLASSES,
  WALK_EVIDENCE,
  WALK_UNITS_PER_DEGREE,
  WALKS_FORMAT,
  WALK_EVIDENCE_CODES,
  walkEvidenceOfCode,
  walkBand,
  walkClassOfCode,
  walkRelationId,
  walkRouteId,
  walkTileCounts,
} from '../../../src/data/walks.js';
import { foldWalkName } from '../../../src/data/walkClass.js';

export const WALKS_SCHEMA = 'walks/1';
const STAT_EVERY_MS = 5000;
export const SEARCH_LIMIT = 20;
/** A tile holds at most this many routes and points; past them, `truncated`. */
export const TILE_MAX_ROUTES = 1500;
export const TILE_MAX_POINTS = 250_000;
/** Parts a super-route's line gathers, at most (its stages' stages…). */
const MAX_PARTS = 400;
const round5 = (value) => Math.round(value * 1e5) / 1e5;

const typed = (Type, file) => {
  const bytes = fs.readFileSync(file);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Type(copy.buffer, 0, copy.byteLength / Type.BYTES_PER_ELEMENT);
};

function readExactly(fd, length, position) {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const read = fs.readSync(fd, buffer, done, length - done, position + done);
    if (read === 0) throw new Error('walks file is truncated');
    done += read;
  }
  return buffer;
}

/** A route's own lines from its lines.bin bytes: [[[lon, lat], …], …]. */
export function decodeLines(bytes) {
  let at = 0;
  const varuint = () => {
    let value = 0;
    let scale = 1;
    for (;;) {
      const byte = bytes[at++];
      value += (byte & 0x7f) * scale;
      if (byte < 128) return value;
      scale *= 128;
    }
  };
  const lines = [];
  const ways = bytes.length ? varuint() : 0;
  for (let w = 0; w < ways; w++) {
    const count = varuint();
    const line = new Array(count);
    let lon = 0;
    let lat = 0;
    for (let k = 0; k < count; k++) {
      lon += unzigzag(varuint());
      lat += unzigzag(varuint());
      line[k] = [round5(lon / 1e6), round5(lat / 1e6)];
    }
    lines.push(line);
  }
  return lines;
}

/** The name shown: name:en where there is one, else the name. */
const displayName = (name, nameEn) => nameEn || name;

/**
 * @param {{dir: string, now?: () => number}} options the walks directory
 */
export function createWalksService({
  dir,
  now = () => Date.now(),
  tileMaxRoutes = TILE_MAX_ROUTES,
}) {
  let held = null;
  let checkedAt = -Infinity;

  function close(value) {
    if (!value) return;
    for (const level of value.levels.values()) level.close();
    for (const fd of [value.cardsFd, value.linesFd])
      try {
        fs.closeSync(fd);
      } catch {
        /* closed */
      }
  }

  /** Why the current build cannot be served, or '' (NEEDS_WALKS_BUILD when none). */
  let problem = NEEDS_WALKS_BUILD;

  function open() {
    if (now() - checkedAt < STAT_EVERY_MS) return held?.value || null;
    checkedAt = now();
    const current = currentWalksBuild(dir);
    if (!current) {
      close(held?.value);
      held = null;
      problem = NEEDS_WALKS_BUILD;
      return null;
    }
    if (held?.id === current.id) return held.value;
    close(held?.value);
    held = { id: current.id, value: null };
    // A build of another format, or one that will not open, is no error:
    // the catalog says so and the other routes answer 503.
    if (current.manifest.format !== WALKS_FORMAT) {
      problem = `The walks build ${current.id} is format ${current.manifest.format ?? 'unknown'}; this server reads format ${WALKS_FORMAT}: run npm run walks:build`;
      return null;
    }
    const file = (name) => path.join(current.dir, name);
    try {
      const names = fs.readFileSync(file('names.txt'), 'utf8').split('\n');
      const count = current.manifest.routes;
      const value = {
        id: current.id,
        manifest: current.manifest,
        ids: typed(Float64Array, file('ids.f64')),
        classes: typed(Uint8Array, file('class.u8')),
        evidence: fs.existsSync(file('evidence.u8'))
          ? typed(Uint8Array, file('evidence.u8'))
          : new Uint8Array(count).fill(WALK_EVIDENCE_CODES.line),
        boxes: typed(Float32Array, file('box.f32')),
        // lengthM by row (builds from version 5); without it a capped tile
        // keeps its routes in id order within a class.
        lengths: fs.existsSync(file('length.f32'))
          ? typed(Float32Array, file('length.f32'))
          : new Float32Array(count),
        names: names.map((line) => line.split('\t')[0]),
        namesEn: names.map((line) => line.split('\t')[1] || ''),
        folded: null,
        cardOffsets: typed(Float64Array, file('cards.off')),
        lineStarts: typed(Float64Array, file('lines.off')),
        lineLengths: typed(Uint32Array, file('lines.len')),
        levels: new Map(),
        dir: current.dir,
      };
      value.cardsFd = fs.openSync(file('cards.jsonl'), 'r');
      value.linesFd = fs.openSync(file('lines.bin'), 'r');
      held.value = value;
      problem = '';
      return value;
    } catch (error) {
      problem = `The walks build ${current.id} could not be read (${error.code || error.message}): run npm run walks:build`;
      return null;
    }
  }

  const rowOf = (value, id) => {
    let low = 0;
    let high = value.ids.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const at = value.ids[middle];
      if (at === id) return middle;
      if (at < id) low = middle + 1;
      else high = middle - 1;
    }
    return -1;
  };
  const classOf = (value, i) =>
    walkClassOfCode(value.classes[i])?.id || 'local';
  const nameOf = (value, i) => displayName(value.names[i], value.namesEn[i]);
  /**
   * The route's first parent: { id, name, side } or null (none, or not in
   * the build). side is true when the membership has a side role; builds
   * before version 6 do not record it, so there it is false.
   */
  const parentOf = (value, info) => {
    if (info.parent === null || info.parent === undefined) return null;
    const row = rowOf(value, info.parent);
    if (row < 0) return null;
    return {
      id: walkRouteId(info.parent),
      name: nameOf(value, row) || null,
      side: info.parentSide === true,
    };
  };
  const card = (value, i) =>
    JSON.parse(
      readExactly(
        value.cardsFd,
        value.cardOffsets[i + 1] - value.cardOffsets[i],
        value.cardOffsets[i],
      ).toString('utf8'),
    );
  const ownLines = (value, i) =>
    value.lineLengths[i]
      ? decodeLines(
          readExactly(value.linesFd, value.lineLengths[i], value.lineStarts[i]),
        )
      : [];

  const fail = (status, error) => ({
    status,
    body: { schema: WALKS_SCHEMA, error },
  });
  const notBuilt = () => fail(503, problem || NEEDS_WALKS_BUILD);

  return {
    catalog() {
      const value = open();
      const bands = WALK_BANDS.map(
        ({ band, tileDeg, maxHeightM, classes }) => ({
          band,
          tileDeg,
          maxHeightM,
          classes: [...classes],
        }),
      );
      return {
        status: 200,
        body: {
          schema: WALKS_SCHEMA,
          configured: Boolean(value),
          ...(value ? {} : { message: problem || NEEDS_WALKS_BUILD }),
          builtAt: value?.manifest.builtAt || null,
          version: value?.id || null,
          attribution: WALKS_ATTRIBUTION,
          classes: WALK_CLASSES.map(({ id }) => ({
            id,
            count: value?.manifest.byClass?.[id] || 0,
          })),
          bands,
        },
      };
    },

    /** The routes in a band's tile (the plan's lon/lat grid). */
    tile(bandNumber, x, y) {
      const band = walkBand(bandNumber);
      if (!band) return fail(400, `No band ${bandNumber}`);
      const [across, down] = walkTileCounts(band);
      if (!(
        Number.isInteger(x) &&
        Number.isInteger(y) &&
        x >= 0 &&
        y >= 0 &&
        x < across &&
        y < down
      ))
        return fail(
          400,
          `In band ${band.band} x is 0 to ${across - 1} and y 0 to ${down - 1}`,
        );
      const value = open();
      if (!value) return notBuilt();
      const body = {
        schema: WALKS_SCHEMA,
        band: band.band,
        x,
        y,
        truncated: false,
        routes: [],
      };
      let level = value.levels.get(band.band);
      if (!level) {
        try {
          level = openLevel(path.join(value.dir, `band${band.band}.lvl`));
        } catch (error) {
          return fail(
            503,
            `The walks build has no band ${band.band} (${error.code || error.message})`,
          );
        }
        value.levels.set(band.band, level);
      }
      const at = level.find(y * across + x);
      if (at < 0) return { status: 200, etag: value.id, body };
      const size = Math.round(band.tileDeg * WALK_UNITS_PER_DEGREE);
      // Pieces by route. A capped tile keeps the higher classes first, then
      // the longer routes, then the lower ids.
      const byRow = new Map();
      decodeCell(level.readCell(at), x * size, y * size, (row, coords) => {
        let pieces = byRow.get(row);
        if (!pieces) byRow.set(row, (pieces = []));
        pieces.push(Array.from(coords));
      });
      const rows = [...byRow.keys()].sort(
        (a, b) =>
          value.classes[a] - value.classes[b] ||
          value.lengths[b] - value.lengths[a] ||
          value.ids[a] - value.ids[b],
      );
      let points = 0;
      for (const row of rows) {
        const pieces = byRow.get(row);
        const count = pieces.reduce((sum, piece) => sum + piece.length / 2, 0);
        if (
          body.routes.length >= tileMaxRoutes ||
          points + count > TILE_MAX_POINTS
        ) {
          body.truncated = true;
          continue;
        }
        points += count;
        const lines = pieces.map((piece) => {
          const line = new Array(piece.length / 2);
          for (let k = 0; k < piece.length; k += 2)
            line[k / 2] = [
              round5(piece[k] / WALK_UNITS_PER_DEGREE - 180),
              round5(piece[k + 1] / WALK_UNITS_PER_DEGREE - 90),
            ];
          return line;
        });
        const evidence = walkEvidenceOfCode(value.evidence[row]);
        const route = {
          id: walkRouteId(value.ids[row]),
          class: classOf(value, row),
          name: nameOf(value, row),
          evidence,
        };
        // Other evidence passes through: a start is a point and no lines;
        // stops come beside the lines, from the route's card.
        if (evidence === WALK_EVIDENCE.start) route.start = lines[0][0];
        else {
          route.lines = lines;
          if (evidence === WALK_EVIDENCE.stops)
            route.stops = card(value, row).stops.map(({ lon, lat }) => [
              round5(lon),
              round5(lat),
            ]);
        }
        body.routes.push(route);
      }
      return { status: 200, etag: value.id, body };
    },

    /** One route: its card, its full-resolution lines and its stops. */
    route(id) {
      const relation = walkRelationId(id);
      if (relation === null)
        return fail(400, "id is a route id like 'r123456'");
      const value = open();
      if (!value) return notBuilt();
      const i = rowOf(value, relation);
      if (i < 0) return fail(404, 'No such walking route');
      const info = card(value, i);
      // A super-route is drawn by its parts (and theirs).
      const lines = [];
      const queue = [i];
      const seen = new Set();
      while (queue.length && seen.size < MAX_PARTS) {
        const row = queue.shift();
        if (seen.has(row)) continue;
        seen.add(row);
        lines.push(...ownLines(value, row));
        const children = row === i ? info.children : card(value, row).children;
        for (const child of children) {
          const childRow = rowOf(value, child);
          if (childRow >= 0) queue.push(childRow);
        }
      }
      return {
        status: 200,
        etag: value.id,
        body: {
          schema: WALKS_SCHEMA,
          id: walkRouteId(info.id),
          class: info.class,
          evidence: walkEvidenceOfCode(value.evidence[i]),
          name: displayName(info.name, info.nameEn),
          ...(info.nameEn && info.name && info.name !== info.nameEn
            ? { nameLocal: info.name }
            : {}),
          network: info.network,
          operator: info.operator,
          website: info.website,
          wikidata: info.wikidata,
          wikipedia: info.wikipedia,
          distanceKm: info.distanceKm,
          lengthM: info.lengthM,
          // Left out of lengthM: side-role ways and parts (0 when none).
          sideLengthM: info.sideLengthM ?? 0,
          nodeNetwork: info.nodeNetwork === true,
          parent: parentOf(value, info),
          bbox: info.bbox,
          parts: info.parts,
          roundtrip: info.roundtrip,
          lines,
          stops: info.stops.map(({ lon, lat, role }) => ({
            lon: round5(lon),
            lat: round5(lat),
            role,
          })),
          attribution: WALKS_ATTRIBUTION,
        },
      };
    },

    /** Routes whose name holds q (accents ignored), nearest (lat, lon) first. */
    search(q, { lat = null, lon = null } = {}) {
      const needle = foldWalkName(q);
      if (needle.length < 2) return fail(400, 'q is at least 2 letters');
      const value = open();
      if (!value) return notBuilt();
      value.folded ||= value.names.map(
        (name, i) => `${foldWalkName(name)}\t${foldWalkName(value.namesEn[i])}`,
      );
      const near = Number.isFinite(lat) && Number.isFinite(lon);
      const found = [];
      for (let i = 0; i < value.folded.length; i++) {
        if (!value.folded[i].includes(needle)) continue;
        const [w, s, e, n] = value.boxes.subarray(i * 4, i * 4 + 4);
        const distance = near
          ? Math.hypot(
              ((w + e) / 2 - lon) * Math.cos((lat * Math.PI) / 180),
              (s + n) / 2 - lat,
            )
          : 0;
        found.push({ i, distance, starts: value.folded[i].startsWith(needle) });
      }
      found.sort((a, b) =>
        near
          ? a.distance - b.distance || a.i - b.i
          : b.starts - a.starts ||
            value.classes[a.i] - value.classes[b.i] ||
            a.i - b.i,
      );
      const routes = found.slice(0, SEARCH_LIMIT).map(({ i }) => {
        const info = card(value, i);
        return {
          id: walkRouteId(value.ids[i]),
          class: classOf(value, i),
          name: nameOf(value, i),
          bbox: info.bbox,
          lengthM: info.lengthM,
        };
      });
      return {
        status: 200,
        body: { schema: WALKS_SCHEMA, q: String(q), routes },
      };
    },
  };
}
