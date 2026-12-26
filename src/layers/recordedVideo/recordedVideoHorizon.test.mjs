// Personal fork: Recorded Video's pins and landmark diamonds are shown only
// in front of the Earth's horizon. They skip the depth test, and on the
// photoreal map no globe hides the far side, so the worldwide Wikidata set
// (mostly Europe) was drawn through the planet over Baltimore.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Cesium from 'cesium';

import { createRecordedVideoLayer } from './index.js';
import { nearViewRecords, rankVideos } from '../../ui/recordedVideoPanel.js';

const wikidataVideo = (videoId, qid, title, lat, lon) => ({
  videoId,
  title,
  place: title,
  wikidataId: qid,
  lat,
  lon,
  coordinatesQuality: 'site',
  source: 'wikidata',
});

const CHERNOBYL = wikidataVideo(
  'ChErNoByL01',
  'Q1123',
  'Capture of Chernobyl',
  51.389,
  30.099,
);
// About 5 km north of the view's centre.
const NEARBY = wikidataVideo(
  'NeArBy00001',
  'Q2001',
  'Druid Hill Park',
  39.3415,
  -76.6489,
);
// The far side of the Earth from Baltimore (the antipode is off Perth).
const ANTIPODE = wikidataVideo(
  'AnTiPoDe001',
  'Q2002',
  'Indian Ocean',
  -39.29,
  103.35,
);
// 90 degrees of arc from Baltimore: past the limb even from 15,000 km
// (the limb is about 73 degrees off from there).
const QUARTER_ROUND = wikidataVideo(
  'QuArTeR0001',
  'Q2004',
  'Gulf of Guinea',
  0,
  13.35,
);
// 60 degrees of arc from Baltimore: in view from 15,000 km, not from 4 km.
const MID_ATLANTIC = wikidataVideo(
  'MiDaTlAnT01',
  'Q2003',
  'Mid-Atlantic',
  39.3,
  -14,
);

/**
 * A viewer with real Cesium data sources and a camera that can be put
 * anywhere; `frame()` runs pre-render, as each rendered frame does.
 */
