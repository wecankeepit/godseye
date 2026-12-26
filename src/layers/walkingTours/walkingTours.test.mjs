// Personal fork: the Walking Tours layer (index.js) on a stub Cesium and a
// fake viewer, with the fixture as its source: lines per class (solid,
// dashed) and pins, the class switches, hover lighting a whole route, the
// card, the double click's flight, labels, counts in view and the share link.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Cesium from 'cesium';
import {
  createWalkingToursLayer,
  routeIdOfPick,
  boxesMeet,
  labelPoint,
  WALKING_TOURS_LAYER_ID,
  VIEW_DEBOUNCE_MS,
  REPEAT_PICK_MS,
  THIN_AGAIN_RATIO,
  THIN_AGAIN_SHIFT,
  HIT_PX,
  segmentDistance,
} from './index.js';
import { FIXTURE_ROUTES, createFixtureSource } from './fixture.js';
import { createWalksStore, encodeWalksParam } from './store.js';
import { WALK_CLASSES, WALK_CLASS_STYLE } from './classes.js';

const deg = Math.PI / 180;

/** A stub of the Cesium parts the layer uses, keeping what it is given. */
function stubCesium() {
  const made = [];
  class Thing {
    constructor(options) {
      this.options = options;
      this.show = true;
      made.push(this);
    }
  }
  class Points {
    constructor() {
      this.points = [];
      this.show = true;
    }
    add(options) {
      const point = { ...options };
      this.points.push(point);
      return point;
    }
    get length() {
      return this.points.length;
    }
    get(i) {
      return this.points[i];
    }
  }
  return {
    made,
    GroundPolylinePrimitive: class extends Thing {
      static isSupported = () => true;
    },
    Primitive: Thing,
    GroundPolylineGeometry: Thing,
    PolylineGeometry: Thing,
    GeometryInstance: Thing,
    PolylineColorAppearance: class extends Thing {},
    PolylineMaterialAppearance: class extends Thing {},
    PointPrimitiveCollection: Points,
    Material: { fromType: (type, uniforms) => ({ type, uniforms }) },
    ColorGeometryInstanceAttribute: { fromColor: (color) => color },
    Color: {
      fromCssColorString: (css) => ({
        css,
        withAlpha: (alpha) => ({ css, alpha }),
      }),
    },
    Cartesian3: {
      fromDegreesArray: (flat) => flat,
      fromDegrees: (lon, lat) => ({ lon, lat }),
    },
    Cartesian2: class {
      constructor(x, y) {
        this.x = x;
        this.y = y;
      }
    },
    // The fake viewer's ground points are {lon, lat}; so are its windows'.
    Cartographic: {
      fromCartesian: ({ lon, lat }) => ({
        longitude: lon * deg,
        latitude: lat * deg,
      }),
    },
    SceneTransforms: {
      worldToWindowCoordinates: (scene, { lon, lat }) =>
        scene.toWindow(lon, lat),
    },
    Rectangle: { fromDegrees: (...args) => ({ rectangle: args }) },
    Math: { toDegrees: (r) => r / deg },
    ArcType: { GEODESIC: 'geodesic' },
    ClassificationType: { BOTH: 'both' },
  };
}

function collection() {
  const items = new Set();
  return {
    items,
    add: (item) => (items.add(item), item),
    remove: (item) => items.delete(item),
  };
}

/** A viewer over Baltimore's Inner Harbor at `height`. */
function fakeViewer({
  height = 8000,
  view = [-76.75, 39.2, -76.45, 39.35],
} = {}) {
  const moveEnd = new Set();
  const preRender = new Set();
  const flights = [];
  let pickAnswer = null;
  // Where the camera is in the world (real Cesium), for the horizon; none
  // unless a test places it.
  let cameraAt = null;
  // The window: the view, straight down, on 2000 x 1000 px (0.00015° a px).
  const [w, s, e, n] = view;
  const W = 2000;
  const H = 1000;
  const viewer = {
    scene: {
      groundPrimitives: collection(),
      primitives: collection(),
      canvas: { style: {} },
      globe: { ellipsoid: {} },
      pick: () => pickAnswer,
      preRender: {
        addEventListener(fn) {
          preRender.add(fn);
          return () => preRender.delete(fn);
        },
      },
      toWindow: (lon, lat) => ({
        x: ((lon - w) / (e - w)) * W,
        y: ((n - lat) / (n - s)) * H,
      }),
    },
    camera: {
      positionCartographic: { height },
      computeViewRectangle: () => ({
        west: view[0] * deg,
        south: view[1] * deg,
        east: view[2] * deg,
        north: view[3] * deg,
      }),
      moveEnd: {
        addEventListener(fn) {
          moveEnd.add(fn);
          return () => moveEnd.delete(fn);
        },
      },
      flyTo: (options) => flights.push(options),
      get positionWC() {
        return cameraAt
          ? Cesium.Cartesian3.fromDegrees(cameraAt[0], cameraAt[1], cameraAt[2])
          : undefined;
      },
      pickEllipsoid: ({ x, y }) =>
        x < 0 || y < 0 || x > W || y > H
          ? undefined
          : { lon: w + (x / W) * (e - w), lat: n - (y / H) * (n - s) },
    },
  };
  return {
    viewer,
    flights,
    pickOn: (id) => (pickAnswer = id ? { id } : null),
    moved: () => [...moveEnd].forEach((fn) => fn()),
    /** Put the camera at [lon, lat, height] and run a frame. */
    placeCamera: (at) => {
      cameraAt = at;
      [...preRender].forEach((fn) => fn());
    },
    listening: () => preRender.size,
  };
}

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

