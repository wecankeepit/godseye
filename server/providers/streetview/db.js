// Personal fork: the local database behind the Street View indoor provider.
import fs from 'node:fs/promises';
import path from 'node:path';

/** Default home: one JSON file per table under .gev-cache/streetview-indoor/. */
export const INDOOR_DB_DIR = path.join('.gev-cache', 'streetview-indoor');

/**
 * Google Maps Platform terms: Google content may be cached at most 30 days;
 * Place IDs may be kept indefinitely. Panoramas older than this are dropped,
 * and a place keeps only its id (plus when this app first saw it) once its
 * name and coordinates are older than this.
 */
export const PANO_RETENTION_DAYS = 30;
/** Panoramas this old are re-checked by the sweep before they expire. */
export const PANO_RECHECK_DAYS = 25;
/** A cell's search by a type group is not repeated for this long. */
export const CELL_RETENTION_DAYS = 30;
/**
 * The search groups a cell can be marked with: the Places type groups (g0,
 * g1, …) and the opt-in grid. A row from before groups (probedAt only) counts
 * as every group done then.
 */
export const ALL_CELL_GROUPS = Object.freeze(['g0', 'g1', 'grid']);
/** Stored search targets (Places results and grid points) still to check. */
export const MAX_TARGETS = 20_000;

const DAY_MS = 86_400_000;

/** Size bounds: the oldest rows go first. */
export const MAX_PANOS = 50_000;
export const MAX_PLACES = 50_000;
export const MAX_CELLS = 100_000;

/** Side of a probe cell, metres. */
export const CELL_SIZE_M = 250;
const M_PER_DEG_LAT = 110_540;
const M_PER_DEG_LON = 111_320;

/** The ~250 m cell holding a point, as a stable `row:col` key. */
export function cellKey(lat, lon) {
  const latStep = CELL_SIZE_M / M_PER_DEG_LAT;
  const row = Math.floor(lat / latStep);
  const centreLat = (row + 0.5) * latStep;
  const lonStep =
    CELL_SIZE_M /
    (M_PER_DEG_LON * Math.max(0.01, Math.cos((centreLat * Math.PI) / 180)));
  const col = Math.floor(lon / lonStep);
  return `${row}:${col}`;
}

/** Keys of the cells a circle touches (sampled every half cell). */
export function cellsInCircle(lat, lon, radiusM) {
  const keys = new Set([cellKey(lat, lon)]);
  const step = CELL_SIZE_M / 2;
  const cosLat = Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  for (let dy = -radiusM; dy <= radiusM; dy += step) {
    for (let dx = -radiusM; dx <= radiusM; dx += step) {
      if (Math.hypot(dx, dy) > radiusM) continue;
      keys.add(
        cellKey(lat + dy / M_PER_DEG_LAT, lon + dx / (M_PER_DEG_LON * cosLat)),
      );
    }
  }
  return [...keys];
}

/** Metres between two {lat, lon} points (equirectangular; street scale). */
export function metresBetween(a, b) {
  const lat = (((a.lat + b.lat) / 2) * Math.PI) / 180;
  let dLon = b.lon - a.lon;
  if (dLon > 180) dLon -= 360;
  if (dLon < -180) dLon += 360;
  return Math.hypot(
    dLon * M_PER_DEG_LON * Math.cos(lat),
    (b.lat - a.lat) * M_PER_DEG_LAT,
  );
}

const finite = (value) => Number.isFinite(value);
const isPanoId = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{10,64}$/.test(value);

function readRows(raw, key, valid) {
  const rows = Array.isArray(raw?.[key]) ? raw[key] : [];
  return rows.filter(valid);
}

