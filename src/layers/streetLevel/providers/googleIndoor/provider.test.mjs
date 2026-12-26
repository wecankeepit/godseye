// Personal fork: the Google indoor-views Street Level provider.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as Cesium from 'cesium';
import { createGoogleIndoorProvider } from './index.js';
import { createGoogleIndoorSource } from './source.js';
import { createGoogleIndoorViewer } from './viewer.js';
import { fetchRadiusM, shouldProbe } from './coverage.js';
import {
  COVERAGE_DEBOUNCE_MS,
  PICK_PREFIX,
  TOUR_LINE_PX,
  TOUR_LIT_PX,
  LINK_CHECKS_MAX,
  LINK_CHECK_MS,
  LINK_FIRST_CHECK_MS,
  linkState,
  embedUrl,
  isPanoId,
  panoDateMs,
  panoExternalUrl,
} from './policy.js';
import { createMapillaryProvider } from '../mapillary/index.js';
import { validateProviders } from '../../registry.js';
import { PROVIDER_COLORS } from '../../policy.js';
import { createStreetLevelLayer } from '../../index.js';
import { rayCamera } from '../../../../testSupport/streetLevelFakes.mjs';

const PANO = 'CAoSLEFGMVFpcE1abc_-123';
const BALTIMORE = { lat: 39.2904, lon: -76.6122 };

function hit(overrides = {}) {
  return {
    panoId: PANO,
    placeId: 'p1',
    name: 'Peabody Library',
    lat: BALTIMORE.lat,
    lon: BALTIMORE.lon,
    panoDate: '2019-05',
    copyright: '© A Photographer',
    checkedAt: 1,
    ...overrides,
  };
}

function fakeSource({
  status = { configured: true, remainingToday: 100 },
  near = { hits: [], unprobedCells: 0 },
  probe = { ok: true, hits: [], newHits: [] },
  key = 'browser-key',
} = {}) {
  const calls = { status: 0, near: [], probe: [] };
  return {
    calls,
    embedKey: () => key,
    getStatus: async () => {
      calls.status++;
      if (status instanceof Error) throw status;
      return status;
    },
    hitsNear: async (query) => {
      calls.near.push(query);
      return typeof near === 'function' ? near(query) : near;
    },
    probe: async (query) => {
      calls.probe.push(query);
      return typeof probe === 'function' ? probe(query) : probe;
    },
  };
}

function fakeContext({ filter = { pano: 'all', sinceMs: null } } = {}) {
  const opened = [];
  let notified = 0;
  return {
    opened,
    notified: () => notified,
    services: {},
    getFilter: () => filter,
    isActive: () => true,
    notify: () => notified++,
    actions: {
      openImage: (id) => opened.push(id),
      reportError() {},
    },
  };
}

