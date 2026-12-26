import * as Cesium from 'cesium';
import { t } from '../../i18n/index.js';
import { WALK_CLASSES, WALK_CLASS_STYLE } from './classes.js';
import { walksStore } from './store.js';
import {
  bandFor,
  createWalksSource,
  inTile,
  isNoData,
  tileBox,
  aroundView,
  thinLines,
  THIN_MAX_POINTS,
  tileKey,
  tilesFor,
  toCatalog,
} from './source.js';
import { createHorizonCull, horizonTest } from '../../data/horizonCull.js';
import {
  cardModel,
  createWalkCard,
  listModel,
  LIST_MAX,
  rowControls,
} from './presentation.js';

export { WALKS_PARAM } from './store.js';

/**
 * Personal fork: the Walking Tours layer (ANALYSIS in the DATA LAYERS panel,
 * beside Rivers; docs/WALKING-TOURS-PLAN.md). The world's walking routes
 * from OpenStreetMap, built into tiles by `npm run walks:build` and served
 * by /api/walks: lines coloured by class (heritage and city walks, long-
 * distance, regional, local), each class from the zoom its band starts at.
 * A route whose stops are published and whose line is ours is dashed with
 * its stops; one known only by its meeting point is a pin. Hovering a route
 * lights all of it; a click opens its card; a double click flies to it. The
 * row has a switch per class and the count of each in view; the state rides
 * in the share link as `wt`.
 *
 * Lines are ground polylines (primitives, not entities), so Cesium's stock
 * double click never tracks one.
 */

export const WALKING_TOURS_LAYER_ID = 'walking-tours';
export const WALKS_OVERLAY_SOURCE = 'walking-tours';
export const WALKS_PICK_PREFIX = 'walks:';
/** The view is asked again this long after the camera stops. */
export const VIEW_DEBOUNCE_MS = 250;
/** A hover is picked at most this often (ms). */
export const HOVER_PICK_MS = 60;
/** A second pick of the same route this soon is the double click's. */
export const REPEAT_PICK_MS = 500;
/** Route names are labelled below this height, at most LABEL_LIMIT of them. */
export const LABEL_MAX_HEIGHT_M = 150_000;
export const LABEL_LIMIT = 14;
/** A lit longer trail is thinned again when the height changes this much. */
export const THIN_AGAIN_RATIO = 2;
/** ... or when the view has moved this much of a screen. */
export const THIN_AGAIN_SHIFT = 0.5;
/** Around the view, this many screens are lit as finely as the view. */
export const THIN_MARGIN_SCREENS = 1;
/** A pointer this close to a route on screen is on it (px). */
export const HIT_PX = 8;
/** How wide the hovered route's glow and line are, beyond its class width. */
export const HIGHLIGHT_GLOW_PX = 6;

export const WALKS_CREDIT = Object.freeze({
  key: 'walking-tours',
  html:
    'Walking routes: © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors, ' +
    '<a href="https://opendatacommons.org/licenses/odbl/1-0/" target="_blank" rel="noopener">ODbL</a>',
});

/** The route a picked id names ('walks:r123#4' → 'r123'), or null. */
export function routeIdOfPick(id) {
  const text = String(id ?? '');
  if (!text.startsWith(WALKS_PICK_PREFIX)) return null;
  return text.slice(WALKS_PICK_PREFIX.length).split('#')[0] || null;
}

/** Whether boxes [w, s, e, n] meet (the view's west > east across 180°). */
export function boxesMeet(box, view) {
  if (!box || !view) return false;
  const [w, s, e, n] = box;
  const [vw, vs, ve, vn] = view;
  if (s > vn || n < vs) return false;
  if (vw <= ve) return w <= ve && e >= vw;
  return e >= vw || w <= ve;
}

/** A point's distance (px) from a screen segment a–b. */
export function segmentDistance(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length2 = dx * dx + dy * dy;
  const t = length2
    ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2))
    : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** A line's length in degrees, as a rough "how much of it is drawn". */
const lineSpan = (line) => {
  let sum = 0;
  for (let i = 1; i < line.length; i++)
    sum += Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]);
  return sum;
};

/** Where a route's name goes: the middle of its longest piece. */
export function labelPoint(lines, start = null) {
  let best = null;
  let span = -1;
  for (const line of lines) {
    const s = lineSpan(line);
    if (s > span) {
      span = s;
      best = line;
    }
  }
  if (best) return best[Math.floor(best.length / 2)];
  return start;
}

function defaultInput(viewer, cesium, { click, doubleClick, move }) {
  const handler = new cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
  handler.setInputAction(
    (event) => click(event.position),
    cesium.ScreenSpaceEventType.LEFT_CLICK,
  );
  handler.setInputAction(
    (event) => doubleClick(event.position),
    cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK,
  );
  handler.setInputAction(
    (event) => move(event.endPosition),
    cesium.ScreenSpaceEventType.MOUSE_MOVE,
  );
  return () => handler.destroy();
}