async function mount({
  height,
  view,
  routes,
  picking,
  source,
  store = createWalksStore({ initial: null }),
} = {}) {
  const cesium = stubCesium();
  const fake = fakeViewer({ height, view });
  const timers = [];
  let input = null;
  const shown = [];
  const overlay = { entries: [], visible: null };
  let clock = 10_000;
  const layer = createWalkingToursLayer({
    cesium,
    store,
    source: source || createFixtureSource(routes ? { routes } : {}),
    fixture: !source,
    picking,
    overlayHost: {
      setVisible: (id, v) => (overlay.visible = v),
      clearSource: () => (overlay.entries = []),
      setEntries: (id, entries) => (overlay.entries = entries),
    },
    card: {
      show: (model, at, options) => shown.push([model, at, options]),
      showList: (model, at, handlers) =>
        shown.push(['list', model, at, handlers]),
      close: () => shown.push(null),
      isOpen: () => false,
    },
    createInput: (viewer, c, handlers) => (
      (input = handlers),
      () => (input = null)
    ),
    setTimeoutImpl: (fn, ms) => (timers.push([fn, ms]), fn),
    clearTimeoutImpl: (fn) => {
      const i = timers.findIndex(([f]) => f === fn);
      if (i >= 0) timers.splice(i, 1);
    },
    now: () => clock,
  });
  layer.init(fake.viewer);
  layer.enable(fake.viewer);
  await flush();
  const runTimers = async () => {
    while (timers.length) timers.shift()[0]();
    await flush();
  };
  await runTimers();
  return {
    layer,
    cesium,
    fake,
    store,
    shown,
    overlay,
    input: () => input,
    runTimers,
    tick: (ms) => (clock += ms),
  };
}

/** The ground primitives the layer drew, by appearance kind. */
const linesOf = (m) => [...m.fake.viewer.scene.groundPrimitives.items];
const idsIn = (primitive) =>
  primitive.options.geometryInstances.map((i) => routeIdOfPick(i.options.id));

test('pick ids, boxes across 180°, and where a name goes', () => {
  assert.equal(routeIdOfPick('walks:r9000001#2/413/516:0'), 'r9000001');
  assert.equal(routeIdOfPick('walks:r9000003#pin'), 'r9000003');
  assert.equal(routeIdOfPick('flight:abc'), null);
  assert.equal(routeIdOfPick(null), null);
  assert.equal(boxesMeet([0, 0, 1, 1], [0.5, 0.5, 2, 2]), true);
  assert.equal(boxesMeet([0, 0, 1, 1], [2, 0, 3, 1]), false);
  assert.equal(boxesMeet([179, 0, 179.5, 1], [178, -5, -178, 5]), true);
  assert.equal(boxesMeet([-179.5, 0, -179, 1], [178, -5, -178, 5]), true);
  assert.equal(boxesMeet([10, 0, 11, 1], [178, -5, -178, 5]), false);
  assert.deepEqual(
    labelPoint([
      [
        [0, 0],
        [0.1, 0],
      ],
      [
        [0, 0],
        [1, 0],
        [2, 0],
      ],
    ]),
    [1, 0],
    'the middle of the longest piece',
  );
  assert.deepEqual(labelPoint([], [3, 4]), [3, 4], 'a pin: at its point');
});

test('on over the harbour: each class’s lines, solid or dashed, stops and the pin; counts in view; labels; the share link', async () => {
  const m = await mount();
  const state = m.layer._state();
  assert.equal(state.band.band, 2, 'the closest band at 8 km');
  assert.equal(state.needed.length, 4);
  const lines = linesOf(m);
  const solid = lines.filter(
    (p) =>
      p.options.appearance.constructor.name !== 'PolylineMaterialAppearance',
  );
  const dashed = lines.filter(
    (p) =>
      p.options.appearance.constructor.name === 'PolylineMaterialAppearance',
  );
  const solidIds = new Set(solid.flatMap(idsIn));
  assert.ok(solidIds.has('r9000001'), 'the heritage walk, solid');
  assert.ok(solidIds.has('r9000004'), 'the long trail, solid');
  assert.ok(solidIds.has('r9000005') && solidIds.has('r9000006'));
  assert.deepEqual(
    [...new Set(dashed.flatMap(idsIn))],
    ['r9000002'],
    'the stops route, dashed',
  );
  assert.equal(
    dashed[0].options.appearance.options.material.type,
    'PolylineDash',
  );
  assert.equal(
    dashed[0].options.appearance.options.material.uniforms.color.css,
    WALK_CLASS_STYLE.heritage.color,
  );
  // Widths and colours by class.
  const longPiece = solid
    .flatMap((p) => p.options.geometryInstances)
    .find((i) => routeIdOfPick(i.options.id) === 'r9000004');
  assert.equal(
    longPiece.options.geometry.options.width,
    WALK_CLASS_STYLE.long.width,
  );
  assert.equal(
    longPiece.options.attributes.color.css,
    WALK_CLASS_STYLE.long.color,
  );
  // The stops and the meeting point as points.
  const points = [...m.fake.viewer.scene.primitives.items].flatMap(
    (c) => c.points,
  );
  assert.equal(points.filter((p) => p.id === 'walks:r9000002#pin').length, 4);
  assert.equal(points.filter((p) => p.id === 'walks:r9000003#pin').length, 1);
  assert.equal(points.find((p) => p.id === 'walks:r9000003#pin').pixelSize, 11);
  // Counts in view, per class.
  assert.deepEqual(state.counts, {
    heritage: 3,
    long: 1,
    regional: 1,
    local: 2,
  });
  assert.equal(m.layer.getStats().countLabel, '7');
  // Labels for the named routes, through the overlay host.
  assert.ok(m.overlay.entries.length >= 5);
  assert.ok(m.overlay.entries.every((e) => e.variant === 'label' && e.title));
  // The row and the share link.
  const row = m.layer.getRowControls();
  assert.equal(row.chips.length, 4);
  assert.match(row.info, /^FIXTURE DATA/);
  assert.equal(encodeWalksParam(m.store.get()), '1.hnrl');
});