function fakeViewer(altitude) {
  const added = [];
  return {
    added,
    camera: Object.assign(rayCamera({ ...BALTIMORE, altitude, pitch: -90 }), {
      moveEnd: new Cesium.Event(),
      changed: new Cesium.Event(),
    }),
    scene: {
      canvas: { clientWidth: 1600, clientHeight: 900 },
      primitives: {
        add: (p) => added.push(p),
        remove: (p) => added.splice(added.indexOf(p), 1),
      },
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test('the definition satisfies the contract next to Mapillary and starts off', () => {
  const def = createGoogleIndoorProvider({ source: fakeSource() });
  const mapillary = createMapillaryProvider({
    source: {
      hasToken: () => true,
      getStatus: async () => ({ configured: true }),
      getTile: async () => new Uint8Array(0),
      getSequenceImages: async () => [],
      nearestImages: async () => [],
    },
  });
  assert.doesNotThrow(() => validateProviders([mapillary, def]));
  assert.equal(def.id, 'gsv-indoor');
  assert.equal(def.name, 'Google indoor views');
  assert.equal(def.pickPrefix, 'gsv-indoor:');
  assert.equal(def.requiresKeyId, 'google-maps');
  assert.equal(def.credit.html, 'Street View imagery © Google');
  assert.equal(def.colors.coverage, PROVIDER_COLORS['gsv-indoor']);
  assert.notEqual(def.colors.coverage, PROVIDER_COLORS.mapillary);
  assert.equal(def.defaultOn, false);
  assert.throws(() => createGoogleIndoorProvider({ source: {} }), /source/);

  const layer = createStreetLevelLayer({ providers: [mapillary, def] });
  const switches = Object.fromEntries(
    layer.getUIState().providers.map((p) => [p.id, p.on]),
  );
  assert.deepEqual(switches, { mapillary: true, 'gsv-indoor': false });
  layer.setParams({ providerSwitches: 'gsv-indoor-1' });
  assert.equal(
    layer.getUIState().providers.find((p) => p.id === 'gsv-indoor').on,
    true,
  );
});

test('the viewer frames only the Maps Embed URL for a valid panorama id', () => {
  assert.equal(
    embedUrl('k ey', PANO),
    `https://www.google.com/maps/embed/v1/streetview?key=k%20ey&pano=${PANO}`,
  );
  for (const bad of [
    '',
    'short',
    '../../../maps',
    `${PANO}&q=x`,
    `${PANO}#`,
    'a'.repeat(65),
    null,
    42,
  ]) {
    assert.equal(isPanoId(bad), false, String(bad));
    assert.equal(embedUrl('key', bad), null, String(bad));
  }
  assert.equal(embedUrl('', PANO), null);
  assert.equal(
    panoExternalUrl(PANO),
    `https://www.google.com/maps/@?api=1&map_action=pano&pano=${PANO}`,
  );
  assert.equal(panoExternalUrl('bad id'), 'https://www.google.com/maps');
  assert.equal(panoDateMs('2019-05'), Date.UTC(2019, 4, 1));
  assert.equal(panoDateMs(null), null);
});

test('status maps the server answer and the browser key', async () => {
  const ready = createGoogleIndoorProvider({ source: fakeSource() }).create(
    fakeContext(),
  );
  assert.deepEqual(await ready.status(), { configured: true });

  const denied = createGoogleIndoorProvider({
    source: fakeSource({
      status: {
        configured: false,
        message: 'enable "Street View Static API"',
      },
    }),
  }).create(fakeContext());
  assert.deepEqual(await denied.status(), { configured: false });
  assert.match(denied.coverageStats().error, /Street View Static API/);

  const keyless = createGoogleIndoorProvider({
    source: fakeSource({ key: '' }),
  }).create(fakeContext());
  await keyless.status();
  assert.equal(keyless.coverageStats().keyRequired, true);

  const offline = createGoogleIndoorProvider({
    source: fakeSource({ status: new Error('offline') }),
  }).create(fakeContext());
  assert.deepEqual(await offline.status(), { configured: false });
});

test('coverage draws database hits and probes unexplored ground when zoomed in', async () => {
  const source = fakeSource({
    near: { hits: [hit()], unprobedCells: 4 },
    probe: {
      ok: true,
      hits: [hit(), hit({ panoId: 'second_pano_id_1234', name: 'Hall' })],
      newHits: [hit({ panoId: 'second_pano_id_1234' })],
      usage: { remainingToday: 90 },
    },
  });
  const context = fakeContext();
  const provider = createGoogleIndoorProvider({ source }).create(context);
  const viewer = fakeViewer(1200);
  provider.init(viewer);
  provider.activate(viewer);
  await provider.status();
  await settle();
  assert.equal(source.calls.near.length >= 1, true);
  const query = source.calls.near.at(-1);
  assert.ok(Math.abs(query.lat - BALTIMORE.lat) < 0.01);
  assert.equal(query.radiusKm, fetchRadiusM(1200) / 1000);
  assert.equal(source.calls.probe.length, 1, 'one probe for the view centre');
  assert.equal(source.calls.probe[0].radiusKm, 0.5);
  assert.equal(provider.coverageStats().count, 2);
  const collection = viewer.added.at(-1);
  assert.ok(collection instanceof Cesium.PointPrimitiveCollection);
  const ids = Array.from(
    { length: collection.length },
    (_, i) => collection.get(i).id,
  );
  assert.deepEqual(ids.sort(), [
    `${PICK_PREFIX.pano}${PANO}`,
    `${PICK_PREFIX.pano}second_pano_id_1234`,
  ]);

  // Switched off: the pins go.
  provider.deactivate();
  assert.equal(viewer.added.length, 0);
});

test('coverage does not probe from high up, and never two at once', async () => {
  const high = fakeSource({ near: { hits: [], unprobedCells: 9 } });
  const provider = createGoogleIndoorProvider({ source: high }).create(
    fakeContext(),
  );
  const viewer = fakeViewer(8000);
  provider.activate(viewer);
  await provider.status();
  await settle();
  assert.ok(high.calls.near.length >= 1);
  assert.equal(high.calls.probe.length, 0);

  let release;
  const slow = fakeSource({
    near: { hits: [], unprobedCells: 3 },
    probe: () =>
      new Promise((resolve) => {
        release = () => resolve({ ok: true, hits: [] });
      }),
  });
  const low = createGoogleIndoorProvider({ source: slow }).create(
    fakeContext(),
  );
  const lowViewer = fakeViewer(800);
  low.activate(lowViewer);
  await low.status();
  await settle();
  await low.refreshCoverage();
  await settle();
  assert.equal(slow.calls.probe.length, 1);
  assert.equal(low.coverageStats().loading, true);
  release();
  await settle();
  assert.equal(low.coverageStats().loading, false);
  low.deactivate();
});

test('a refused probe surfaces the reason and holds further probes', async () => {
  const source = fakeSource({
    near: { hits: [], unprobedCells: 3 },
    probe: {
      ok: false,
      configured: false,
      reason: 'not_enabled',
      error: 'enable "Street View Static API"',
      hits: [],
    },
  });
  const provider = createGoogleIndoorProvider({ source }).create(fakeContext());
  provider.activate(fakeViewer(900));
  await provider.status();
  await settle();
  assert.equal(source.calls.probe.length, 1);
  assert.match(provider.coverageStats().error, /Street View Static API/);
  await provider.refreshCoverage();
  await settle();
  assert.equal(source.calls.probe.length, 1, 'held back');
  provider.deactivate();
});

test('the probe decision and fetch radius', () => {
  const base = {
    heightM: 1000,
    unprobedCells: 2,
    probing: false,
    holdUntil: 0,
    now: 10,
    remainingToday: 5,
  };
  assert.equal(shouldProbe(base), true);
  assert.equal(shouldProbe({ ...base, heightM: 3500 }), false);
  assert.equal(shouldProbe({ ...base, unprobedCells: 0 }), false);
  assert.equal(shouldProbe({ ...base, probing: true }), false);
  assert.equal(shouldProbe({ ...base, holdUntil: 20 }), false);
  assert.equal(shouldProbe({ ...base, remainingToday: 0 }), false);
  assert.equal(shouldProbe({ ...base, remainingToday: undefined }), true);
  assert.equal(fetchRadiusM(100), 400);
  assert.equal(fetchRadiusM(2000), 3000);
  assert.equal(fetchRadiusM(1e6), 8000);
  assert.ok(COVERAGE_DEBOUNCE_MS > 0);
});

test('picks open panoramas; nearestImage finds the closest hit that passes the filter', async () => {
  const context = fakeContext();
  const source = fakeSource({
    near: {
      hits: [
        hit({ panoId: 'near_pano_id_0001', lat: BALTIMORE.lat + 0.0005 }),
        hit({ panoId: 'far_pano_id_00002', lat: BALTIMORE.lat + 0.01 }),
      ],
      unprobedCells: 0,
    },
  });
  const provider = createGoogleIndoorProvider({ source }).create(context);
  provider.activate(fakeViewer(1500));
  await provider.status();
  await settle();
  assert.equal(provider.handlePick(`${PICK_PREFIX.pano}${PANO}`), true);
  assert.equal(provider.handlePick(`${PICK_PREFIX.pano}bad id`), false);
  assert.equal(provider.handlePick('mly:img:1'), false);
  assert.deepEqual(context.opened, [PANO]);
  assert.equal(await provider.nearestImage(BALTIMORE), 'near_pano_id_0001');
  assert.equal(
    await provider.nearestImage({ ...BALTIMORE, lat: BALTIMORE.lat - 0.02 }),
    null,
  );

  const flat = fakeContext({ filter: { pano: 'flat', sinceMs: null } });
  const flatProvider = createGoogleIndoorProvider({ source }).create(flat);
  flatProvider.activate(fakeViewer(1500));
  await flatProvider.status();
  await settle();
  assert.equal(await flatProvider.nearestImage(BALTIMORE), null);
  assert.equal(flatProvider.coverageStats().count, 0);
  const recent = fakeContext({
    filter: { pano: 'all', sinceMs: Date.UTC(2020, 0, 1) },
  });
  const recentProvider = createGoogleIndoorProvider({ source }).create(recent);
  recentProvider.activate(fakeViewer(1500));
  await recentProvider.status();
  await settle();
  assert.equal(await recentProvider.nearestImage(BALTIMORE), null);
});

/** Just enough DOM for the iframe adapter: setting `src` fires `load`. */
function fakeDom() {
  const make = (tag) => {
    const listeners = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      style: {},
      attributes: {},
      children: [],
      parent: null,
      isConnected: true,
      setAttribute(name, value) {
        this.attributes[name] = value;
      },
      appendChild(child) {
        child.parent = this;
        this.children.push(child);
      },
      remove() {
        this.parent?.children.splice(this.parent.children.indexOf(this), 1);
        this.parent = null;
        this.isConnected = false;
      },
      addEventListener: (type, fn) => type === 'load' && listeners.add(fn),
      removeEventListener: (type, fn) => listeners.delete(fn),
    };
    let src = '';
    Object.defineProperty(el, 'src', {
      get: () => src,
      set(value) {
        src = value;
        queueMicrotask(() => [...listeners].forEach((fn) => fn()));
      },
    });
    return el;
  };
  const doc = {
    createElement: make,
    defaultView: { getComputedStyle: () => ({ position: 'static' }) },
  };
  const host = make('div');
  host.ownerDocument = doc;
  return { host };
}

test('the iframe adapter opens the embed and emits a pose from the hit', async () => {
  const { host } = fakeDom();
  const viewer = createGoogleIndoorViewer({
    source: { embedKey: () => 'browser-key' },
    lookup: (id) => (id === PANO ? hit() : null),
  });
  const poses = [];
  viewer.onPose((pose) => poses.push(pose));
  await assert.rejects(viewer.open(PANO), /not mounted/);
  await viewer.mount(host);
  await viewer.mount(host);
  assert.equal(host.children.length, 1, 'mount is idempotent');
  assert.equal(host.style.position, 'relative');
  const frame = host.children[0].children[0];
  assert.equal(frame.tagName, 'IFRAME');
  assert.equal(
    frame.attributes.referrerpolicy,
    'strict-origin-when-cross-origin',
  );
  await viewer.open(PANO);
  assert.equal(frame.src, embedUrl('browser-key', PANO));
  assert.equal(poses.length, 1);
  assert.deepEqual(poses[0], {
    providerId: 'gsv-indoor',
    imageId: PANO,
    position: { lon: BALTIMORE.lon, lat: BALTIMORE.lat },
    bearing: null,
    tilt: 0,
    altitude: null,
    isPano: true,
    capturedAt: Date.UTC(2019, 4, 1),
    creator: 'A Photographer',
    sequenceId: null,
    externalUrl: panoExternalUrl(PANO),
  });
  await assert.rejects(viewer.open('javascript:alert(1)'), /panorama id/);
  assert.equal(frame.src, embedUrl('browser-key', PANO));
  viewer.close();
  assert.equal(frame.src, 'about:blank');
  viewer.unmount();
  assert.equal(host.children.length, 0);
  assert.ok(!host.style.position, 'the host position is restored');

  const keyless = createGoogleIndoorViewer({ source: { embedKey: () => '' } });
  await keyless.mount(fakeDom().host);
  await assert.rejects(keyless.open(PANO), /GOOGLE_MAPS_API_KEY/);
});

test('the source calls the local routes', async () => {
  const requests = [];
  const source = createGoogleIndoorSource({
    apiKey: ' key ',
    fetchImpl: async (url, init = {}) => {
      requests.push([url, init.method || 'GET', init.body || null]);
      if (url.endsWith('/probe'))
        return { ok: false, status: 409, json: async () => ({ busy: true }) };
      if (url.includes('fail'))
        return {
          ok: false,
          status: 500,
          json: async () => ({ error: 'boom' }),
        };
      return { ok: true, status: 200, json: async () => ({ hits: [] }) };
    },
  });
  assert.equal(source.embedKey(), 'key');
  await source.getStatus();
  await source.hitsNear({ lat: 39.29041234, lon: -76.6122, radiusKm: 1.23456 });
  assert.deepEqual(await source.probe({ lat: 1, lon: 2, radiusKm: 0.5 }), {
    busy: true,
  });
  assert.deepEqual(requests, [
    ['/api/streetview/indoor/status', 'GET', null],
    [
      '/api/streetview/indoor?near=39.290412%2C-76.612200&radiusKm=1.235',
      'GET',
      null,
    ],
    [
      '/api/streetview/indoor/probe',
      'POST',
      '{"lat":1,"lon":2,"radiusKm":0.5}',
    ],
  ]);
  const failing = createGoogleIndoorSource({
    route: '/fail',
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: 'boom' }),
    }),
  });
  await assert.rejects(failing.getStatus(), /boom/);
});