function fakeViewer() {
  const dataSources = [];
  const moveEnd = [];
  const preRender = [];
  let at = { lon: -76.64887, lat: 39.29648, height: 3968, heading: 30 };
  const viewer = {
    dataSources: {
      add: (ds) => dataSources.push(ds),
      remove: (ds) => {
        const i = dataSources.indexOf(ds);
        if (i >= 0) dataSources.splice(i, 1);
      },
    },
    scene: {
      canvas: { clientWidth: 800, clientHeight: 600 },
      preRender: {
        addEventListener(fn) {
          preRender.push(fn);
          return () => preRender.splice(preRender.indexOf(fn), 1);
        },
      },
    },
    camera: {
      get positionWC() {
        return Cesium.Cartesian3.fromDegrees(at.lon, at.lat, at.height);
      },
      get positionCartographic() {
        return Cesium.Cartographic.fromDegrees(at.lon, at.lat, at.height);
      },
      get heading() {
        return Cesium.Math.toRadians(at.heading);
      },
      pickEllipsoid: () => Cesium.Cartesian3.fromDegrees(at.lon, at.lat),
      moveEnd: {
        addEventListener(fn) {
          moveEnd.push(fn);
          return () => moveEnd.splice(moveEnd.indexOf(fn), 1);
        },
      },
    },
  };
  return {
    viewer,
    dataSources,
    preRender,
    moveTo(next) {
      at = { ...at, ...next };
      for (const fn of [...preRender]) fn();
      for (const fn of [...moveEnd]) fn();
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

async function mount({ videos, landmarks = [] } = {}) {
  const fake = fakeViewer();
  const opened = [];
  let pick = null;
  const timers = [];
  const layer = createRecordedVideoLayer({
    fetchImpl: async (url) => {
      const path = String(url);
      if (path.endsWith('/wikidata')) return Response.json({ videos });
      if (path.startsWith('/api/video/landmark/near'))
        return Response.json({ landmarks, pending: 0 });
      return Response.json({ videos: [] });
    },
    player: { open: (record) => opened.push(record), close() {} },
    createClickHandler: (v, onPick) => ((pick = onPick), () => {}),
    setTimeoutImpl: (fn) => (timers.push(fn), fn),
    clearTimeoutImpl: (fn) => {
      const i = timers.indexOf(fn);
      if (i >= 0) timers.splice(i, 1);
    },
  });
  layer.init(fake.viewer);
  layer.enable(fake.viewer);
  await layer.update();
  const runTimers = async () => {
    while (timers.length) timers.shift()();
    for (let i = 0; i < 4; i++) await flush();
  };
  await runTimers();
  const pins = fake.dataSources[0];
  const shown = (record) =>
    pins.entities.getById(
      `recorded-video:wd-${record.wikidataId}-${record.videoId}`,
    )?.show;
  return { fake, layer, opened, pick: (e) => pick(e), pins, shown, runTimers };
}

test('over Baltimore at 4 km facing Europe: Chernobyl is behind the horizon, hidden and not clickable; a pin 5 km away is shown', async () => {
  const m = await mount({ videos: [CHERNOBYL, NEARBY, ANTIPODE] });
  assert.equal(m.pins.entities.values.length, 3, 'all three are loaded');
  assert.equal(m.shown(CHERNOBYL), false, 'beyond the horizon: hidden');
  assert.equal(m.shown(ANTIPODE), false);
  assert.equal(m.shown(NEARBY), true, '5 km away: shown');
  // The pins keep skipping the depth test in front of the horizon.
  const near = m.pins.entities.getById(
    `recorded-video:wd-${NEARBY.wikidataId}-${NEARBY.videoId}`,
  );
  assert.equal(
    near.point.disableDepthTestDistance.getValue(),
    Number.POSITIVE_INFINITY,
  );
  // A hidden pin is not there to click.
  m.pick(
    m.pins.entities.getById(
      `recorded-video:wd-${CHERNOBYL.wikidataId}-${CHERNOBYL.videoId}`,
    ),
  );
  assert.equal(m.opened.length, 0, 'a hidden pin plays nothing');
  m.pick(near);
  assert.equal(m.opened[0]?.videoId, NEARBY.videoId);
  // The near-the-view list counts only what is in front of the horizon; a
  // typed search still finds the far one.
  const records = nearViewRecords(m.layer.records(), m.layer.behindHorizon);
  assert.deepEqual(
    records.map((r) => r.videoId),
    [NEARBY.videoId],
  );
  const centre = m.layer.viewCentre();
  assert.equal(
    rankVideos(m.layer.records(), centre, 'chernobyl').length,
    1,
    'search is worldwide',
  );
});

test('moving the camera round the Earth shows and hides the right ones; turning on the spot changes nothing', async () => {
  const m = await mount({ videos: [CHERNOBYL, NEARBY, ANTIPODE] });
  // Turning round at the same place: the horizon is where it was.
  m.fake.moveTo({ heading: 210 });
  assert.equal(m.shown(CHERNOBYL), false);
  assert.equal(m.shown(NEARBY), true);
  // Over Kyiv: Chernobyl in view, Baltimore and the antipode behind.
  m.fake.moveTo({ lon: 30.52, lat: 50.45, height: 20_000 });
  assert.equal(m.shown(CHERNOBYL), true);
  assert.equal(m.shown(NEARBY), false);
  assert.equal(m.shown(ANTIPODE), false);
  // Over the Indian Ocean: only the antipode.
  m.fake.moveTo({ lon: 103.35, lat: -39.29, height: 20_000 });
  assert.deepEqual(
    [m.shown(CHERNOBYL), m.shown(NEARBY), m.shown(ANTIPODE)],
    [false, false, true],
  );
  // Back over Baltimore.
  m.fake.moveTo({ lon: -76.64887, lat: 39.29648, height: 3968 });
  assert.deepEqual(
    [m.shown(CHERNOBYL), m.shown(NEARBY), m.shown(ANTIPODE)],
    [false, true, false],
  );
  // Off: nothing listens to the frames any more.
  m.layer.disable();
  assert.equal(m.fake.preRender.length, 0);
});

test('from 15,000 km the hemisphere facing the camera shows and the other side does not', async () => {
  const m = await mount({
    videos: [CHERNOBYL, NEARBY, ANTIPODE, MID_ATLANTIC, QUARTER_ROUND],
  });
  assert.equal(m.shown(MID_ATLANTIC), false, '60 degrees off: hidden at 4 km');
  m.fake.moveTo({ height: 15_000_000 });
  assert.equal(m.shown(NEARBY), true);
  assert.equal(m.shown(MID_ATLANTIC), true, '60 degrees off: in view');
  assert.equal(m.shown(CHERNOBYL), true, 'about 70 degrees off: in view');
  assert.equal(m.shown(QUARTER_ROUND), false, '90 degrees off: past the limb');
  assert.equal(m.shown(ANTIPODE), false);
});

test('landmark diamonds behind the horizon are hidden and not clickable', async () => {
  const m = await mount({
    videos: [NEARBY],
    landmarks: [
      {
        qid: 'Q1000257',
        label: 'National Aquarium',
        lat: 39.2853,
        lon: -76.6083,
      },
      // A far one, as a wider answer could hold.
      { qid: 'Q4093', label: 'Moscow Kremlin', lat: 55.752, lon: 37.617 },
    ],
  });
  const diamonds = m.fake.dataSources[1];
  const diamond = (qid) =>
    diamonds.entities.getById(`recorded-video:landmark:${qid}`);
  assert.ok(diamond('Q1000257') && diamond('Q4093'), 'both drawn');
  assert.equal(diamond('Q1000257').show, true);
  assert.equal(diamond('Q4093').show, false);
  assert.equal(
    diamond('Q1000257').billboard.disableDepthTestDistance.getValue(),
    Number.POSITIVE_INFINITY,
  );
  const before = m.layer.selectedLandmark();
  m.pick(diamond('Q4093'));
  assert.equal(
    m.layer.selectedLandmark(),
    before,
    'the hidden one is not opened',
  );
});
