// Personal fork: the Walking Tours layer's build (docs/WALKING-TOURS-
// PLAN.md, "Build (phase 1)"): from the fetched relations (fetch.mjs) to
// what /api/walks serves. Not part of upstream God's Eye View.
//
// build/<id>/ holds, for N routes in id order (a route's index is its row):
//   ids.f64       its OSM relation id
//   class.u8      its drawn class code (src/data/walks.js: the higher of
//                 its own and its parents')
//   box.f32       w, s, e, n
//   parent.i32    the row of the route it is a part of, or -1
//   names.txt     "name\tname:en" a line
//   cards.jsonl, cards.off (f64 × N+1)   each route's card
//   lines.bin, lines.off (f64 × N), lines.len (u32 × N)   each route's
//                 own ways at full resolution: varuint ways, then per way
//                 varuint points and zigzag varint deltas of 1e-6° (lon, lat)
//   band<n>.lvl   a band's lines cut into its lon/lat tiles (the Rivers
//                 level file format, server/providers/riversV2/levelFile.js:
//                 a piece's "order" is its route's row, its points whole
//                 units of 1e-5° from (−180°, −90°), a tile's key y × across
//                 + x)
//   manifest.json
// current.json in the walks directory names the build the server reads.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readBatch, readIndex } from './fetch.mjs';
import {
  createLevelWriter,
  encodePiece,
  pushVarUint,
  zigzag,
} from '../../server/providers/riversV2/levelFile.js';
import { simplify } from '../rivers/levels.mjs';
import {
  WALKS_ATTRIBUTION,
  WALKS_FORMAT,
  WALK_EVIDENCE_CODES,
  WALKS_LICENSE,
  WALK_BANDS,
  WALK_CLASSES,
  higherWalkClass,
  walkClass,
  WALK_UNITS_PER_DEGREE,
  walkTileCounts,
} from '../../src/data/walks.js';
import { classifyWalk, isTransitConnection } from '../../src/data/walkClass.js';

export const WALKS_BUILD_VERSION = 6;
/** Member node roles that mark a stop, kept in order. */
export const STOP_ROLES = Object.freeze(['stop', 'information', 'guidepost']);
/** Under this much free memory at any reading the build stops. */
export const BUILD_HARD_FLOOR_BYTES = 1.5 * 1024 ** 3;
/** Memory is read every this many batch files within a pass. */
export const BUILD_CHECK_FILES = 25;
/** routes, route tables, band 0 (and the full lines), 1, 2, the switch. */
export const BUILD_STAGES = 6;
/**
 * Member roles left out of a route's measured length (lengthM) and counted
 * in its sideLengthM instead: side branches among a route's ways, and
 * among a super-route's parts (a Rheinsteig's "Zuwege" are approach parts:
 * 568 km with them, 314 km without, about 320 km signed).
 */
export const SIDE_ROLES = Object.freeze(
  new Set(['alternative', 'alternate', 'approach', 'connection', 'excursion']),
);
/**
 * A node network's segment (network:type=node_network: the Benelux
 * knooppunten and the like, one relation between two numbered junctions,
 * 36% of all routes) is a local route by itself; a parent route still lifts
 * it as any part. Drawn regional they filled 2° tiles with up to 35,000
 * routes.
 */
export const isNodeNetwork = (tags) =>
  String(tags?.['network:type'] || '') === 'node_network';
/**
 * The exception (agreed 2026-11-24): a node-network relation of an
 * international or national network (network=iwn or nwn) keeps its own
 * class. These are whole long trails with a mistagged network:type
 * (Padjelantaleden, Monaghan Way, GR 36A): 4 relations in the first
 * worldwide build.
 */
export const keepsOwnClass = (tags) =>
  /^(iwn|nwn)$/i.test(String(tags?.network || '').trim());
const METRES_PER_DEGREE = 111_320;
const EARTH_RADIUS_M = 6371008.8;

const haversine = (lon1, lat1, lon2, lat2) => {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
};

/** A way's length in metres from its 1e-6° points. */
export function wayLength(points) {
  let total = 0;
  for (let i = 2; i < points.length; i += 2)
    total += haversine(
      points[i - 2] / 1e6,
      points[i - 1] / 1e6,
      points[i] / 1e6,
      points[i + 1] / 1e6,
    );
  return total;
}