/** A building with a walk-through (three linked panoramas), one single photo and one not yet checked. */
const A = 'tour_pano_A_123456';
const B = 'tour_pano_B_123456';
const C = 'tour_pano_C_123456';
const SINGLE = 'single_photo_12345';
const UNKNOWN = 'unknown_pano_12345';
function linkedAnswer() {
  const at = (i) => ({ lat: BALTIMORE.lat + i * 0.0001, lon: BALTIMORE.lon });
  return {
    hits: [
      hit({ panoId: A, ...at(0), links: 1, tour: 'tour-1' }),
      hit({ panoId: B, ...at(1), links: 2, tour: 'tour-1' }),
      hit({ panoId: C, ...at(2), links: 1, tour: 'tour-1', method: 'link' }),
      hit({ panoId: SINGLE, ...at(5), links: 0, tour: null }),
      hit({ panoId: UNKNOWN, ...at(8), links: null, tour: null }),
    ],
    unprobedCells: 0,
    tours: [
      {
        id: 'tour-1',
        count: 12,
        panos: [A, B, C],
        // [B, A] repeats [A, B]; a pano outside the tour is no edge.
        edges: [
          [A, B],
          [B, C],
          [B, A],
          [C, SINGLE],
        ],
      },
    ],
  };
}

async function mountIndoor(near) {
  const source = fakeSource({ near });
  const context = fakeContext();
  const provider = createGoogleIndoorProvider({ source }).create(context);
  const viewer = fakeViewer(1200);
  provider.init(viewer);
  provider.activate(viewer);
  await provider.status();
  await settle();
  const pins = () => {
    const collection = viewer.added.find(
      (p) => p instanceof Cesium.PointPrimitiveCollection,
    );
    const out = new Map();
    for (let i = 0; i < collection.length; i++) {
      const pin = collection.get(i);
      out.set(pin.id.slice(PICK_PREFIX.pano.length), pin);
    }
    return out;
  };
  const lines = () => viewer.added.find((p) => p instanceof Cesium.Primitive);
  return { provider, viewer, context, pins, lines };
}