/**
 * @param {{cesium?: object, overlayHost?: object|null, requestRender?:
 *   (reason: string) => void, credits?: {register?: Function}, picking?:
 *   object|null, isPointerFree?: () => boolean, store?: object, source?:
 *   object, fixture?: boolean, card?: object, createInput?: Function,
 *   setTimeoutImpl?: typeof setTimeout, clearTimeoutImpl?: typeof
 *   clearTimeout, now?: () => number}} [options]
 */
export function createWalkingToursLayer({
  cesium = Cesium,
  overlayHost = null,
  requestRender = () => {},
  credits = null,
  picking = null,
  isPointerFree = () => true,
  store = walksStore(),
  source = createWalksSource(),
  fixture = false,
  card = createWalkCard(),
  createInput = defaultInput,
  setTimeoutImpl = (...a) => setTimeout(...a),
  clearTimeoutImpl = (...a) => clearTimeout(...a),
  now = () => Date.now(),
} = {}) {
  let _viewer = null;
  let _enabled = false;
  let _catalog = null;
  let _band = null;
  let _view = null;
  let _viewState = {};
  /** tile key → {routes, truncated}: answered tiles. */
  const _tiles = new Map();
  /** tile key → {byClass: {class: primitive[]}, points}: what is drawn. */
  const _drawn = new Map();
  const _loading = new Set();
  const _failed = new Set();
  let _needed = new Set();
  let _counts = {};
  let _hovered = null;
  let _selected = null;
  let _highlight = [];
  let _lastPick = null;
  /** The list of routes a click found ({model, position}), for a card's way back. */
  let _list = null;
  /**
   * Where the open card came from, most recent last: {kind: 'list'} or
   * {kind: 'card', id, title} (the part a "Part of" line was followed
   * from). Its way back pops one.
   */
  let _trail = [];
  /** The open card's route when no loaded tile holds it (a parent): its thinned lines. */
  let _selectedLines = null;
  let _listToken = null;
  let _removeInput = null;
  let _removeMove = null;
  let _removeStore = null;
  let _debounce = null;
  let _hoverTimer = null;
  let _hoverAt = null;
  let _rowListener = null;
  let _generation = 0;

  const notify = () => _rowListener?.();
  /** Pins in front of the horizon only; re-tested as the camera moves. */
  const _horizon = createHorizonCull({
    getViewer: () => _viewer,
    items: () => [..._drawn.values()].flatMap((drawn) => drawn.pins || []),
    onChange: () => requestRender('walks-horizon'),
  });
  const shown = () => store.get().classes;

  const groundless = () => {
    try {
      return !cesium.GroundPolylinePrimitive.isSupported(_viewer.scene);
    } catch {
      return true;
    }
  };

  const colour = (css, alpha = 1) =>
    cesium.Color.fromCssColorString(css).withAlpha(alpha);

  function instance(line, width, color, id, flat) {
    const positions = cesium.Cartesian3.fromDegreesArray(line.flat());
    const options = { positions, width, arcType: cesium.ArcType.GEODESIC };
    return new cesium.GeometryInstance({
      id,
      geometry: flat
        ? new cesium.PolylineGeometry(options)
        : new cesium.GroundPolylineGeometry(options),
      attributes: {
        color: cesium.ColorGeometryInstanceAttribute.fromColor(color),
      },
    });
  }

  function addLines(instances, appearance) {
    if (!instances.length || !_viewer?.scene) return null;
    const flat = groundless();
    const scene = _viewer.scene;
    const primitive = flat
      ? new cesium.Primitive({
          geometryInstances: instances,
          appearance,
          asynchronous: true,
        })
      : new cesium.GroundPolylinePrimitive({
          geometryInstances: instances,
          appearance,
          classificationType: cesium.ClassificationType.BOTH,
          asynchronous: true,
        });
    return (flat ? scene.primitives : scene.groundPrimitives).add(primitive);
  }

  function removePrimitive(primitive) {
    const scene = _viewer?.scene;
    try {
      scene?.groundPrimitives?.remove?.(primitive);
      scene?.primitives?.remove?.(primitive);
    } catch {
      /* gone with the scene */
    }
  }

  /** One tile's routes as primitives: per class, solid and dashed; pins. */
  function drawTile(key, tile) {
    const flat = groundless();
    // The tile's box on its band's grid (the key is band/x/y).
    const [bandId, x, y] = key.split('/').map(Number);
    const band = _catalog?.bands?.find((b) => b.band === bandId);
    const box = band ? tileBox({ x, y }, band) : null;
    const byClass = {};
    const pinItems = [];
    let points = null;
    for (const id of WALK_CLASSES) {
      const style = WALK_CLASS_STYLE[id];
      const routes = tile.routes.filter((route) => route.class === id);
      const solid = [];
      const dashed = [];
      for (const route of routes)
        route.lines.forEach((line, i) =>
          (route.evidence === 'stops' ? dashed : solid).push(
            instance(
              line,
              style.width,
              colour(style.color, 0.95),
              `${WALKS_PICK_PREFIX}${route.id}#${key}:${i}`,
              flat,
            ),
          ),
        );
      byClass[id] = [
        addLines(solid, new cesium.PolylineColorAppearance()),
        addLines(
          dashed,
          new cesium.PolylineMaterialAppearance({
            material: cesium.Material.fromType('PolylineDash', {
              color: colour(style.color, 0.95),
              dashLength: 14,
            }),
          }),
        ),
      ].filter(Boolean);
      for (const route of routes) {
        // Each tile draws the pins inside it: a route in several tiles
        // carries all its stops in each.
        const pins = (route.start ? [route.start] : route.stops || []).filter(
          (point) => !box || inTile(point, box),
        );
        if (!pins.length) continue;
        points ||= _viewer.scene.primitives.add(
          new cesium.PointPrimitiveCollection(),
        );
        for (const [lon, lat] of pins) {
          const point = points.add({
            id: `${WALKS_PICK_PREFIX}${route.id}#pin`,
            position: cesium.Cartesian3.fromDegrees(lon, lat),
            pixelSize: route.start ? 11 : 7,
            color: colour(style.color),
            outlineColor: colour('#0b0f14', 0.85),
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
            show: shown().includes(id),
          });
          // Its class, for the class switches (add() keeps no extra fields).
          point.walkClass = id;
          pinItems.push(pinItem(point, lon, lat));
        }
      }
    }
    _drawn.set(key, { byClass, points, pins: pinItems });
    applyClasses(key);
    if (pinItems.length) _horizon.update(pinItems);
  }

  /**
   * A pin as the horizon cull sees it: its world position, and a `show`
   * that is whether it is in front of the Earth's horizon; the point itself
   * shows when it is in front and its class is on. Pins skip the depth test
   * (so they do not sink into buildings), and on the photoreal map nothing
   * else hides the far side.
   */
  function pinItem(point, lon, lat) {
    return {
      position: Cesium.Cartesian3.fromDegrees(lon, lat),
      get show() {
        return point.inFront !== false;
      },
      set show(value) {
        point.inFront = value;
        point.show = value && shown().includes(point.walkClass);
      },
    };
  }

  function removeTile(key) {
    const drawn = _drawn.get(key);
    if (!drawn) return;
    for (const list of Object.values(drawn.byClass))
      for (const primitive of list) removePrimitive(primitive);
    if (drawn.points) removePrimitive(drawn.points);
    _drawn.delete(key);
  }

  function removeAll() {
    for (const key of [..._drawn.keys()]) removeTile(key);
    clearHighlight();
  }

  /** Show only the classes switched on, in one tile or every tile. */
  function applyClasses(only = null) {
    const on = new Set(shown());
    for (const [key, drawn] of _drawn) {
      if (only && key !== only) continue;
      for (const [id, list] of Object.entries(drawn.byClass))
        for (const primitive of list) primitive.show = on.has(id);
      if (drawn.points)
        for (let i = 0; i < (drawn.points.length ?? 0); i++) {
          const point = drawn.points.get(i);
          point.show = on.has(point.walkClass) && point.inFront !== false;
        }
    }
  }

  /** Every piece of a route the loaded tiles hold, and its class. */
  function piecesOf(routeId) {
    const lines = [];
    let found = null;
    for (const key of _needed) {
      for (const route of _tiles.get(key)?.routes || []) {
        if (route.id !== routeId) continue;
        found ||= route;
        lines.push(...route.lines);
      }
    }
    return found ? { route: found, lines } : null;
  }

  function clearHighlight() {
    for (const primitive of _highlight) removePrimitive(primitive);
    _highlight = [];
  }

  /** Light the whole route: a pale glow under it, its line wider. */
  function drawHighlight(routeId) {
    clearHighlight();
    // A longer trail is in no tile: its card's route answer, thinned.
    const pieces = routeId
      ? piecesOf(routeId) ||
        (_selectedLines?.route.id === routeId ? _selectedLines : null)
      : null;
    if (!pieces?.lines.length) {
      requestRender('walks-highlight');
      return;
    }
    const style =
      WALK_CLASS_STYLE[pieces.route.class] || WALK_CLASS_STYLE.local;
    const flat = groundless();
    const glow = pieces.lines.map((line, i) =>
      instance(
        line,
        style.width + HIGHLIGHT_GLOW_PX,
        colour('#ffffff', 0.5),
        `${WALKS_PICK_PREFIX}${routeId}#glow:${i}`,
        flat,
      ),
    );
    const core = pieces.lines.map((line, i) =>
      instance(
        line,
        style.width + 2,
        colour(style.color),
        `${WALKS_PICK_PREFIX}${routeId}#lit:${i}`,
        flat,
      ),
    );
    _highlight = [
      addLines(glow, new cesium.PolylineColorAppearance()),
      addLines(core, new cesium.PolylineColorAppearance()),
    ].filter(Boolean);
    requestRender('walks-highlight');
  }

  /** The view as [w, s, e, n] in degrees, or null (looking at the sky). */
  function viewBox() {
    try {
      const rect = _viewer?.camera?.computeViewRectangle?.(
        _viewer.scene?.globe?.ellipsoid,
      );
      if (!rect) return null;
      const deg = cesium.Math.toDegrees;
      return [deg(rect.west), deg(rect.south), deg(rect.east), deg(rect.north)];
    } catch {
      return null;
    }
  }

  /** Routes in view per class, and the ones to label. */
  function routesInView() {
    const seen = new Map();
    for (const key of _needed)
      for (const route of _tiles.get(key)?.routes || [])
        if (!seen.has(route.id) && boxesMeet(route.bbox, _view))
          seen.set(route.id, route);
    return [...seen.values()];
  }

  function refreshCounts() {
    _counts = Object.fromEntries(WALK_CLASSES.map((id) => [id, 0]));
    for (const route of routesInView()) _counts[route.class]++;
  }

  function refreshLabels() {
    if (!overlayHost) return;
    const height = _viewer?.camera?.positionCartographic?.height;
    if (!_enabled || !(height <= LABEL_MAX_HEIGHT_M)) {
      overlayHost.clearSource?.(WALKS_OVERLAY_SOURCE);
      return;
    }
    const on = new Set(shown());
    const routes = routesInView()
      .filter((route) => on.has(route.class) && route.name)
      .map((route) => ({
        route,
        span: route.lines.reduce((sum, line) => sum + lineSpan(line), 0),
      }))
      .sort((a, b) => b.span - a.span)
      .slice(0, LABEL_LIMIT);
    const entries = [];
    for (const { route, span } of routes) {
      const at = labelPoint(
        piecesOf(route.id)?.lines || route.lines,
        route.start,
      );
      if (!at) continue;
      entries.push({
        id: route.id,
        position: cesium.Cartesian3.fromDegrees(at[0], at[1]),
        variant: 'label',
        title: route.name.slice(0, 48),
        accent: WALK_CLASS_STYLE[route.class].color,
        priority: Math.round(span * 1000) + (route.id === _hovered ? 1e6 : 0),
        collisionGroup: 'ambient-label',
        paintLane: 'ambient-label',
        interactive: false,
        edgeFade: 'keyhole',
        horizonCull: true,
        terrainOcclusion: false,
        gapPx: 10,
        verticalOnly: true,
        placement: 'above',
      });
    }
    try {
      overlayHost.setEntries?.(WALKS_OVERLAY_SOURCE, entries, {
        cohortLimit: LABEL_LIMIT,
        collisionCapacity: LABEL_LIMIT,
        moving: false,
      });
    } catch (error) {
      console.warn('[Walking tours] labels not drawn:', error?.message);
    }
  }

  /**
   * The service has no data to serve (a tile or route answered 503: the
   * build went, or is of another format): the layer says "no data yet",
   * draws nothing and asks nothing more until it is turned on again; a
   * 503 is never retried in a loop.
   */
  function noData(error) {
    ++_generation;
    _catalog = {
      ...toCatalog(null),
      message: String(error?.message || 'not-built').slice(0, 300),
      failed: false,
    };
    clearTimeoutImpl(_debounce);
    _debounce = null;
    _needed = new Set();
    _viewState = {};
    _hovered = null;
    _selected = null;
    _list = null;
    _listToken = null;
    _trail = [];
    _selectedLines = null;
    card.close();
    clearHighlight();
    removeAll();
    refreshCounts();
    refreshLabels();
    requestRender('walks-no-data');
    notify();
  }

  /** What the view needs: its band, its tiles; drawn, loaded, or dropped. */
  async function refreshView() {
    if (!_enabled || !_catalog?.configured) {
      notify();
      return;
    }
    const generation = ++_generation;
    const height = _viewer?.camera?.positionCartographic?.height;
    _band = bandFor(height, _catalog.bands);
    _view = viewBox();
    const tiles = _band && _view ? tilesFor(_view, _band) : [];
    if (!_band || tiles === null) {
      _needed = new Set();
      removeAll();
      _viewState = { tooFar: true };
      refreshCounts();
      refreshLabels();
      requestRender('walks-view');
      notify();
      return;
    }
    _needed = new Set(tiles.map(tileKey));
    for (const key of [..._drawn.keys()])
      if (!_needed.has(key)) removeTile(key);
    const missing = tiles.filter((at) => !_tiles.has(tileKey(at)));
    for (const at of tiles) {
      const key = tileKey(at);
      if (_tiles.has(key) && !_drawn.has(key)) drawTile(key, _tiles.get(key));
    }
    _viewState = { loading: missing.length > 0 };
    refreshAfterTiles();
    let empty = null;
    await Promise.all(
      missing.map(async (at) => {
        const key = tileKey(at);
        if (_loading.has(key)) return;
        _loading.add(key);
        try {
          const tile = await source.tile(at);
          _tiles.set(key, tile);
          _failed.delete(key);
          if (_enabled && _needed.has(key) && !_drawn.has(key))
            drawTile(key, tile);
        } catch (error) {
          if (isNoData(error)) empty ||= error;
          else if (error?.name !== 'AbortError') _failed.add(key);
        } finally {
          _loading.delete(key);
        }
      }),
    );
    if (generation !== _generation || !_enabled) return;
    if (empty) {
      noData(empty);
      return;
    }
    _viewState = {};
    refreshAfterTiles();
  }

  function refreshAfterTiles() {
    const keys = [..._needed];
    _viewState.truncated = keys.some((key) => _tiles.get(key)?.truncated);
    _viewState.failed = keys.some((key) => _failed.has(key));
    refreshCounts();
    refreshLabels();
    if (_hovered) drawHighlight(_hovered);
    requestRender('walks-view');
    notify();
  }

  function scheduleView() {
    clearTimeoutImpl(_debounce);
    _debounce = setTimeoutImpl(() => {
      _debounce = null;
      rethin();
      refreshView();
    }, VIEW_DEBOUNCE_MS);
  }

  /** The ground point under a window position, as [lon, lat], or null. */
  function groundAt(position) {
    try {
      const at = _viewer?.camera?.pickEllipsoid?.(
        new cesium.Cartesian2(position.x, position.y),
        _viewer.scene?.globe?.ellipsoid,
      );
      if (!at) return null;
      const carto = cesium.Cartographic.fromCartesian(at);
      return [
        cesium.Math.toDegrees(carto.longitude),
        cesium.Math.toDegrees(carto.latitude),
      ];
    } catch {
      return null;
    }
  }

  /**
   * The route nearest a window position on screen, within HIT_PX: its
   * lines (and pins) projected to the window and measured against the
   * pointer, not Cesium's pick (a thin ground line over the photoreal tiles
   * missed it). Only routes whose box is within reach of the ground point
   * are projected.
   */
  function routesNear(position) {
    const here = groundAt(position);
    if (!here) return [];
    // How many degrees HIT_PX is here, from the ground a few pixels over.
    const across = groundAt({ x: position.x + HIT_PX, y: position.y + HIT_PX });
    const reach = across
      ? Math.max(Math.abs(across[0] - here[0]), Math.abs(across[1] - here[1]))
      : 0.01;
    const scene = _viewer.scene;
    // Nothing behind the Earth's horizon is under the pointer.
    const front = horizonTest(_viewer.camera?.positionWC);
    const toWindow = (lon, lat) =>
      front && !front(lon, lat)
        ? null
        : cesium.SceneTransforms.worldToWindowCoordinates(
            scene,
            cesium.Cartesian3.fromDegrees(lon, lat),
          ) || null;
    const on = new Set(shown());
    const found = [];
    const seen = new Set();
    for (const key of _needed)
      for (const route of _tiles.get(key)?.routes || []) {
        if (seen.has(route.id) || !on.has(route.class) || !route.bbox) continue;
        seen.add(route.id);
        const [w, s, e, n] = route.bbox;
        if (
          here[0] < w - reach ||
          here[0] > e + reach ||
          here[1] < s - reach ||
          here[1] > n + reach
        )
          continue;
        let nearest = HIT_PX;
        const pieces = piecesOf(route.id)?.lines || route.lines;
        for (const line of pieces) {
          let previous = null;
          for (const [lon, lat] of line) {
            const point = toWindow(lon, lat);
            if (point && previous)
              nearest = Math.min(
                nearest,
                segmentDistance(position, previous, point),
              );
            previous = point;
          }
        }
        for (const [lon, lat] of route.start
          ? [route.start]
          : route.stops || []) {
          const point = toWindow(lon, lat);
          if (point)
            nearest = Math.min(
              nearest,
              Math.hypot(point.x - position.x, point.y - position.y),
            );
        }
        if (nearest < HIT_PX)
          found.push({ id: route.id, route, distance: nearest });
      }
    // Nearest first; ties in a stable order (the id, as a string).
    return found.sort(
      (a, b) =>
        a.distance - b.distance || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  /** The nearest route on screen within HIT_PX, or null (hover). */
  function routeNear(position) {
    return routesNear(position)[0]?.id ?? null;
  }

  /**
   * This layer's route under a window position, or null: Cesium's pick when
   * it lands on one of ours, else the nearest route on screen; never when
   * the pointer is on another layer's object.
   */
  function routeAt(position) {
    if (!position) return null;
    let picked = null;
    try {
      picked = _viewer?.scene?.pick?.(position);
    } catch {
      picked = null;
    }
    const id = picking?.resolvePickId?.(picked) ?? picked?.id ?? null;
    const ours = routeIdOfPick(typeof id === 'string' ? id : id?.id);
    if (ours) return ours;
    // Another layer's object under the pointer is theirs.
    if (typeof id === 'string' && picking?.findPickOwner?.(id)) return null;
    return routeNear(position);
  }

  /**
   * Every route under a click, nearest first: the one Cesium's pick lands
   * on (if ours) and every other within HIT_PX on screen; none when the
   * pointer is on another layer's object.
   */
  function routesAt(position) {
    if (!position) return [];
    let picked = null;
    try {
      picked = _viewer?.scene?.pick?.(position);
    } catch {
      picked = null;
    }
    const id = picking?.resolvePickId?.(picked) ?? picked?.id ?? null;
    const ours = routeIdOfPick(typeof id === 'string' ? id : id?.id);
    if (!ours && typeof id === 'string' && picking?.findPickOwner?.(id))
      return [];
    const near = routesNear(position);
    if (!ours) return near;
    return [
      { id: ours, route: piecesOf(ours)?.route || null, distance: 0 },
      ...near.filter((found) => found.id !== ours),
    ];
  }

  function setHovered(routeId) {
    if (routeId === _hovered) return;
    _hovered = routeId;
    const canvas = _viewer?.scene?.canvas;
    if (canvas?.style) canvas.style.cursor = routeId ? 'pointer' : '';
    drawHighlight(routeId || _selected);
    refreshLabels();
  }

  function onMove(position) {
    if (!_enabled || !position) return;
    _hoverAt = position;
    if (_hoverTimer) return;
    _hoverTimer = setTimeoutImpl(() => {
      _hoverTimer = null;
      if (!_enabled || !isPointerFree()) return;
      setHovered(routeAt(_hoverAt));
    }, HOVER_PICK_MS);
  }

  /**
   * The list of routes under a click (two or more): each row's name, class
   * colour and length (from its route answer), nearest first, at most
   * LIST_MAX rows. A row's hover lights its route; its click opens its card,
   * which can go back to this list.
   */
  async function openList(found, position) {
    const token = {};
    _listToken = token;
    _selected = null;
    _list = null;
    const rows = found.slice(0, LIST_MAX);
    const answers = await Promise.allSettled(
      rows.map(({ id }) => source.route(id)),
    );
    if (!_enabled || _listToken !== token) return;
    const empty = answers.find(
      (answer) => answer.status === 'rejected' && isNoData(answer.reason),
    );
    if (empty) return noData(empty.reason);
    const model = listModel(
      rows.map(({ id, route }, i) => {
        const answer =
          answers[i].status === 'fulfilled' ? answers[i].value : null;
        return {
          id,
          class: answer?.class || route?.class || 'local',
          name: answer?.name || route?.name || '',
          lengthM: answer?.lengthM ?? null,
        };
      }),
      { total: found.length, attribution: _catalog?.attribution },
    );
    _list = { model, position };
    showList();
  }

  /** Show the last list again (a card's way back). */
  function showList() {
    if (!_list || !card.showList) return;
    _trail = [];
    _selected = null;
    drawHighlight(_hovered);
    card.showList(_list.model, _list.position || {}, {
      onOpen: (routeId) =>
        openCard(routeId, _list?.position, { from: [{ kind: 'list' }] }),
      onHover: (routeId) => drawHighlight(routeId || _hovered),
    });
  }

  /**
   * Open a route's card. `from` is where it was reached from (the trail of
   * lists and parts its way back returns through); none: from the map.
   */
  async function openCard(routeId, position, { from = [] } = {}) {
    if (!from.length) {
      _list = null;
      _listToken = null;
    }
    _trail = from;
    _selected = routeId;
    _selectedLines = null;
    drawHighlight(routeId);
    let route = null;
    try {
      route = await source.route(routeId);
    } catch (error) {
      if (isNoData(error) && _enabled) return noData(error);
      route = null;
    }
    if (!_enabled || _selected !== routeId) return;
    const tileRoute = piecesOf(routeId)?.route;
    // Not in a loaded tile (a longer trail): lit from its own answer.
    if (!tileRoute && route?.lines?.length) {
      _selectedLines = thinned(route);
      drawHighlight(routeId);
    }
    const model = cardModel(
      route ||
        (tileRoute && {
          ...tileRoute,
          stops: (tileRoute.stops || []).map(([lon, lat]) => ({ lon, lat })),
          attribution: _catalog?.attribution,
        }),
    );
    if (!model) return;
    const last = _trail.at(-1);
    card.show(model, position || {}, {
      ...(last?.kind === 'list' && _list ? { onBack: showList } : {}),
      ...(last?.kind === 'card'
        ? {
            onBack: () =>
              openCard(last.id, position, { from: _trail.slice(0, -1) }),
            backLabel: t('‹ Back to {name}', { name: last.title }),
          }
        : {}),
      // Up to the longer trail; its way back comes down to this card.
      onUp: (parentId) =>
        openCard(parentId, position, {
          from: [..._trail, { kind: 'card', id: routeId, title: model.title }],
        }),
    });
  }

  /** A longer trail's lines thinned for the camera's height now. */
  /**
   * A longer trail's lines thinned for the view now: about 2 px in and
   * around the view (a screen round it), whatever the trail's length; what
   * is left of the budget for the rest.
   */
  function thinned(route) {
    const view = viewBox();
    return {
      route,
      lines: thinLines(route.lines, thinToleranceM(), THIN_MAX_POINTS, {
        near: view ? aroundView(view, THIN_MARGIN_SCREENS) : null,
      }),
      height: cameraHeight(),
      view,
    };
  }

  /**
   * Whether a settled view needs a lit trail thinned again: its height
   * changed by a factor of two, or it moved by half a screen or more.
   */
  function needsRethin(was) {
    const height = cameraHeight();
    if (height > 0 && was.height > 0) {
      const ratio = height / was.height;
      if (ratio >= THIN_AGAIN_RATIO || ratio <= 1 / THIN_AGAIN_RATIO)
        return true;
    }
    const view = viewBox();
    if (!view !== !was.view) return true;
    if (!view) return false;
    const [w, s, e, n] = was.view;
    const width = w <= e ? e - w : e + 360 - w;
    const centre = (box) => [
      box[0] + (box[0] <= box[2] ? box[2] - box[0] : box[2] + 360 - box[0]) / 2,
      (box[1] + box[3]) / 2,
    ];
    const [x0, y0] = centre(was.view);
    const [x1, y1] = centre(view);
    const dx = Math.abs(((x1 - x0 + 540) % 360) - 180);
    return (
      dx >= width * THIN_AGAIN_SHIFT ||
      Math.abs(y1 - y0) >= (n - s) * THIN_AGAIN_SHIFT
    );
  }

  /** A lit longer trail thinned again for a settled view (not every frame). */
  function rethin() {
    if (!_selectedLines || !needsRethin(_selectedLines)) return;
    _selectedLines = thinned(_selectedLines.route);
    if (_selected === _selectedLines.route.id)
      drawHighlight(_hovered || _selected);
  }

  function cameraHeight() {
    return _viewer?.camera?.positionCartographic?.height;
  }

  /** Metres a point may move unseen: about 2 px at the camera's height. */
  function thinToleranceM() {
    const height = _viewer?.camera?.positionCartographic?.height;
    const rows = _viewer?.scene?.canvas?.clientHeight || 1000;
    return Number.isFinite(height)
      ? Math.max(5, ((height * 1.15) / rows) * 2)
      : 5;
  }

  function onClick(position) {
    if (!_enabled || !isPointerFree()) return;
    const found = routesAt(position);
    const routeId = found[0]?.id ?? null;
    const at = now();
    if (routeId) {
      // The double click's second click: the same action.
      if (_lastPick?.id === routeId && at - _lastPick.at < REPEAT_PICK_MS)
        return;
      _lastPick = { id: routeId, at };
      // Two or more routes here (a shared stretch): the list to choose from.
      if (found.length > 1 && card.showList) openList(found, position);
      else openCard(routeId, position);
      return;
    }
    // Another layer's object: theirs. The ground or the sky: close the card.
    let picked = null;
    try {
      picked = _viewer?.scene?.pick?.(position);
    } catch {
      picked = null;
    }
    const other = picking?.resolvePickId?.(picked) ?? null;
    if (other && picking?.findPickOwner?.(other)) return;
    _selected = null;
    _selectedLines = null;
    _list = null;
    _listToken = null;
    _trail = [];
    card.close();
    drawHighlight(_hovered);
  }

  /** Fly to a route's whole extent, from its card's box or its pieces. */
  async function flyTo(routeId) {
    let bbox = null;
    try {
      bbox = (await source.route(routeId))?.bbox || null;
    } catch (error) {
      if (isNoData(error) && _enabled) {
        noData(error);
        return false;
      }
      bbox = null;
    }
    bbox ||= piecesOf(routeId)?.route?.bbox || null;
    if (!bbox || !_enabled) return false;
    const [w, s, e, n] = bbox;
    const padLon = Math.max(0.002, (e - w) * 0.15);
    const padLat = Math.max(0.002, (n - s) * 0.15);
    _viewer?.camera?.flyTo?.({
      destination: cesium.Rectangle.fromDegrees(
        Math.max(-180, w - padLon),
        Math.max(-90, s - padLat),
        Math.min(180, e + padLon),
        Math.min(90, n + padLat),
      ),
      duration: 1.6,
    });
    return true;
  }

  function onDoubleClick(position) {
    if (!_enabled || !isPointerFree()) return;
    const routeId = routeAt(position);
    if (routeId) flyTo(routeId);
  }

  function setClass(id, on) {
    store.setClass(id, on);
  }

  function onStore() {
    applyClasses();
    refreshCounts();
    refreshLabels();
    requestRender('walks-classes');
    notify();
  }

  async function loadCatalog() {
    try {
      // Asked again when it last said "no data yet" (once per turning on).
      _catalog = await source.catalog({
        refresh: Boolean(_catalog && !_catalog.configured),
      });
    } catch {
      _catalog = { configured: false, failed: true, bands: [] };
    }
    notify();
    if (_enabled && _catalog.configured) refreshView();
  }

  return {
    id: WALKING_TOURS_LAYER_ID,
    name: 'Walking tours',
    icon: '🥾',
    source: 'OpenStreetMap',
    updateInterval: 0,

    init(viewer) {
      _viewer = viewer;
    },

    enable(viewer) {
      _viewer = viewer || _viewer;
      if (_enabled) return;
      _enabled = true;
      store.setEnabled(true);
      overlayHost?.setVisible?.(WALKS_OVERLAY_SOURCE, true);
      picking?.registerPickOwner?.(
        WALKING_TOURS_LAYER_ID,
        (id) => routeIdOfPick(id) !== null,
      );
      credits?.register?.(_viewer, WALKS_CREDIT);
      if (_viewer?.camera?.moveEnd && !_removeMove)
        _removeMove = _viewer.camera.moveEnd.addEventListener(scheduleView);
      if (_viewer?.scene?.canvas && !_removeInput)
        _removeInput = createInput(_viewer, cesium, {
          click: onClick,
          doubleClick: onDoubleClick,
          move: onMove,
        });
      _removeStore ||= store.subscribe(onStore);
      loadCatalog();
    },

    disable() {
      if (!_enabled) return;
      _enabled = false;
      store.setEnabled(false);
      ++_generation;
      source.abort?.();
      clearTimeoutImpl(_debounce);
      _debounce = null;
      clearTimeoutImpl(_hoverTimer);
      _hoverTimer = null;
      _removeMove?.();
      _removeMove = null;
      _removeInput?.();
      _removeInput = null;
      _removeStore?.();
      _removeStore = null;
      picking?.unregisterPickOwner?.(WALKING_TOURS_LAYER_ID);
      _horizon.stop();
      _hovered = null;
      _selected = null;
      _lastPick = null;
      _list = null;
      _listToken = null;
      _trail = [];
      _selectedLines = null;
      card.close();
      removeAll();
      _needed = new Set();
      _loading.clear();
      overlayHost?.clearSource?.(WALKS_OVERLAY_SOURCE);
      overlayHost?.setVisible?.(WALKS_OVERLAY_SOURCE, false);
      const canvas = _viewer?.scene?.canvas;
      if (canvas?.style) canvas.style.cursor = '';
      requestRender('walks-hide');
      notify();
    },

    async update() {
      return _enabled;
    },

    destroy() {
      this.disable();
      _tiles.clear();
      _viewer = null;
      _rowListener = null;
    },

    getStats() {
      const total = Object.values(_counts).reduce((a, b) => a + b, 0);
      return { count: total, countLabel: _enabled ? String(total) : '—' };
    },

    getRowControls() {
      return rowControls({
        enabled: _enabled,
        catalog: _catalog,
        shown: shown(),
        counts: _counts,
        view: _viewState,
        fixture,
        onClass: setClass,
      });
    },

    setRowControlsListener(listener) {
      _rowListener = typeof listener === 'function' ? listener : null;
    },

    /**
     * The layer is local-only, so the data manager never restores it: a
     * share link's `wt` that says on turns it on once the page is up.
     */
    attachDataManager(manager) {
      if (!store.get().enabled || typeof manager?.setEnabled !== 'function')
        return;
      setTimeoutImpl(() => {
        manager.setEnabled(WALKING_TOURS_LAYER_ID, true, {
          origin: 'programmatic',
        });
      }, 0);
    },

    /** For tests. */
    _state: () => ({
      catalog: _catalog,
      band: _band,
      needed: [..._needed],
      drawn: _drawn,
      counts: { ..._counts },
      hovered: _hovered,
      selected: _selected,
      highlight: _highlight,
      view: { ..._viewState },
    }),
    _refreshView: refreshView,
    _flyTo: flyTo,
  };
}

/** A route's class in words, for the panel and voice (re-exported). */
export const walkClassLabel = (id) =>
  t(WALK_CLASS_STYLE[id]?.label || WALK_CLASS_STYLE.local.label);