/**
 * Ways joined where they meet end to end (the same point at an end of
 * each), reversed as needed: a route's ways as the fewest chains, so a
 * tile holds a line rather than its many ways. Points are [lon, lat, …].
 * @param {number[][]} ways
 * @returns {number[][]}
 */
export function mergeWays(ways) {
  const keyOf = (line, end) =>
    end
      ? `${line[line.length - 2]},${line[line.length - 1]}`
      : `${line[0]},${line[1]}`;
  const reverse = (line) => {
    const out = new Array(line.length);
    for (let i = 0; i < line.length; i += 2) {
      out[line.length - 2 - i] = line[i];
      out[line.length - 1 - i] = line[i + 1];
    }
    return out;
  };
  const left = ways.filter((way) => way.length >= 4).map((way) => [...way]);
  const ends = new Map();
  const add = (i, end) => {
    const key = keyOf(left[i], end);
    let list = ends.get(key);
    if (!list) ends.set(key, (list = []));
    list.push(i);
  };
  left.forEach((_, i) => {
    add(i, false);
    add(i, true);
  });
  const used = new Uint8Array(left.length);
  const take = (key, self) => {
    for (const j of ends.get(key) || [])
      if (!used[j] && j !== self) {
        used[j] = 1;
        return left[j];
      }
    return null;
  };
  const chains = [];
  for (let i = 0; i < left.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    let chain = left[i];
    // Grow at the end, then at the start.
    for (
      let next = take(keyOf(chain, true), i);
      next;
      next = take(keyOf(chain, true), i)
    ) {
      const fits = keyOf(next, false) === keyOf(chain, true);
      chain = chain.concat((fits ? next : reverse(next)).slice(2));
    }
    for (
      let next = take(keyOf(chain, false), i);
      next;
      next = take(keyOf(chain, false), i)
    ) {
      const fits = keyOf(next, true) === keyOf(chain, false);
      chain = (fits ? next : reverse(next)).slice(0, -2).concat(chain);
    }
    chains.push(chain);
  }
  return chains;
}

/**
 * Cut a line (whole units, [x, y, …]) into square tiles of `size` units:
 * each tile gets the runs of consecutive segments that touch it, so a
 * segment crossing a tile edge is in both tiles, whole.
 * @param {(tx: number, ty: number, run: number[]) => void} onRun
 */
export function splitIntoTiles(coords, size, onRun) {
  const tileOf = (value) => Math.floor(value / size);
  const segments = coords.length / 2 - 1;
  const open = new Map();
  for (let segment = 0; segment < segments; segment++) {
    const x0 = coords[segment * 2];
    const y0 = coords[segment * 2 + 1];
    const x1 = coords[segment * 2 + 2];
    const y1 = coords[segment * 2 + 3];
    for (
      let ty = tileOf(Math.min(y0, y1));
      ty <= tileOf(Math.max(y0, y1));
      ty++
    )
      for (
        let tx = tileOf(Math.min(x0, x1));
        tx <= tileOf(Math.max(x0, x1));
        tx++
      ) {
        const key = `${tx},${ty}`;
        let tile = open.get(key);
        if (!tile) open.set(key, (tile = { tx, ty, runs: [], last: -2 }));
        if (tile.last === segment - 1)
          tile.runs[tile.runs.length - 1].push(x1, y1);
        else tile.runs.push([x0, y0, x1, y1]);
        tile.last = segment;
      }
  }
  for (const tile of open.values())
    for (const run of tile.runs) onRun(tile.tx, tile.ty, run);
}

/**
 * Every relation kept and still listed, once (its latest fetch), as
 * visit(relation); the batch files are read one at a time.
 */
export function eachRelation(rawDir, visit, { onFiles = null } = {}) {
  const index = readIndex(rawDir);
  const { ids } = JSON.parse(
    fs.readFileSync(path.join(rawDir, 'ids.json'), 'utf8'),
  );
  const byFile = new Map();
  for (const id of ids) {
    const entry = index[id];
    if (!entry) continue;
    let set = byFile.get(entry[0]);
    if (!set) byFile.set(entry[0], (set = new Set()));
    set.add(id);
  }
  const files = [...byFile].sort(([a], [b]) => (a < b ? -1 : 1));
  let done = 0;
  for (const [file, wanted] of files) {
    for (const relation of readBatch(path.join(rawDir, 'batches', file)))
      if (wanted.has(relation.id)) {
        wanted.delete(relation.id);
        visit(relation);
      }
    // Between files: where a build reads memory and reports progress.
    if (onFiles) onFiles(++done, files.length);
  }
}