test('pins tell a walk-through, a single photo and an unknown panorama apart', async () => {
  assert.equal(linkState({ tour: 'x', links: 2 }), 'tour');
  assert.equal(linkState({ tour: null, links: 0 }), 'single');
  assert.equal(linkState({ links: null }), 'unknown');
  assert.equal(linkState({}), 'unknown', 'an older server');
  const m = await mountIndoor(linkedAnswer());
  const pins = m.pins();
  assert.equal(pins.size, 5);
  const css = (color) => color.toCssHexString();
  // A walk-through: filled in the source colour with a dark rim.
  assert.equal(
    css(pins.get(A).color),
    PROVIDER_COLORS['gsv-indoor'].toLowerCase(),
  );
  assert.equal(css(pins.get(A).outlineColor), '#0b0f14');
  // A single photo: a ring in the source colour.
  assert.equal(pins.get(SINGLE).color.alpha, 0);
  assert.equal(
    css(pins.get(SINGLE).outlineColor),
    PROVIDER_COLORS['gsv-indoor'].toLowerCase(),
  );
  assert.equal(pins.get(SINGLE).outlineWidth, 3);
  // Unknown: as before.
  assert.equal(
    css(pins.get(UNKNOWN).color),
    PROVIDER_COLORS['gsv-indoor'].toLowerCase(),
  );
  assert.equal(css(pins.get(UNKNOWN).outlineColor), '#ffffff');
  assert.equal(pins.get(UNKNOWN).outlineWidth, 2);
  for (const pin of pins.values())
    assert.equal(pin.disableDepthTestDistance, Number.POSITIVE_INFINITY);
  // The panel: a walk-through counted once; the legend's two marks.
  const stats = m.provider.coverageStats();
  assert.equal(stats.count, 3);
  assert.deepEqual(stats.breakdown, { walkThroughs: 1, singles: 1, others: 1 });
  assert.deepEqual(
    stats.legend.map((entry) => [entry.key, entry.mark]),
    [
      ['walk-through', 'path'],
      ['single', 'ring'],
    ],
  );
});