/** Write JSON via a temp file and rename, so a crash never leaves half a file. */
async function writeJsonAtomic(file, value) {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(value), 'utf8');
  try {
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Keep the newest `max` entries of a Map by `field`. */
function trimMap(map, max, field) {
  if (map.size <= max) return;
  const ordered = [...map.entries()].sort(
    (a, b) => (a[1][field] || 0) - (b[1][field] || 0),
  );
  for (const [key] of ordered.slice(0, map.size - max)) map.delete(key);
}

/**
 * The indoor database: places (permanent ids), panoramas (≤30 days), probed
 * cells and today's request usage. Mutations mark it dirty; `save()` writes
 * the changed tables atomically, one save at a time.
 */
export function createIndoorDb({ dir = INDOOR_DB_DIR, now = Date.now } = {}) {
  /** placeId → {placeId, firstSeen, lastHitAt, name?, lat?, lon?, detailsAt?} */
  const places = new Map();
  /**
   * panoId → {panoId, placeId, lat, lon, date, copyright, foundAt, checkedAt,
   * method, kind, name?, linkIds?, linksAt?}. linkIds: the panoramas Google
   * links it to (Map Tiles metadata), absent while unknown.
   */
  const panos = new Map();
  /** cellKey → {groupId: searchedAt}: which searches covered the cell, when. */
  const cells = new Map();
  /**
   * targetId → {id, cell, lat, lon, method, placeId?, name?, addedAt}: what a
   * completed search found and is not checked yet (Google content: 30 days).
   */
  const targets = new Map();
  /** panoId → seenAt: linked panoramas that are Google's outdoor imagery. */
  const outdoor = new Map();
  let usage = { day: '', metadata: 0, places: 0, placesRefused: 0, links: 0 };
  const dirty = new Set();
  let saving = null;
  let again = false;

  const file = (name) => path.join(dir, `${name}.json`);
  const today = () => new Date(now()).toISOString().slice(0, 10);

  function rollUsage() {
    const day = today();
    if (usage.day !== day) {
      usage = { day, metadata: 0, places: 0, placesRefused: 0, links: 0 };
      dirty.add('usage');
    }
    return usage;
  }

  /** Enforce the retention rules on what is in memory. */
  function expire() {
    const t = now();
    const panoCutoff = t - PANO_RETENTION_DAYS * DAY_MS;
    for (const [id, pano] of panos)
      if (!(pano.checkedAt >= panoCutoff)) {
        panos.delete(id);
        dirty.add('panos');
      }
    for (const place of places.values())
      if (place.detailsAt !== undefined && !(place.detailsAt >= panoCutoff)) {
        delete place.name;
        delete place.lat;
        delete place.lon;
        delete place.detailsAt;
        dirty.add('places');
      }
    for (const [id, seenAt] of outdoor)
      if (!(seenAt >= panoCutoff)) {
        outdoor.delete(id);
        dirty.add('outdoor');
      }
    const cellCutoff = t - CELL_RETENTION_DAYS * DAY_MS;
    for (const [key, groups] of cells) {
      for (const [group, at] of Object.entries(groups))
        if (!(at >= cellCutoff)) {
          delete groups[group];
          dirty.add('cells');
        }
      if (!Object.keys(groups).length) {
        cells.delete(key);
        dirty.add('cells');
      }
    }
    for (const [id, target] of targets)
      if (!(target.addedAt >= panoCutoff)) {
        targets.delete(id);
        dirty.add('targets');
      }
  }

  /** The newest mark of a cell (for trimming). */
  const newest = (groups) => Math.max(0, ...Object.values(groups));

  async function load() {
    const [rawPlaces, rawPanos, rawCells, rawUsage, rawOutdoor, rawTargets] =
      await Promise.all(
        ['places', 'panos', 'cells', 'usage', 'outdoor', 'targets'].map(
          (name) => readJson(file(name)),
        ),
      );
    places.clear();
    panos.clear();
    cells.clear();
    outdoor.clear();
    targets.clear();
    for (const row of readRows(
      rawPlaces,
      'places',
      (r) => typeof r?.placeId === 'string' && r.placeId.length <= 512,
    ))
      places.set(row.placeId, { ...row });
    for (const row of readRows(
      rawPanos,
      'panos',
      (r) =>
        isPanoId(r?.panoId) &&
        finite(r.lat) &&
        finite(r.lon) &&
        finite(r.checkedAt),
    ))
      panos.set(row.panoId, { ...row });
    for (const row of readRows(
      rawCells,
      'cells',
      (r) =>
        typeof r?.key === 'string' &&
        (finite(r.probedAt) || (r.groups && typeof r.groups === 'object')),
    )) {
      const groups = {};
      if (finite(row.probedAt))
        for (const group of ALL_CELL_GROUPS) groups[group] = row.probedAt;
      for (const [group, at] of Object.entries(row.groups || {}))
        if (/^(g\d{1,2}|grid)$/.test(group) && finite(at)) groups[group] = at;
      cells.set(row.key, groups);
    }
    for (const row of readRows(
      rawTargets,
      'targets',
      (r) =>
        typeof r?.id === 'string' &&
        typeof r.cell === 'string' &&
        finite(r.lat) &&
        finite(r.lon) &&
        finite(r.addedAt),
    ))
      targets.set(row.id, { ...row });
    for (const row of readRows(
      rawOutdoor,
      'outdoor',
      (r) => isPanoId(r?.panoId) && finite(r.seenAt),
    ))
      outdoor.set(row.panoId, row.seenAt);
    if (rawUsage && typeof rawUsage.day === 'string')
      usage = {
        day: rawUsage.day,
        metadata: Number(rawUsage.metadata) || 0,
        places: Number(rawUsage.places) || 0,
        placesRefused: Number(rawUsage.placesRefused) || 0,
        links: Number(rawUsage.links) || 0,
      };
    expire();
    rollUsage();
  }

  function snapshot(name) {
    if (name === 'places') return { version: 1, places: [...places.values()] };
    if (name === 'panos') return { version: 1, panos: [...panos.values()] };
    if (name === 'cells')
      return {
        version: 2,
        cells: [...cells].map(([key, groups]) => ({ key, groups })),
      };
    if (name === 'targets')
      return { version: 1, targets: [...targets.values()] };
    if (name === 'outdoor')
      return {
        version: 1,
        outdoor: [...outdoor].map(([panoId, seenAt]) => ({ panoId, seenAt })),
      };
    return usage;
  }

  async function writeDirty() {
    const names = [...dirty];
    dirty.clear();
    if (!names.length) return;
    await fs.mkdir(dir, { recursive: true });
    for (const name of names) {
      try {
        await writeJsonAtomic(file(name), snapshot(name));
      } catch (error) {
        dirty.add(name);
        throw error;
      }
    }
  }

  /** Write every changed table; overlapping calls coalesce into one more pass. */
  async function save() {
    if (saving) {
      again = true;
      return saving;
    }
    saving = (async () => {
      try {
        do {
          again = false;
          await writeDirty();
        } while (again || dirty.size);
      } finally {
        saving = null;
      }
    })();
    return saving;
  }

  return {
    load,
    save,
    expire,
    dir,

    usage: () => ({ ...rollUsage() }),
    countRequest(kind, n = 1) {
      const current = rollUsage();
      current[kind] = (current[kind] || 0) + n;
      dirty.add('usage');
    },

    /** When any search last covered a cell, or null. */
    cellProbedAt: (key) => (cells.has(key) ? newest(cells.get(key)) : null),
    /** Whether a cell was searched by a group within the last 30 days. */
    cellHasGroup(key, group) {
      const at = cells.get(key)?.[group];
      return at >= now() - CELL_RETENTION_DAYS * DAY_MS;
    },
    /** The cells some of `required` groups have not searched (within 30 days). */
    unprobedCells(keys, required = ['g0', 'g1']) {
      const cutoff = now() - CELL_RETENTION_DAYS * DAY_MS;
      return keys.filter((key) => {
        const groups = cells.get(key);
        return !required.every((group) => groups?.[group] >= cutoff);
      });
    },
    /** Mark cells searched by these groups now (every group by default). */
    markCells(keys, groups = ALL_CELL_GROUPS) {
      const t = now();
      for (const key of keys) {
        const marks = { ...cells.get(key) };
        for (const group of groups) marks[group] = t;
        cells.delete(key);
        cells.set(key, marks);
      }
      if (cells.size > MAX_CELLS) {
        const ordered = [...cells].sort((a, b) => newest(a[1]) - newest(b[1]));
        for (const [key] of ordered.slice(0, cells.size - MAX_CELLS))
          cells.delete(key);
      }
      dirty.add('cells');
    },

    /** Store search targets to check (an id already stored is kept). */
    addTargets(list) {
      const t = now();
      let added = 0;
      for (const target of list) {
        if (!finite(target?.lat) || !finite(target?.lon)) continue;
        const id =
          target.method === 'poi' && target.placeId
            ? `poi:${target.placeId}`
            : `${target.method}:${target.lat.toFixed(6)},${target.lon.toFixed(6)}`;
        if (targets.has(id)) continue;
        targets.set(id, {
          id,
          cell: cellKey(target.lat, target.lon),
          lat: target.lat,
          lon: target.lon,
          method: target.method,
          ...(target.placeId ? { placeId: String(target.placeId) } : {}),
          ...(target.name ? { name: String(target.name).slice(0, 200) } : {}),
          addedAt: t,
        });
        added++;
      }
      if (targets.size > MAX_TARGETS) {
        const ordered = [...targets.values()].sort(
          (a, b) => a.addedAt - b.addedAt,
        );
        for (const old of ordered.slice(0, targets.size - MAX_TARGETS))
          targets.delete(old.id);
      }
      if (added) dirty.add('targets');
      return added;
    },
    /** Stored targets within `radiusM` of a point, nearest first (all without one). */
    pendingTargets(centre = null, radiusM = Infinity) {
      const out = [];
      for (const target of targets.values()) {
        const d = centre ? metresBetween(centre, target) : 0;
        if (d <= radiusM) out.push({ target, d });
      }
      out.sort((a, b) => a.d - b.d || a.target.addedAt - b.target.addedAt);
      return out.map(({ target }) => target);
    },
    dropTarget(id) {
      if (targets.delete(id)) dirty.add('targets');
    },

    getPano: (panoId) => panos.get(panoId) || null,
    allPanos: () => [...panos.values()],
    putPano(row) {
      if (!isPanoId(row?.panoId) || !finite(row.lat) || !finite(row.lon))
        return false;
      const previous = panos.get(row.panoId);
      panos.set(row.panoId, {
        ...previous,
        ...row,
        foundAt: previous?.foundAt ?? row.foundAt ?? now(),
      });
      trimMap(panos, MAX_PANOS, 'checkedAt');
      dirty.add('panos');
      return !previous;
    },
    dropPano(panoId) {
      if (panos.delete(panoId)) dirty.add('panos');
    },
    /** A kept panorama's links (panorama ids), as Google answered them now. */
    setLinks(panoId, linkIds) {
      const pano = panos.get(panoId);
      if (!pano) return;
      pano.linkIds = linkIds.filter(isPanoId).slice(0, 64);
      pano.linksAt = now();
      dirty.add('panos');
    },
    /** A linked panorama that is Google's outdoor imagery (kept 30 days). */
    markOutdoor(panoId) {
      if (!isPanoId(panoId)) return;
      outdoor.set(panoId, now());
      if (outdoor.size > MAX_PANOS) {
        const ordered = [...outdoor].sort((a, b) => a[1] - b[1]);
        for (const [id] of ordered.slice(0, outdoor.size - MAX_PANOS))
          outdoor.delete(id);
      }
      dirty.add('outdoor');
    },
    isOutdoor: (panoId) => outdoor.has(panoId),

    getPlace: (placeId) => places.get(placeId) || null,
    putPlace({ placeId, name, lat, lon }) {
      if (typeof placeId !== 'string' || !placeId) return;
      const t = now();
      const previous = places.get(placeId);
      places.set(placeId, {
        placeId,
        firstSeen: previous?.firstSeen ?? t,
        lastHitAt: t,
        ...(name ? { name: String(name).slice(0, 200) } : {}),
        ...(finite(lat) && finite(lon) ? { lat, lon, detailsAt: t } : {}),
      });
      trimMap(places, MAX_PLACES, 'lastHitAt');
      dirty.add('places');
    },

    /** Panoramas within `radiusM` of a point, nearest first. */
    hitsNear({ lat, lon }, radiusM) {
      const out = [];
      for (const pano of panos.values()) {
        const d = metresBetween({ lat, lon }, pano);
        if (d <= radiusM) out.push({ pano, d });
      }
      out.sort((a, b) => a.d - b.d);
      return out.map(({ pano }) => {
        const place = pano.placeId ? places.get(pano.placeId) : null;
        return {
          placeId: pano.placeId || null,
          name: pano.name || place?.name || null,
          lat: pano.lat,
          lon: pano.lon,
          panoId: pano.panoId,
          panoDate: pano.date || null,
          copyright: pano.copyright || null,
          foundAt: pano.foundAt,
          checkedAt: pano.checkedAt,
          method: pano.method || null,
          kind: pano.kind || null,
        };
      });
    },

    counts: () => ({
      places: places.size,
      panos: panos.size,
      cells: cells.size,
      outdoor: outdoor.size,
      targets: targets.size,
    }),
  };
}