test('a class switch hides its lines and pins, recounts, relabels, and rides in the share link', async () => {
  const m = await mount();
  m.layer
    .getRowControls()
    .chips.find((c) => c.id === 'class-heritage')
    .onClick();
  assert.equal(m.store.param(), '1.nrl');
  const lines = linesOf(m);
  const heritage = lines.filter((p) =>
    idsIn(p).some((id) => ['r9000001', 'r9000002'].includes(id)),
  );
  assert.ok(heritage.length && heritage.every((p) => p.show === false));
  assert.ok(
    lines.filter((p) => idsIn(p).includes('r9000004')).every((p) => p.show),
  );
  const pins = [...m.fake.viewer.scene.primitives.items].flatMap(
    (c) => c.points,
  );
  assert.ok(
    pins.filter((p) => p.walkClass === 'heritage').every((p) => !p.show),
  );
  assert.equal(m.layer.getRowControls().legend.length, 3);
  assert.ok(
    m.overlay.entries.every((e) => !e.title.includes('Heritage Walk')),
    'its names gone',
  );
  m.layer
    .getRowControls()
    .chips.find((c) => c.id === 'class-heritage')
    .onClick();
  assert.equal(m.store.param(), '1.hnrl');
  assert.ok(heritage.every((p) => p.show === true));
});

test('hover lights the whole route, every tile’s piece of it; moving off clears it', async () => {
  const m = await mount();
  // The long trail crosses all four tiles of the view.
  m.fake.pickOn('walks:r9000004#2/413/516:0');
  m.input().move({ x: 10, y: 10 });
  await m.runTimers();
  const { hovered, highlight } = m.layer._state();
  assert.equal(hovered, 'r9000004');
  assert.equal(highlight.length, 2, 'a glow and the line');
  const pieces = highlight[1].options.geometryInstances.length;
  assert.ok(pieces >= 2, `${pieces} pieces lit`);
  assert.ok(
    highlight[0].options.geometryInstances[0].options.geometry.options.width >
      WALK_CLASS_STYLE.long.width,
  );
  assert.equal(m.fake.viewer.scene.canvas.style.cursor, 'pointer');
  m.fake.pickOn(null);
  m.input().move({ x: 20, y: 20 });
  await m.runTimers();
  assert.equal(m.layer._state().hovered, null);
  assert.equal(m.layer._state().highlight.length, 0);
  assert.equal(m.fake.viewer.scene.canvas.style.cursor, '');
});

test('a click opens the card at the click; the double click flies to the route, never tracks, one card', async () => {
  const m = await mount();
  m.fake.pickOn('walks:r9000002#2/413/516:0');
  m.input().click({ x: 300, y: 200 });
  await flush();
  const [model, at] = m.shown.at(-1);
  assert.equal(model.title, 'FIXTURE Mount Vernon Monuments Tour');
  assert.ok(model.lines.includes('4 stops'));
  assert.deepEqual(at, { x: 300, y: 200 });
  assert.equal(m.layer._state().selected, 'r9000002');
  // The double click: its second click is the same action; then it flies.
  m.tick(120);
  m.input().click({ x: 300, y: 200 });
  m.input().doubleClick({ x: 300, y: 200 });
  await flush();
  assert.equal(m.shown.filter(Boolean).length, 1, 'one card');
  const flight = m.fake.flights.at(-1);
  const [w, s, e, n] = flight.destination.rectangle;
  assert.ok(w < -76.6157 && e > -76.6142 && s < 39.2975 && n > 39.3021);
  assert.equal(m.fake.viewer.trackedEntity, undefined, 'nothing tracked');
  // A click on the ground closes the card; another layer's object is theirs.
  m.fake.pickOn(null);
  m.input().click({ x: 5, y: 5 });
  assert.equal(m.shown.at(-1), null);
  assert.equal(m.layer._state().selected, null);
});