test('a walk-through is drawn as thin lines along its edges; selecting it lights the whole tour', async () => {
  const m = await mountIndoor(linkedAnswer());
  let lines = m.lines();
  assert.ok(lines, 'the tour has lines');
  const ids = lines.geometryInstances.map((i) => i.id);
  assert.deepEqual(
    ids,
    [`${PICK_PREFIX.tour}tour-1#0`, `${PICK_PREFIX.tour}tour-1#1`],
    'A–B and B–C, the repeat and the outside edge dropped',
  );
  for (const instance of lines.geometryInstances)
    assert.equal(instance.geometry._width, TOUR_LINE_PX);
  assert.ok(
    lines.depthFailAppearance,
    'seen through the building, as the pins',
  );
  // Selecting the tour (one of its panoramas opened) lights it whole.
  await m.provider.selectSequence('tour-1');
  lines = m.lines();
  for (const instance of lines.geometryInstances)
    assert.equal(instance.geometry._width, TOUR_LIT_PX);
  const pins = m.pins();
  const selected = Cesium.Color.fromCssColorString('#00d4ff').toCssHexString();
  for (const id of [A, B, C])
    assert.equal(pins.get(id).color.toCssHexString(), selected, id);
  assert.notEqual(pins.get(UNKNOWN).color.toCssHexString(), selected);
  assert.deepEqual(m.provider.sequenceStats(), {
    selectedId: 'tour-1',
    images: 12,
    loading: false,
  });
  // Esc: unlit.
  m.provider.clearSequence();
  assert.equal(m.lines().geometryInstances[0].geometry._width, TOUR_LINE_PX);
  assert.equal(m.provider.sequenceStats().selectedId, null);
  // A click on a tour line opens the panorama nearest the click.
  assert.equal(
    m.provider.handlePick(`${PICK_PREFIX.tour}tour-1#1`, {
      groundPoint: () => ({ lat: BALTIMORE.lat + 0.00019, lon: BALTIMORE.lon }),
    }),
    true,
  );
  assert.deepEqual(m.context.opened, [C]);
  assert.equal(m.provider.handlePick(`${PICK_PREFIX.tour}nope#0`), false);
});