/** A build stopped for want of memory (the live build left in place). */
export class WalksBuildStopped extends Error {}

/** A route's card fields from its tags. */
function cardOf(relation) {
  const t = relation.tags;
  const distance = Number.parseFloat(
    String(t.distance || '').replace(',', '.'),
  );
  return {
    id: relation.id,
    name: t.name || t['name:en'] || t.ref || '',
    nameEn: t['name:en'] || null,
    network: t.network || null,
    operator: t.operator || null,
    website: t.website || t.url || t['contact:website'] || null,
    wikidata: /^Q\d+$/.test(t.wikidata || '') ? t.wikidata : null,
    wikipedia: t.wikipedia || null,
    ref: t.ref || null,
    from: t.from || null,
    to: t.to || null,
    route: t.route || null,
    distanceKm: Number.isFinite(distance) ? distance : null,
    roundtrip: t.roundtrip === 'yes',
  };
}

const writeVarints = (out, points) => {
  pushVarUint(out, points.length / 2);
  let lon = 0;
  let lat = 0;
  for (let i = 0; i < points.length; i += 2) {
    pushVarUint(out, zigzag(points[i] - lon));
    pushVarUint(out, zigzag(points[i + 1] - lat));
    lon = points[i];
    lat = points[i + 1];
  }
};

/**
 * Build the walks fetched into `dir`/raw into `outDir`/build/<id>/ (by
 * default `dir` itself, the directory the server reads) and point
 * `outDir`/current.json at it. It is written to build/<id>.partial and
 * renamed when whole; current.json changes only at the very end, so a build
 * that stops (or fails) leaves the live one as it was. It does not start
 * under minFreeBytes of free memory, and reads memory at every stage and
 * every BUILD_CHECK_FILES batch files: under hardFloorBytes it stops,
 * removes its partial directory and answers { stopped: 'memory' }.
 * @param {{dir: string, outDir?: string, force?: boolean, log?: Function,
 *   freeMemory?: () => number, minFreeBytes?: number,
 *   hardFloorBytes?: number}} options
 */