test('too high, nothing drawn and the row says to zoom in; off, everything goes; a link that says on turns it on', async () => {
  const m = await mount({ height: 9_000_000 });
  assert.equal(linesOf(m).length, 0);
  assert.match(m.layer.getRowControls().info, /Zoom in/);
  // From orbit to the far band: the long trail only.
  const mid = await mount({ height: 3_000_000, view: [-80, 35, -70, 45] });
  const ids = new Set(linesOf(mid).flatMap(idsIn));
  assert.deepEqual([...ids], ['r9000004']);
  // Off: lines, pins, labels and the card gone; the share link says off.
  const on = await mount();
  on.layer.disable();
  assert.equal(linesOf(on).length, 0);
  assert.equal(on.fake.viewer.scene.primitives.items.size, 0);
  assert.deepEqual(on.overlay.entries, []);
  assert.equal(on.store.param(), '');
  assert.equal(on.input(), null, 'its clicks let go');
  // A link that says on: the data manager is asked once the page is up.
  const linked = createWalksStore({
    initial: { enabled: true, classes: WALK_CLASSES },
  });
  const asked = [];
  const layer = createWalkingToursLayer({
    cesium: stubCesium(),
    store: linked,
    source: createFixtureSource(),
    card: { show() {}, close() {} },
    setTimeoutImpl: (fn) => fn(),
  });
  layer.attachDataManager({
    setEnabled: (...args) => asked.push(args),
  });
  assert.deepEqual(asked, [
    [WALKING_TOURS_LAYER_ID, true, { origin: 'programmatic' }],
  ]);
  // The camera settling asks for the view again, debounced.
  const moving = await mount();
  moving.fake.moved();
  assert.ok(VIEW_DEBOUNCE_MS > 0 && REPEAT_PICK_MS >= 300);
});

test('a stops route across a tile edge: each tile draws only the stops inside it, so each stop once', async () => {
  // Four stops either side of the 0.25° edge at 76.5° W.
  const across = {
    ...FIXTURE_ROUTES.find((r) => r.id === 'r9000002'),
    id: 'r9000009',
    lines: [
      [
        [-76.52, 39.3],
        [-76.51, 39.3],
        [-76.49, 39.3],
        [-76.48, 39.3],
      ],
    ],
    stops: [
      { lon: -76.52, lat: 39.3, role: 'stop' },
      { lon: -76.51, lat: 39.3, role: 'stop' },
      { lon: -76.49, lat: 39.3, role: 'stop' },
      { lon: -76.48, lat: 39.3, role: 'stop' },
    ],
  };
  const m = await mount({
    routes: [across],
    view: [-76.6, 39.26, -76.4, 39.34],
  });
  assert.equal(m.layer._state().needed.length, 2, 'two tiles, either side');
  const points = [...m.fake.viewer.scene.primitives.items].flatMap(
    (c) => c.points,
  );
  const stops = points.filter((p) => p.id === 'walks:r9000009#pin');
  assert.equal(stops.length, 4, 'each stop drawn once');
  assert.deepEqual(
    stops.map((p) => p.position.lon).sort(),
    [-76.52, -76.51, -76.49, -76.48].sort(),
  );
});

test('hover and click find a line a few pixels off when Cesium’s pick misses it (the photoreal fault)', async () => {
  assert.equal(
    segmentDistance({ x: 0, y: 5 }, { x: -10, y: 0 }, { x: 10, y: 0 }),
    5,
  );
  assert.equal(
    segmentDistance({ x: 13, y: 4 }, { x: -10, y: 0 }, { x: 10, y: 0 }),
    5,
  );
  const m = await mount();
  m.fake.pickOn(null); // the pick lands on the photoreal tiles, not the line
  // The Gwynns Falls Greenway (regional) runs (-76.69, 39.32) to (-76.66,
  // 39.30); its middle is at (500, 266.7) px, the line going (200, 133.3).
  const middle = m.fake.viewer.scene.toWindow(-76.675, 39.31);
  const normal = { x: -133.3 / 240.4, y: 200 / 240.4 };
  const off = (px) => ({
    x: middle.x + normal.x * px,
    y: middle.y + normal.y * px,
  });
  m.input().move(off(5));
  await m.runTimers();
  assert.equal(m.layer._state().hovered, 'r9000005', 'hover 5 px off');
  assert.equal(m.fake.viewer.scene.canvas.style.cursor, 'pointer');
  m.input().click(off(-5));
  await flush();
  assert.equal(m.shown.at(-1)[0].title, 'FIXTURE Gwynns Falls Greenway');
  assert.ok(HIT_PX >= 6 && HIT_PX < 20);
  m.input().move(off(20));
  await m.runTimers();
  assert.equal(m.layer._state().hovered, null, '20 px off is the ground');
  // A pin is found the same way: the meeting point, 4 px north of it.
  const pin = m.fake.viewer.scene.toWindow(-76.6103, 39.2866);
  m.input().move({ x: pin.x, y: pin.y - 4 }); // north, away from the loop
  await m.runTimers();
  assert.equal(m.layer._state().hovered, 'r9000003');
  // A class switched off is not found.
  m.store.setClass('regional', false);
  m.input().move(off(5));
  await m.runTimers();
  assert.equal(m.layer._state().hovered, null, 'regional is off');
});

test('another layer’s object under the pointer is theirs, even near a line', async () => {
  const owners = new Map();
  const m = await mount({
    picking: {
      registerPickOwner: (id, fn) => owners.set(id, fn),
      unregisterPickOwner: (id) => owners.delete(id),
      resolvePickId: (picked) => (picked?.id ? String(picked.id) : null),
      findPickOwner: (id) => [...owners].find(([, fn]) => fn(id))?.[0] || null,
    },
  });
  owners.set('flights', (id) => id.startsWith('flight:'));
  const near = m.fake.viewer.scene.toWindow(-76.675, 39.31);
  m.fake.pickOn('flight:abc');
  m.input().move(near);
  await m.runTimers();
  assert.equal(m.layer._state().hovered, null);
  m.fake.pickOn(null);
  m.input().move(near);
  await m.runTimers();
  assert.equal(m.layer._state().hovered, 'r9000005');
});