test('an answer without the new fields looks as before: plain pins, no lines, counted one by one', async () => {
  const m = await mountIndoor({
    hits: [hit(), hit({ panoId: 'second_pano_id_1234', name: 'Hall' })],
    unprobedCells: 0,
  });
  const pins = m.pins();
  for (const pin of pins.values()) {
    assert.equal(pin.outlineColor.toCssHexString(), '#ffffff');
    assert.equal(pin.outlineWidth, 2);
  }
  assert.equal(m.lines(), undefined, 'no tour lines');
  const stats = m.provider.coverageStats();
  assert.equal(stats.count, 2);
  assert.equal('breakdown' in stats, false);
  assert.equal('legend' in stats, false);
});

test('the viewer says what is known of an opened panorama’s links, and a walk-through is its sequence', async () => {
  const answer = linkedAnswer();
  const hits = new Map(answer.hits.map((h) => [h.panoId, h]));
  const viewer = createGoogleIndoorViewer({
    source: { embedKey: () => 'browser-key' },
    lookup: (id) => hits.get(id) || null,
    lookupTour: (id) => (id === 'tour-1' ? { id, count: 12 } : null),
  });
  const poses = [];
  viewer.onPose((pose) => poses.push(pose));
  await viewer.mount(fakeDom().host);
  for (const id of [B, SINGLE, UNKNOWN]) await viewer.open(id);
  assert.deepEqual(poses[0].linkage, { kind: 'walk-through', panoramas: 12 });
  assert.equal(poses[0].sequenceId, 'tour-1');
  assert.deepEqual(poses[1].linkage, { kind: 'single' });
  assert.equal(poses[1].sequenceId, null);
  assert.equal('linkage' in poses[2], false, 'unknown: nothing extra');
});

/** Let promises settle without the (mocked) timers. */
const drain = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