export function buildWalks({
  dir,
  outDir = dir,
  force = false,
  log = () => {},
  freeMemory = null,
  minFreeBytes = 2 * 1024 ** 3,
  hardFloorBytes = BUILD_HARD_FLOOR_BYTES,
}) {
  const rawDir = path.join(dir, 'raw');
  const started = Date.now();
  const id = crypto
    .createHash('sha1')
    .update(`walks ${WALKS_BUILD_VERSION}\n`)
    .update(fs.readFileSync(path.join(rawDir, 'ids.json')))
    .update(JSON.stringify(readIndex(rawDir)))
    .digest('hex')
    .slice(0, 12);
  const finalDir = path.join(outDir, 'build', id);
  const buildDir = `${finalDir}.partial`;
  const currentFile = path.join(outDir, 'current.json');
  try {
    if (
      !force &&
      JSON.parse(fs.readFileSync(currentFile, 'utf8')).build === id &&
      fs.existsSync(path.join(finalDir, 'manifest.json'))
    ) {
      log(`walks: build ${id} is current`);
      return { id, skipped: true };
    }
  } catch {
    /* no build yet */
  }
  const gb = (bytes) => (bytes / 1024 ** 3).toFixed(2);
  if (freeMemory && freeMemory() < minFreeBytes)
    throw new Error(
      `under ${(minFreeBytes / 1024 ** 3).toFixed(1)} GB free: not building`,
    );
  /** Free memory read; under the hard floor the build stops. */
  const check = (where) => {
    if (!freeMemory) return null;
    const free = freeMemory();
    if (free < hardFloorBytes)
      throw new WalksBuildStopped(
        `${gb(free)} GB free during ${where}: under ${gb(hardFloorBytes)} GB`,
      );
    return free;
  };
  const seconds = () => Math.round((Date.now() - started) / 1000);
  const stage = (n, name) => {
    const free = check(name);
    log(
      `walks: stage ${n}/${BUILD_STAGES} ${name}${free === null ? '' : `, ${gb(free)} GB free`}, ${seconds()} s`,
    );
  };
  /** Between batch files: memory read, and a line every 1,000 files. */
  const reading = (name) => ({
    onFiles: (done, total) => {
      if (done % BUILD_CHECK_FILES && done !== total) return;
      const free = check(name);
      if (done % 1000 === 0 || done === total)
        log(
          `walks: ${name}: ${done} of ${total} files${free === null ? '' : `, ${gb(free)} GB free`}, ${seconds()} s`,
        );
    },
  });
  fs.rmSync(buildDir, { recursive: true, force: true });
  fs.mkdirSync(buildDir, { recursive: true });
  let linesFd = null;
  let manifest = null;
  try {
    stage(1, 'routes: cards, classes, extents');

    // Pass 1: every route's card, own class, members and extent.
    const routes = new Map();
    // Transit connections (a transit operator's walk between stations) are
    // left out of the layer.
    let transit = 0;
    // Node-network segments, and those whose own tags made them more than local.
    let nodeNetworks = 0;
    let nodeNetworksLowered = 0;
    let nodeNetworksKept = 0;
    eachRelation(
      rawDir,
      (relation) => {
        if (isTransitConnection(relation.tags)) {
          transit++;
          return;
        }
        let w = Infinity;
        let s = Infinity;
        let e = -Infinity;
        let n = -Infinity;
        const grow = (lon, lat) => {
          if (lon < w) w = lon;
          if (lon > e) e = lon;
          if (lat < s) s = lat;
          if (lat > n) n = lat;
        };
        let length = 0;
        let side = 0;
        let wayCount = 0;
        const roles = new Map();
        for (const [t, ref, role] of relation.members)
          if (t === 'w') roles.set(ref, role);
        for (const [ref, points] of Object.entries(relation.ways)) {
          wayCount++;
          for (let i = 0; i < points.length; i += 2)
            grow(points[i] / 1e6, points[i + 1] / 1e6);
          if (SIDE_ROLES.has(roles.get(Number(ref)) || ''))
            side += wayLength(points);
          else length += wayLength(points);
        }
        const stops = [];
        for (const [t, ref, role] of relation.members)
          if (t === 'n' && STOP_ROLES.includes(role) && relation.nodes[ref]) {
            const [lon, lat] = relation.nodes[ref];
            grow(lon / 1e6, lat / 1e6);
            stops.push({ ref, role, lon: lon / 1e6, lat: lat / 1e6 });
          }
        const tagged = classifyWalk(relation.tags);
        const nodeNetwork = isNodeNetwork(relation.tags);
        const lowered = nodeNetwork && !keepsOwnClass(relation.tags);
        if (nodeNetwork) {
          nodeNetworks++;
          if (!lowered) nodeNetworksKept++;
          else if (tagged !== 'local') nodeNetworksLowered++;
        }
        const childRoles = new Map();
        for (const [t, ref, role] of relation.members)
          if (t === 'r' && !childRoles.has(ref))
            childRoles.set(ref, role || '');
        routes.set(relation.id, {
          card: cardOf(relation),
          own: lowered ? 'local' : tagged,
          nodeNetwork,
          children: [...childRoles.keys()],
          childRoles,
          box: [w, s, e, n],
          length,
          side,
          wayCount,
          stops,
        });
      },
      reading('routes'),
    );
    // Parts: a route's child routes. The card's parent is the first parent;
    // the class lift looks at every parent and the role in it.
    const parentOf = new Map();
    const parentsOf = new Map();
    for (const [routeId, route] of routes) {
      route.children = route.children.filter(
        (child) => routes.has(child) && child !== routeId,
      );
      for (const child of route.children) {
        if (!parentOf.has(child)) parentOf.set(child, routeId);
        if (!parentsOf.has(child)) parentsOf.set(child, []);
        parentsOf.get(child).push([routeId, route.childRoles.get(child)]);
      }
    }
    // A super-route's extent and length are its parts': lengthM those in a
    // main role (or none), sideLengthM the side-role parts whole and the
    // others' own side; the class drawn is the highest of a route's own and
    // its ancestors'.
    const done = new Set();
    let sideRoleRoutes = 0;
    const settle = (routeId, depth = 0) => {
      const route = routes.get(routeId);
      if (done.has(routeId) || depth > 20) return route;
      done.add(routeId);
      let sideParts = 0;
      for (const child of route.children) {
        const part = settle(child, depth + 1);
        const [w, s, e, n] = part.box;
        route.box = [
          Math.min(route.box[0], w),
          Math.min(route.box[1], s),
          Math.max(route.box[2], e),
          Math.max(route.box[3], n),
        ];
        if (route.wayCount) continue;
        if (SIDE_ROLES.has(route.childRoles.get(child))) {
          route.side += part.length + part.side;
          sideParts += part.length + part.side;
        } else {
          route.length += part.length;
          route.side += part.side;
        }
      }
      if (sideParts > 0) sideRoleRoutes++;
      return route;
    };
    for (const routeId of routes.keys()) settle(routeId);
    /**
     * The class a route is drawn in (agreed 2026-11-24): the highest of its
     * own and those of every parent where it is a main part; a side-role
     * membership (SIDE_ROLES) lifts nothing, so a Rheinsteig Zuweg keeps
     * its own class. (Until build version 5 only the first parent's chain
     * lifted, side role or not.)
     */
    const drawn = new Map();
    const drawnClass = (routeId, depth = 0) => {
      if (drawn.has(routeId)) return drawn.get(routeId);
      let cls = routes.get(routeId).own;
      drawn.set(routeId, cls); // a cycle stops here
      if (depth < 20)
        for (const [up, role] of parentsOf.get(routeId) || [])
          if (!SIDE_ROLES.has(role))
            cls = higherWalkClass(cls, drawnClass(up, depth + 1));
      drawn.set(routeId, cls);
      return cls;
    };
    /** The lift until version 5, to count what the side-role rule changed. */
    const firstParentClass = (routeId) => {
      let cls = routes.get(routeId).own;
      const seen = new Set([routeId]);
      for (
        let up = parentOf.get(routeId);
        up && !seen.has(up);
        up = parentOf.get(up)
      ) {
        seen.add(up);
        cls = higherWalkClass(cls, routes.get(up).own);
      }
      return cls;
    };
    const liftChanged = { lower: 0, higher: 0 };

    stage(2, 'route tables');
    const order = [...routes.keys()].sort((a, b) => a - b);
    const row = new Map(order.map((routeId, i) => [routeId, i]));
    const count = order.length;
    const ids = new Float64Array(count);
    const classes = new Uint8Array(count);
    const boxes = new Float32Array(count * 4);
    // lengthM by row: the order a capped tile keeps its routes in.
    const lengths = new Float32Array(count);
    const parents = new Int32Array(count).fill(-1);
    const names = [];
    const cardChunks = [];
    const cardOffsets = new Float64Array(count + 1);
    const byClass = Object.fromEntries(WALK_CLASSES.map((c) => [c.id, 0]));
    const evidence = { line: 0, stops: 0, start: 0 };
    let cardBytes = 0;
    let stopCount = 0;
    order.forEach((routeId, i) => {
      const route = routes.get(routeId);
      const cls = drawnClass(routeId);
      route.drawn = cls;
      // Codes rise as classes fall (heritage 1 … local 4).
      const before = walkClass(firstParentClass(routeId)).code;
      if (walkClass(cls).code > before) liftChanged.lower++;
      else if (walkClass(cls).code < before) liftChanged.higher++;
      ids[i] = routeId;
      classes[i] = walkClass(cls).code;
      lengths[i] = Math.round(route.length);
      boxes.set(
        route.box.map((v) => (Number.isFinite(v) ? v : 0)),
        i * 4,
      );
      const parent = parentOf.get(routeId);
      if (parent !== undefined) parents[i] = row.get(parent);
      names.push(
        `${route.card.name.replace(/[\t\n]/g, ' ')}\t${(route.card.nameEn || '').replace(/[\t\n]/g, ' ')}`,
      );
      byClass[cls]++;
      evidence.line++;
      stopCount += route.stops.length;
      const card = {
        ...route.card,
        class: cls,
        ownClass: route.own,
        evidence: 'line',
        lengthM: Math.round(route.length),
        sideLengthM: Math.round(route.side),
        ...(route.nodeNetwork ? { nodeNetwork: true } : {}),
        bbox: route.box.map((v) => Math.round(v * 1e5) / 1e5),
        parts: route.children.length,
        children: route.children,
        parent: parent ?? null,
        // Version 6: its membership in that first parent has a side role
        // (SIDE_ROLES); absent otherwise. The route answer's parent.side.
        ...(parent !== undefined &&
        SIDE_ROLES.has(routes.get(parent).childRoles.get(routeId))
          ? { parentSide: true }
          : {}),
        ways: route.wayCount,
        stops: route.stops,
      };
      const text = Buffer.from(`${JSON.stringify(card)}\n`);
      cardChunks.push(text);
      cardOffsets[i] = cardBytes;
      cardBytes += text.length;
    });
    cardOffsets[count] = cardBytes;
    const write = (name, data) =>
      fs.writeFileSync(path.join(buildDir, name), data);
    write('ids.f64', Buffer.from(ids.buffer));
    write('class.u8', Buffer.from(classes.buffer));
    write('box.f32', Buffer.from(boxes.buffer));
    write('length.f32', Buffer.from(lengths.buffer));
    write('parent.i32', Buffer.from(parents.buffer));
    write('names.txt', names.join('\n'));
    // Phase 1 knows every route by its line.
    write('evidence.u8', Buffer.alloc(count, WALK_EVIDENCE_CODES.line));
    write('cards.jsonl', Buffer.concat(cardChunks));
    write('cards.off', Buffer.from(cardOffsets.buffer));
    cardChunks.length = 0;
    log(
      `walks: ${count} routes, ${stopCount} stops; ${JSON.stringify(byClass)}`,
    );

    // Pass 2: the full-resolution lines, and each band's cells.
    const lineStarts = new Float64Array(count);
    const lineLengths = new Uint32Array(count);
    linesFd = fs.openSync(path.join(buildDir, 'lines.bin'), 'w');
    let linesAt = 0;
    const bandStats = [];
    WALK_BANDS.forEach((band, bandIndex) => {
      stage(
        3 + bandIndex,
        `band ${band.band}${bandIndex === 0 ? ' and the full lines' : ''}`,
      );
      const size = Math.round(band.tileDeg * WALK_UNITS_PER_DEGREE);
      const [across] = walkTileCounts(band);
      const tolerance =
        (band.toleranceM / METRES_PER_DEGREE) * WALK_UNITS_PER_DEGREE;
      const cells = new Map();
      let pieces = 0;
      let points = 0;
      eachRelation(
        rawDir,
        (relation) => {
          const i = row.get(relation.id);
          if (i === undefined) return;
          if (bandIndex === 0) {
            const out = [];
            const chains = mergeWays(Object.values(relation.ways));
            pushVarUint(out, chains.length);
            for (const chain of chains) writeVarints(out, chain);
            const bytes = Buffer.from(out);
            fs.writeSync(linesFd, bytes, 0, bytes.length, linesAt);
            lineStarts[i] = linesAt;
            lineLengths[i] = bytes.length;
            linesAt += bytes.length;
          }
          if (!band.classes.includes(routes.get(relation.id).drawn)) return;
          for (const way of mergeWays(Object.values(relation.ways))) {
            // 1e-6° → whole units of 1e-5° from (−180°, −90°).
            const units = new Float64Array(way.length);
            for (let k = 0; k < way.length; k += 2) {
              units[k] = Math.round(
                (way[k] / 1e6 + 180) * WALK_UNITS_PER_DEGREE,
              );
              units[k + 1] = Math.round(
                (way[k + 1] / 1e6 + 90) * WALK_UNITS_PER_DEGREE,
              );
            }
            const keep = simplify(units, tolerance);
            const coords = [];
            for (let k = 0; k < keep.length; k++) {
              if (!keep[k]) continue;
              const x = units[k * 2];
              const y = units[k * 2 + 1];
              if (
                coords.length &&
                coords[coords.length - 2] === x &&
                coords[coords.length - 1] === y
              )
                continue;
              coords.push(x, y);
            }
            if (coords.length < 4) continue;
            splitIntoTiles(coords, size, (tx, ty, run) => {
              const key = ty * across + tx;
              let list = cells.get(key);
              if (!list) cells.set(key, (list = []));
              list.push(encodePiece(i, run, tx * size, ty * size));
              pieces++;
              points += run.length / 2;
            });
          }
        },
        reading(`band ${band.band}`),
      );
      if (bandIndex === 0) {
        fs.closeSync(linesFd);
        linesFd = null;
        write('lines.off', Buffer.from(lineStarts.buffer));
        write('lines.len', Buffer.from(lineLengths.buffer));
      }
      const writer = createLevelWriter(
        path.join(buildDir, `band${band.band}.lvl`),
      );
      try {
        for (const key of [...cells.keys()].sort((a, b) => a - b))
          writer.addCell(key, Buffer.concat(cells.get(key)));
        const header = writer.finish({
          band: band.band,
          tileDeg: band.tileDeg,
          unitsPerDegree: WALK_UNITS_PER_DEGREE,
          across,
          pieces,
          points,
        });
        bandStats.push({
          band: band.band,
          cells: header.cells,
          pieces,
          points,
          bytes: header.bytes,
        });
        log(
          `walks: band ${band.band}: ${header.cells} tiles, ${pieces} pieces, ${points} points, ${(header.bytes / 1e6).toFixed(1)} MB`,
        );
      } catch (error) {
        writer.abort();
        throw error;
      }
    });

    stage(BUILD_STAGES, 'manifest and switch');
    const listing = JSON.parse(
      fs.readFileSync(path.join(rawDir, 'ids.json'), 'utf8'),
    );
    let bytes = 0;
    for (const file of fs.readdirSync(buildDir))
      bytes += fs.statSync(path.join(buildDir, file)).size;
    manifest = {
      format: WALKS_FORMAT,
      version: WALKS_BUILD_VERSION,
      id,
      builtAt: new Date().toISOString(),
      osmBase: listing.osmBase,
      scope: listing.scope,
      box: listing.box,
      routes: count,
      stops: stopCount,
      byClass,
      byEvidence: evidence,
      excluded: { transit },
      rules: {
        // network:type=node_network: own class local (a parent still lifts).
        // network=iwn/nwn keep their own class (kept).
        nodeNetwork: {
          relations: nodeNetworks,
          lowered: nodeNetworksLowered,
          kept: nodeNetworksKept,
        },
        // Parts in these roles counted in sideLengthM, not lengthM.
        sideRoles: { roles: [...SIDE_ROLES], superRoutes: sideRoleRoutes },
        // Parts whose class the side-aware lift changed from the first
        // parent's chain (lower: no longer lifted through a side role;
        // higher: lifted by a later parent where they are a main part).
        lift: liftChanged,
      },
      bands: bandStats,
      bytes: bytes + 1000,
      seconds: Math.round((Date.now() - started) / 1000),
      attribution: WALKS_ATTRIBUTION,
      license: WALKS_LICENSE,
    };
    write('manifest.json', JSON.stringify(manifest, null, 2));
    // The whole build takes its name. Built again under the same id
    // (--force): the old one is set aside first, and if the server holds it
    // open, it stays and this one goes.
    if (fs.existsSync(finalDir)) {
      const aside = `${finalDir}.old`;
      fs.rmSync(aside, { recursive: true, force: true });
      try {
        fs.renameSync(finalDir, aside);
      } catch (error) {
        log(
          `walks: build ${id} is in use (${error.code || error.message}); the one there is kept`,
        );
        fs.rmSync(buildDir, { recursive: true, force: true });
        return { id, skipped: true };
      }
    }
    fs.renameSync(buildDir, finalDir);
  } catch (error) {
    if (linesFd !== null)
      try {
        fs.closeSync(linesFd);
      } catch {
        /* closed */
      }
    fs.rmSync(buildDir, { recursive: true, force: true });
    if (!(error instanceof WalksBuildStopped)) throw error;
    log(`walks: build stopped: ${error.message}; the live build is unchanged`);
    return { id, stopped: 'memory', reason: error.message };
  }
  const temporary = `${currentFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ build: id }));
  fs.renameSync(temporary, currentFile);
  // Older builds go once the new one is current (one the server still
  // holds open stays until the next build).
  for (const old of fs.readdirSync(path.join(outDir, 'build')))
    if (old !== id)
      try {
        fs.rmSync(path.join(outDir, 'build', old), {
          recursive: true,
          force: true,
        });
      } catch (error) {
        log(
          `walks: build ${old} kept for now (${error.code || error.message})`,
        );
      }
  return { id, manifest };
}