test('ids are opaque: compared as strings, never parsed (r7 is not r07, 12 is an id)', async () => {
  assert.equal(routeIdOfPick('walks:r07#2/1/1:0'), 'r07');
  assert.equal(routeIdOfPick('walks:12#pin'), '12');
  const base = FIXTURE_ROUTES.find((r) => r.id === 'r9000005');
  const routes = [
    { ...base, id: 'r7', name: 'FIXTURE Seven' },
    {
      ...base,
      id: 'r07',
      name: 'FIXTURE Oh-seven',
      lines: [
        [
          [-76.69, 39.24],
          [-76.66, 39.22],
        ],
      ],
    },
    {
      ...base,
      id: '12',
      name: 'FIXTURE Twelve',
      lines: [
        [
          [-76.55, 39.24],
          [-76.52, 39.22],
        ],
      ],
    },
  ];
  const m = await mount({ routes });
  m.fake.pickOn(null);
  const at = (lon, lat) => m.fake.viewer.scene.toWindow(lon, lat);
  m.input().click(at(-76.675, 39.23));
  await flush();
  assert.equal(m.shown.at(-1)[0].title, 'FIXTURE Oh-seven');
  m.tick(1000);
  m.input().click(at(-76.535, 39.23));
  await flush();
  assert.equal(m.shown.at(-1)[0].title, 'FIXTURE Twelve');
  m.tick(1000);
  m.fake.pickOn('walks:r7#2/413/517:0');
  m.input().click({ x: 1, y: 1 });
  await flush();
  assert.equal(m.shown.at(-1)[0].title, 'FIXTURE Seven');
});

test('no data yet: configured false or a 503 leaves the row saying so plainly, draws nothing, and never asks in a loop', async () => {
  const asked = { catalog: 0, tile: 0, route: 0 };
  const unavailable = () =>
    Object.assign(new Error('The walks build is format 1'), { status: 503 });
  const fixture = createFixtureSource();
  // A catalog that says built, then tiles that answer 503 (the build went).
  const source = {
    async catalog() {
      asked.catalog++;
      return fixture.catalog();
    },
    async tile() {
      asked.tile++;
      throw unavailable();
    },
    async route() {
      asked.route++;
      throw unavailable();
    },
    abort() {},
  };
  const m = await mount({ source });
  const state = m.layer._state();
  assert.equal(state.catalog.configured, false);
  assert.equal(state.catalog.failed, false, 'no data, not a failure');
  assert.equal(linesOf(m).length, 0);
  assert.match(m.layer.getRowControls().info, /^No walking route data yet/);
  assert.doesNotMatch(m.layer.getRowControls().info, /did not load/);
  const tilesAsked = asked.tile;
  assert.ok(tilesAsked >= 1);
  // The camera moving again asks nothing: no retry loop.
  m.fake.moved();
  await m.runTimers();
  await m.layer._refreshView();
  assert.equal(asked.tile, tilesAsked);
  assert.equal(asked.catalog, 1);
  // Turned off and on: the catalog is asked once more, no more.
  m.layer.disable();
  m.layer.enable(m.fake.viewer);
  await flush();
  await m.runTimers();
  assert.equal(asked.catalog, 2);

  // A catalog that says configured false (nothing built, another format):
  // no tile is asked at all.
  let tiles = 0;
  const unbuilt = await mount({
    source: {
      catalog: async () => ({
        configured: false,
        message: 'The walks build is format 1',
        bands: [],
        counts: {},
      }),
      tile: async () => (tiles++, { routes: [] }),
      route: async () => null,
      abort() {},
    },
  });
  unbuilt.fake.moved();
  await unbuilt.runTimers();
  assert.equal(tiles, 0);
  assert.match(
    unbuilt.layer.getRowControls().info,
    /^No walking route data yet/,
  );

  // A route card answering 503 (the build went between tile and click).
  const m2 = await mount({
    source: {
      ...fixture,
      route: async () => {
        throw unavailable();
      },
    },
  });
  m2.fake.pickOn('walks:r9000002#2/413/516:0');
  m2.input().click({ x: 300, y: 200 });
  await flush();
  assert.equal(m2.shown.filter(Boolean).length, 0, 'no card');
  assert.equal(m2.layer._state().catalog.configured, false);
  assert.equal(linesOf(m2).length, 0);
});