test('after a probe the view is asked again while the server walks links, and pins turn from unknown to walk-through', async (t) => {
  // The view before the walk: unknown links; after it, the tour.
  let walked = false;
  let walking = 2;
  const unknown = linkedAnswer();
  for (const h of unknown.hits) {
    h.links = null;
    h.tour = null;
  }
  delete unknown.tours;
  const source = fakeSource({
    status: { configured: true, remainingToday: 100 },
    near: () => (walked ? linkedAnswer() : { ...unknown, unprobedCells: 4 }),
    probe: { ok: true, hits: unknown.hits, newHits: unknown.hits },
  });
  // The status reports the walk running twice, then ready.
  source.getStatus = async () => {
    source.calls.status++;
    if (source.calls.status === 1)
      return {
        configured: true,
        remainingToday: 100,
        links: { state: 'ready' },
      };
    const state = walking-- > 0 ? 'walking' : 'ready';
    if (state === 'ready') walked = true;
    return { configured: true, remainingToday: 100, links: { state } };
  };
  const context = fakeContext();
  const provider = createGoogleIndoorProvider({ source }).create(context);
  const viewer = fakeViewer(1200);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  provider.init(viewer);
  provider.activate(viewer);
  await provider.status();
  await drain();
  assert.equal(source.calls.probe.length, 1);
  const pin = (id) => {
    const c = viewer.added.find(
      (p) => p instanceof Cesium.PointPrimitiveCollection,
    );
    for (let i = 0; i < c.length; i++)
      if (c.get(i).id === `${PICK_PREFIX.pano}${id}`) return c.get(i);
    return null;
  };
  assert.equal(
    pin(A).outlineColor.toCssHexString(),
    '#ffffff',
    'unknown at first',
  );
  const asked = () => source.calls.near.length;
  const before = asked();
  // A few seconds later: the status (walking) and the view again.
  t.mock.timers.tick(LINK_FIRST_CHECK_MS);
  await drain();
  assert.equal(asked(), before + 1);
  t.mock.timers.tick(LINK_CHECK_MS);
  await drain();
  t.mock.timers.tick(LINK_CHECK_MS);
  await drain();
  // The walk is done: the tour is drawn, the pins are a walk-through.
  assert.equal(pin(A).outlineColor.toCssHexString(), '#0b0f14');
  assert.equal(pin(SINGLE).color.alpha, 0);
  assert.equal(provider.coverageStats().count, 3);
  const settled = asked();
  // Ready: no more asking.
  t.mock.timers.tick(LINK_CHECK_MS * 5);
  await drain();
  assert.equal(asked(), settled);
  provider.deactivate();
});

test('a link walk that never finishes is asked at most a dozen times; off, nothing is asked', async (t) => {
  const source = fakeSource({
    near: { hits: [hit()], unprobedCells: 4 },
    probe: { ok: true, hits: [hit()], newHits: [hit()] },
  });
  source.getStatus = async () => {
    source.calls.status++;
    return {
      configured: true,
      remainingToday: 100,
      links: { state: 'walking' },
    };
  };
  const provider = createGoogleIndoorProvider({ source }).create(fakeContext());
  const viewer = fakeViewer(1200);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  provider.init(viewer);
  provider.activate(viewer);
  await provider.status();
  await drain();
  const statusBefore = source.calls.status;
  for (let i = 0; i < LINK_CHECKS_MAX + 5; i++) {
    t.mock.timers.tick(LINK_FIRST_CHECK_MS + LINK_CHECK_MS);
    await drain();
  }
  // One status ask per check, at most LINK_CHECKS_MAX, even though each
  // check's refresh probes the still-unprobed view again.
  assert.equal(source.calls.status - statusBefore, LINK_CHECKS_MAX);
  provider.deactivate();
  const after = source.calls.status;
  t.mock.timers.tick(LINK_CHECK_MS * 20);
  await drain();
  assert.equal(source.calls.status, after, 'switched off: no more asking');
});

test('the panel says when the server is not finding links: daily cap, held back, off', async () => {
  for (const [state, words] of [
    ['cap', 'Walk-through check paused: daily cap reached'],
    ['held', 'Walk-through check held back'],
    ['off', 'Walk-through check is off'],
    ['ready', ''],
    ['walking', ''],
  ]) {
    const source = fakeSource({
      status: {
        configured: true,
        remainingToday: 100,
        links: { state, reason: 'x' },
      },
      near: { hits: [hit()], unprobedCells: 0 },
    });
    const provider = createGoogleIndoorProvider({ source }).create(
      fakeContext(),
    );
    const viewer = fakeViewer(1200);
    provider.init(viewer);
    provider.activate(viewer);
    await provider.status();
    await settle();
    assert.equal(provider.coverageStats().hint, words, state);
    provider.deactivate();
  }
});