test('pins behind the Earth’s horizon are hidden and not found by the pointer; in front they show, class switches still apply', async () => {
  const m = await mount();
  const pins = () =>
    [...m.fake.viewer.scene.primitives.items].flatMap((c) => c.points);
  const meeting = () => pins().find((p) => p.id === 'walks:r9000003#pin');
  assert.ok(meeting(), 'the start pin is drawn');
  // The camera over the far side of the Earth (off Perth): every Baltimore
  // pin is behind the horizon.
  m.fake.placeCamera([103.35, -39.29, 4000]);
  assert.ok(pins().length >= 5);
  assert.ok(
    pins().every((p) => p.show === false),
    'all hidden',
  );
  assert.equal(
    pins()[0].disableDepthTestDistance,
    Number.POSITIVE_INFINITY,
    'pins in front still skip the depth test',
  );
  // Not under the pointer either, pin or line.
  m.fake.pickOn(null);
  const at = m.fake.viewer.scene.toWindow(-76.6103, 39.2866);
  m.input().move({ x: at.x, y: at.y - 4 });
  await m.runTimers();
  assert.equal(m.layer._state().hovered, null);
  // Over Baltimore at 4 km: shown, and found.
  m.fake.placeCamera([-76.64887, 39.29648, 3968]);
  assert.ok(
    pins().every((p) => p.show === true),
    'all in front',
  );
  m.input().move({ x: at.x, y: at.y - 4 });
  await m.runTimers();
  assert.equal(m.layer._state().hovered, 'r9000003');
  // A class switched off stays off in front of the horizon; behind it, a
  // class switched on stays hidden.
  m.store.setClass('heritage', false);
  assert.equal(meeting().show, false);
  m.fake.placeCamera([103.35, -39.29, 4000]);
  m.store.setClass('heritage', true);
  assert.equal(meeting().show, false, 'on, but behind the horizon');
  m.fake.placeCamera([-76.64887, 39.29648, 3968]);
  assert.equal(meeting().show, true);
  // From 15,000 km over the Atlantic the pins are in view.
  m.fake.placeCamera([-40, 30, 15_000_000]);
  assert.ok(pins().every((p) => p.show === true));
  m.layer.disable();
  assert.equal(m.fake.listening(), 0, 'off: no frame listener');
});

/** Routes along one stretch at 39.25: each `px` pixels north of it on screen. */
function sharedStretch(offsets, { east = -76.6 } = {}) {
  const base = FIXTURE_ROUTES.find((r) => r.id === 'r9000005');
  return offsets.map((px, i) => ({
    ...base,
    id: `r77${String(i).padStart(2, '0')}`,
    name: `FIXTURE Shared ${i}`,
    lengthM: 5000 + i * 1000,
    lines: [
      [
        [-76.7, 39.25 + px * 0.00015],
        [i === 1 ? east : -76.6, 39.25 + px * 0.00015],
      ],
    ],
  }));
}

test('a click on a shared stretch lists every route within 8 px, nearest first; a row lights and opens; the card goes back; it closes like the card', async () => {
  // Three routes: on the line, 4 px off, 6 px off; a fourth 20 px off is not listed.
  const m = await mount({ routes: sharedStretch([0, 4, 6, 20]) });
  m.fake.pickOn(null);
  const at = m.fake.viewer.scene.toWindow(-76.65, 39.25);
  m.input().click(at);
  await flush();
  const [kind, model, where, handlers] = m.shown.at(-1);
  assert.equal(kind, 'list');
  assert.deepEqual(where, at);
  assert.equal(model.title, '3 routes here');
  assert.deepEqual(
    model.rows.map((row) => [row.id, row.title, row.detail]),
    [
      ['r7700', 'FIXTURE Shared 0', 'Regional routes · 5 km'],
      ['r7701', 'FIXTURE Shared 1', 'Regional routes · 6 km'],
      ['r7702', 'FIXTURE Shared 2', 'Regional routes · 7 km'],
    ],
    'nearest first, lengths from the route answers',
  );
  assert.equal(model.more, '');
  // A row's hover lights its route; leaving it lets go.
  handlers.onHover('r7702');
  assert.equal(m.layer._state().highlight.length, 2);
  handlers.onHover(null);
  assert.equal(m.layer._state().highlight.length, 0);
  // A row's click opens its card, with the way back.
  handlers.onOpen('r7701');
  await flush();
  const [card, cardAt, options] = m.shown.at(-1);
  assert.equal(card.title, 'FIXTURE Shared 1');
  assert.deepEqual(cardAt, at);
  assert.equal(m.layer._state().selected, 'r7701');
  assert.equal(typeof options.onBack, 'function');
  options.onBack();
  assert.equal(m.shown.at(-1)[0], 'list', 'back to the same list');
  assert.equal(m.shown.at(-1)[1], model);
  assert.equal(m.layer._state().selected, null);
  // A click on the ground closes it, and a card opened later has no way back.
  m.tick(1000);
  m.input().click({ x: 5, y: 5 });
  assert.equal(m.shown.at(-1), null);
  m.tick(1000);
  m.input().click(m.fake.viewer.scene.toWindow(-76.65, 39.25 + 20 * 0.00015));
  await flush();
  assert.equal(
    m.shown.at(-1)[0].title,
    'FIXTURE Shared 3',
    'one route: its card',
  );
  assert.equal(m.shown.at(-1)[2].onBack, undefined, 'no way back');
  // Off: the list or card closes with the layer.
  m.tick(1000);
  m.input().click(at);
  await flush();
  assert.equal(m.shown.at(-1)[0], 'list');
  m.layer.disable();
  assert.equal(m.shown.at(-1), null);
});

test('a list holds at most 12 rows and says how many more; hover on the map stays nearest-only; a double click flies to the nearest route', async () => {
  // Fourteen routes within 4 px; the second (nearest after the first) reaches
  // further east, so its box differs.
  const offsets = Array.from({ length: 14 }, (_, i) => i * 0.25);
  const m = await mount({ routes: sharedStretch(offsets, { east: -76.45 }) });
  m.fake.pickOn(null);
  const at = m.fake.viewer.scene.toWindow(-76.65, 39.25);
  m.input().click(at);
  await flush();
  const [kind, model] = m.shown.at(-1);
  assert.equal(kind, 'list');
  assert.equal(model.title, '14 routes here');
  assert.equal(model.rows.length, 12);
  assert.equal(model.more, 'and 2 more');
  // Hover on the map: the nearest one only.
  m.input().move({ x: at.x, y: at.y - 0.25 / 1 });
  await m.runTimers();
  assert.equal(m.layer._state().hovered, 'r7701');
  m.input().move(at);
  await m.runTimers();
  assert.equal(m.layer._state().hovered, 'r7700');
  // The double click flies to the nearest route's box (r7700, not r7701's).
  m.tick(1000);
  m.input().doubleClick(at);
  await flush();
  const [w, , e] = m.fake.flights.at(-1).destination.rectangle;
  assert.ok(w < -76.7 && e > -76.6 && e < -76.5, `flew to ${w}..${e}`);
});

test('a card goes up to its longer trail, lit from its own answer, and back down; up twice and back twice', async () => {
  const m = await mount();
  // The Inner Harbor walk's card, from the map.
  m.fake.pickOn('walks:r9000001#2/413/517:0');
  const at = { x: 300, y: 200 };
  m.input().click(at);
  await flush();
  let [model, where, options] = m.shown.at(-1);
  assert.equal(model.title, 'FIXTURE Inner Harbor Heritage Walk');
  assert.equal(model.up.label, 'Part of FIXTURE Baltimore Waterfront Trail ›');
  assert.equal(options.onBack, undefined, 'from the map: no way back');
  // Up: the waterfront trail, in no tile, lit from its route answer.
  options.onUp(model.up.id);
  await flush();
  [model, where, options] = m.shown.at(-1);
  assert.equal(model.title, 'FIXTURE Baltimore Waterfront Trail');
  assert.deepEqual(where, at, 'in the same place');
  assert.match(model.lines[0], /4\.6 km, plus 1\.4 km of side paths/);
  assert.equal(m.layer._state().selected, 'r9000010');
  const lit = m.layer._state().highlight;
  assert.equal(lit.length, 2, 'the whole trail is lit');
  assert.equal(
    lit[1].options.geometryInstances.length,
    2,
    'both of its lines, from its answer',
  );
  assert.equal(
    options.backLabel,
    '‹ Back to FIXTURE Inner Harbor Heritage Walk',
  );
  assert.equal(
    model.up.label,
    'Part of a longer trail ›',
    'a parent with no name',
  );
  // Up again: the network.
  options.onUp(model.up.id);
  await flush();
  [model, , options] = m.shown.at(-1);
  assert.equal(model.title, 'FIXTURE Chesapeake Heritage Network');
  assert.equal(model.up, null, 'the top');
  assert.equal(
    options.backLabel,
    '‹ Back to FIXTURE Baltimore Waterfront Trail',
  );
  // Back twice: the trail, then the walk (which has no way back).
  options.onBack();
  await flush();
  [model, , options] = m.shown.at(-1);
  assert.equal(model.title, 'FIXTURE Baltimore Waterfront Trail');
  assert.equal(
    options.backLabel,
    '‹ Back to FIXTURE Inner Harbor Heritage Walk',
  );
  options.onBack();
  await flush();
  [model, , options] = m.shown.at(-1);
  assert.equal(model.title, 'FIXTURE Inner Harbor Heritage Walk');
  assert.equal(options.onBack, undefined);
  assert.equal(m.layer._state().selected, 'r9000001');
  // A side path says so.
  m.tick(1000);
  m.fake.pickOn('walks:r9000006#2/413/517:0');
  m.input().click({ x: 310, y: 210 });
  await flush();
  assert.equal(
    m.shown.at(-1)[0].up.label,
    'Side path of FIXTURE Baltimore Waterfront Trail ›',
  );
  // A click on the ground forgets the way back and the trail's lines.
  m.tick(1000);
  m.fake.pickOn(null);
  m.input().click({ x: 5, y: 5 });
  assert.equal(m.shown.at(-1), null);
  assert.equal(m.layer._state().highlight.length, 0);
});

test('up from a list row and back down: the way back to the list still works', async () => {
  const base = FIXTURE_ROUTES.find((r) => r.id === 'r9000001');
  const line = [
    [
      [-76.7, 39.25],
      [-76.6, 39.25],
    ],
  ];
  const m = await mount({
    routes: [
      { ...base, id: 'r8801', name: 'FIXTURE Stage A', lines: line },
      {
        ...base,
        id: 'r8802',
        name: 'FIXTURE Stage B',
        parent: null,
        lines: [
          [
            [-76.7, 39.2503],
            [-76.6, 39.2503],
          ],
        ],
      },
    ],
  });
  m.fake.pickOn(null);
  const at = m.fake.viewer.scene.toWindow(-76.65, 39.25);
  m.input().click(at);
  await flush();
  const [kind, list, , handlers] = m.shown.at(-1);
  assert.equal(kind, 'list');
  handlers.onOpen('r8801');
  await flush();
  let [model, , options] = m.shown.at(-1);
  assert.equal(model.title, 'FIXTURE Stage A');
  assert.equal(options.backLabel, undefined, 'back to the list: its own label');
  assert.equal(typeof options.onBack, 'function');
  // Up, then back down, then back to the list.
  options.onUp(model.up.id);
  await flush();
  [model, , options] = m.shown.at(-1);
  assert.equal(model.title, 'FIXTURE Baltimore Waterfront Trail');
  assert.equal(options.backLabel, '‹ Back to FIXTURE Stage A');
  options.onBack();
  await flush();
  [model, , options] = m.shown.at(-1);
  assert.equal(model.title, 'FIXTURE Stage A');
  assert.equal(options.backLabel, undefined);
  options.onBack();
  assert.equal(m.shown.at(-1)[0], 'list');
  assert.equal(m.shown.at(-1)[1], list, 'the same list');
});