test('a tour naming panoramas outside the hits draws only the edges with both ends known; undated link finds keep their tour under SINCE', async () => {
  const answer = linkedAnswer();
  // C is outside the answered area: in the tour, not among the hits.
  answer.hits = answer.hits.filter((h) => h.panoId !== C);
  // B was found by the walk: no date.
  const b = answer.hits.find((h) => h.panoId === B);
  b.panoDate = null;
  b.method = 'link';
  const m = await mountIndoor(answer);
  assert.deepEqual(
    m.lines().geometryInstances.map((i) => i.id),
    [`${PICK_PREFIX.tour}tour-1#0`],
    'A–B only; B–C has no position for C',
  );
  // SINCE 2019-01: A is from 2019-05, so the undated B stays beside it.
  const source = fakeSource({ near: answer });
  const context = fakeContext({
    filter: { pano: 'all', sinceMs: Date.UTC(2019, 0, 1) },
  });
  const provider = createGoogleIndoorProvider({ source }).create(context);
  const viewer = fakeViewer(1200);
  provider.init(viewer);
  provider.activate(viewer);
  await provider.status();
  await settle();
  const c = viewer.added.find(
    (p) => p instanceof Cesium.PointPrimitiveCollection,
  );
  const ids = Array.from({ length: c.length }, (_, i) => c.get(i).id);
  assert.ok(
    ids.includes(`${PICK_PREFIX.pano}${B}`),
    'the undated walk-through panorama is kept',
  );
  provider.deactivate();
});

/**
 * What Cesium checks when it first renders a Primitive, run here without a
 * GPU: the per-instance attributes common to every instance become the batch
 * table, and each appearance's vertex shader is matched against it by
 * Cesium's own Primitive._updateColorAttribute, the function that threw
 * "A depthFailColor per-instance attribute is required..." in the browser.
 * A unit test never renders, so this calls that check directly on the
 * primitive the layer built.
 */
function assertRenderable(primitive) {
  const instances = primitive.geometryInstances;
  assert.ok(instances.length > 0);
  const names = Object.keys(instances[0].attributes).filter((name) =>
    instances.every((instance) => instance.attributes[name] !== undefined),
  );
  const fake = {
    _batchTableAttributeIndices: Object.fromEntries(
      names.map((name, i) => [name, i]),
    ),
  };
  Cesium.Primitive._updateColorAttribute(
    fake,
    primitive.appearance.vertexShaderSource,
    false,
  );
  if (primitive.depthFailAppearance)
    Cesium.Primitive._updateColorAttribute(
      fake,
      primitive.depthFailAppearance.vertexShaderSource,
      true,
    );
}

test('the check above catches a depth-fail appearance without depthFailColor, as Cesium does when it renders', () => {
  const instance = (attributes) =>
    new Cesium.GeometryInstance({
      geometry: new Cesium.PolylineGeometry({
        positions: Cesium.Cartesian3.fromDegreesArray([0, 0, 1, 1]),
      }),
      attributes,
    });
  const colour = Cesium.ColorGeometryInstanceAttribute.fromColor(
    Cesium.Color.RED,
  );
  const broken = new Cesium.Primitive({
    geometryInstances: [instance({ color: colour })],
    appearance: new Cesium.PolylineColorAppearance(),
    depthFailAppearance: new Cesium.PolylineColorAppearance(),
  });
  assert.throws(() => assertRenderable(broken), /depthFailColor/);
  const fine = new Cesium.Primitive({
    geometryInstances: [instance({ color: colour, depthFailColor: colour })],
    appearance: new Cesium.PolylineColorAppearance(),
    depthFailAppearance: new Cesium.PolylineColorAppearance(),
  });
  assertRenderable(fine);
});

test('tour lines pass Cesium’s render-time attribute check, unlit and lit (the "Rendering has stopped" fault)', async () => {
  const m = await mountIndoor(linkedAnswer());
  const unlit = m.lines();
  assert.ok(unlit.depthFailAppearance, 'seen through walls');
  assertRenderable(unlit);
  for (const instance of unlit.geometryInstances) {
    assert.ok(instance.attributes.color, 'color');
    assert.ok(instance.attributes.depthFailColor, 'depthFailColor');
  }
  await m.provider.selectSequence('tour-1');
  assertRenderable(m.lines());
  // Every primitive the source adds: the pins are a PointPrimitiveCollection
  // (no geometry instances, no depth-fail appearance); the lines as above.
  for (const added of m.viewer.added)
    if (added instanceof Cesium.Primitive) assertRenderable(added);
    else assert.ok(added instanceof Cesium.PointPrimitiveCollection);
});