test('a lit longer trail is thinned again when the camera height changes by a factor of two, not on every move', async () => {
  // A trail of 2,001 points 10 m apart, as a parent no tile carries.
  const step = 10 / 111_320;
  const trail = {
    ...FIXTURE_ROUTES.find((r) => r.id === 'r9000005'),
    id: 'r8900',
    name: 'FIXTURE Dense Trail',
    lines: [Array.from({ length: 2001 }, (_, i) => [-76.7 + i * step, 39.26])],
  };
  const child = {
    ...FIXTURE_ROUTES.find((r) => r.id === 'r9000006'),
    parent: { id: 'r8900', name: 'FIXTURE Dense Trail', side: false },
  };
  const source = createFixtureSource({ routes: [child], parents: [trail] });
  const m = await mount({ source, height: 2000 });
  m.fake.pickOn('walks:r9000006#2/413/517:0');
  m.input().click({ x: 300, y: 200 });
  await flush();
  m.shown.at(-1)[2].onUp('r8900');
  await flush();
  const points = () =>
    m.layer
      ._state()
      .highlight[1].options.geometryInstances.reduce(
        (sum, i) => sum + i.options.geometry.options.positions.length / 2,
        0,
      );
  // 2 km up: 2 px is about 5 m, the floor; every 10 m point is kept.
  const near = points();
  assert.equal(near, 2001);
  // Up by less than twice: not thinned again.
  const camera = m.fake.viewer.camera;
  camera.positionCartographic.height = 2000 * (THIN_AGAIN_RATIO - 0.1);
  m.fake.moved();
  await m.runTimers();
  assert.equal(points(), near);
  // Twice as high and more: thinned for the new height.
  camera.positionCartographic.height = 40_000;
  m.fake.moved();
  await m.runTimers();
  const far = points();
  assert.ok(far < near / 5, `${far} of ${near} points from 40 km`);
  // Back down: finer again.
  camera.positionCartographic.height = 2000;
  m.fake.moved();
  await m.runTimers();
  assert.equal(points(), near);
});

test('a lit long trail is thinned again when the view moves half a screen, and the stretch now in view is fine', async () => {
  // 20,000 points 10 m apart going east from the harbour (about 170 km),
  // wiggling 40 m either side every 8 points: over the cap, so the far
  // parts are thinned coarsely.
  const step = 10 / (111_320 * Math.cos((39.26 * Math.PI) / 180));
  const wiggle = 40 / 110_540;
  const trail = {
    ...FIXTURE_ROUTES.find((r) => r.id === 'r9000005'),
    id: 'r8901',
    name: 'FIXTURE Long Dense Trail',
    lines: [
      Array.from({ length: 20_000 }, (_, i) => [
        -76.7 + i * step,
        39.26 + wiggle * Math.sin((i * 2 * Math.PI) / 8),
      ]),
    ],
  };
  const child = {
    ...FIXTURE_ROUTES.find((r) => r.id === 'r9000006'),
    parent: { id: 'r8901', name: 'FIXTURE Long Dense Trail', side: false },
  };
  // A view about 4 km across at the trail's west end, 5 km up.
  const view = [-76.72, 39.245, -76.67, 39.275];
  const m = await mount({
    source: createFixtureSource({ routes: [child], parents: [trail] }),
    height: 5000,
    view,
  });
  m.fake.pickOn('walks:r9000006#2/413/517:0');
  m.input().click({ x: 300, y: 200 });
  await flush();
  m.shown.at(-1)[2].onUp('r8901');
  await flush();
  const lit = () => m.layer._state().highlight[1];
  const pointsIn = (box) => {
    let count = 0;
    for (const instance of lit().options.geometryInstances) {
      const flat = instance.options.geometry.options.positions;
      for (let i = 0; i < flat.length; i += 2)
        if (
          flat[i] >= box[0] &&
          flat[i] <= box[2] &&
          flat[i + 1] >= box[1] &&
          flat[i + 1] <= box[3]
        )
          count++;
    }
    return count;
  };
  const total = () =>
    lit().options.geometryInstances.reduce(
      (sum, i) => sum + i.options.geometry.options.positions.length / 2,
      0,
    );
  assert.ok(total() <= 5000, `${total()} points`);
  // 60 km east: coarse, before the view gets there.
  const east = [-76.0, 39.245, -75.95, 39.275];
  const coarseThere = pointsIn(east);
  const fineHere = pointsIn(view);
  assert.ok(
    fineHere > coarseThere * 3,
    `${fineHere} here, ${coarseThere} there`,
  );
  // A quarter of a screen: not thinned again.
  const before = lit();
  const width = view[2] - view[0];
  view[0] += width * (THIN_AGAIN_SHIFT / 2);
  view[2] += width * (THIN_AGAIN_SHIFT / 2);
  m.fake.moved();
  await m.runTimers();
  assert.equal(lit(), before, 'the same lines');
  // To the east: thinned again; the stretch now in view is fine.
  view.splice(0, 4, ...east);
  m.fake.moved();
  await m.runTimers();
  assert.notEqual(lit(), before);
  assert.ok(pointsIn(east) > coarseThere * 3, `${pointsIn(east)} now`);
  assert.ok(total() <= 5000);
});
