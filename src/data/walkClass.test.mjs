// Personal fork: the Walking Tours layer's class rule and its word list
// (walkClass.js, walkWords.json).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  WALK_WORDS,
  classifyWalk,
  foldWalkName,
  heritageWordIn,
  isTransitConnection,
} from './walkClass.js';
import {
  WALK_BANDS,
  WALK_CLASSES,
  higherWalkClass,
  walkClassOfCode,
  walkRelationId,
  walkRouteId,
  walkTileCounts,
  walkTileOf,
} from './walks.js';

const PLAN_LANGUAGES = [
  'en',
  'es',
  'fr',
  'de',
  'it',
  'pt',
  'nl',
  'pl',
  'cs',
  'ru',
  'ja',
];

test('the word list: the plan’s eleven languages, words folded once, none repeated, none generic', () => {
  const file = JSON.parse(
    fs.readFileSync(new URL('./walkWords.json', import.meta.url), 'utf8'),
  );
  assert.deepEqual(Object.keys(file.languages), PLAN_LANGUAGES);
  for (const [language, list] of Object.entries(file.languages)) {
    assert.ok(list.length >= 5, language);
    const folded = list.map(foldWalkName);
    assert.equal(new Set(folded).size, folded.length, `${language} repeats`);
    // Words are stored as the matcher reads them: no capitals, no accents.
    assert.deepEqual(folded, list, `${language} is not folded`);
  }
  // Words that would make ordinary trails heritage.
  for (const generic of [
    'trail',
    'path',
    'loop',
    'walk',
    'weg',
    'sentier',
    'ruta',
    'tropa',
    'stezka',
  ])
    assert.ok(
      !WALK_WORDS.some(([, word]) => word === generic),
      `${generic} is too common`,
    );
});

test('a heritage word in a name, in any language, accents ignored', () => {
  const cases = [
    ['Baltimore Heritage Walk', 'en'],
    ['Historical Riverside Trail', 'en'],
    ['Ruta del Patrimonio', 'es'],
    ['Camino de Santiago - Camino Francés', 'es'],
    ['Sentier du Patrimoine', 'fr'],
    ['Chemin de Compostelle', 'fr'],
    ['Historischer Stadtrundgang', 'de'],
    ['Naturlehrpfad am See', 'de'],
    ['Percorso storico del centro', 'it'],
    ['Roteiro Cultural do Porto', 'pt'],
    ['Stadswandeling Leiden', 'nl'],
    ['Szlak Zabytków Techniki', 'pl'],
    ['Naučná stezka Vyšehrad', 'cs'],
    ['Историческая тропа', 'ru'],
    ['京都歴史散策コース', 'ja'],
  ];
  for (const [name, language] of cases)
    assert.equal(heritageWordIn(name)?.language, language, name);
  for (const name of [
    'Pink Trail',
    'Appalachian Trail',
    'Gwynns Run Walking Path',
    'Rheinsteig',
    '',
  ])
    assert.equal(heritageWordIn(name), null, name);
  assert.equal(
    foldWalkName('  Église   Saint-Étienne '),
    'eglise saint-etienne',
  );
});

test('the class rule: heritage tags or words first, then the network', () => {
  assert.equal(classifyWalk({ network: 'iwn', name: 'E1' }), 'long');
  assert.equal(classifyWalk({ network: 'nwn' }), 'long');
  assert.equal(
    classifyWalk({ network: 'rwn', name: 'Ridge Trail' }),
    'regional',
  );
  assert.equal(classifyWalk({ network: 'lwn', name: 'Pink Trail' }), 'local');
  assert.equal(classifyWalk({}), 'local');
  // Heritage wins over the network.
  assert.equal(classifyWalk({ network: 'iwn', pilgrimage: 'yes' }), 'heritage');
  assert.equal(
    classifyWalk({ network: 'nwn', name: 'Via Francigena' }),
    'heritage',
  );
  assert.equal(classifyWalk({ network: 'lwn', historic: 'yes' }), 'heritage');
  assert.equal(classifyWalk({ tourism: 'yes' }), 'heritage');
  assert.equal(classifyWalk({ educational: 'no' }), 'local');
  assert.equal(
    classifyWalk({ name: 'Ring', 'name:en': 'Old Town Walk' }),
    'heritage',
  );
});

test('classes and bands: codes, the higher of two, tiles of the lon/lat grid, route ids', () => {
  assert.deepEqual(
    WALK_CLASSES.map((entry) => entry.id),
    ['heritage', 'long', 'regional', 'local'],
  );
  assert.equal(walkClassOfCode(2).id, 'long');
  assert.equal(higherWalkClass('local', 'long'), 'long');
  assert.equal(higherWalkClass('heritage', 'long'), 'heritage');
  // Bands go from coarse to fine, each holding long, the finest every class.
  for (let i = 1; i < WALK_BANDS.length; i++) {
    assert.ok(WALK_BANDS[i].tileDeg < WALK_BANDS[i - 1].tileDeg);
    assert.ok(WALK_BANDS[i].maxHeightM < WALK_BANDS[i - 1].maxHeightM);
  }
  for (const band of WALK_BANDS) assert.ok(band.classes.includes('long'));
  assert.deepEqual(
    [...WALK_BANDS.at(-1).classes].sort(),
    WALK_CLASSES.map((entry) => entry.id).sort(),
  );
  // The plan's grid: x from −180°, y from −90°.
  assert.deepEqual(walkTileOf(WALK_BANDS[0], -180, -90), [0, 0]);
  assert.deepEqual(walkTileOf(WALK_BANDS[0], 2.3, 48.85), [18, 13]);
  assert.deepEqual(walkTileCounts(WALK_BANDS[0]), [36, 18]);
  assert.deepEqual(walkTileCounts(WALK_BANDS[2]), [1440, 720]);
  assert.equal(walkRouteId(123456), 'r123456');
  assert.equal(walkRelationId('r123456'), 123456);
  assert.equal(walkRelationId(123456), 123456);
  assert.equal(walkRelationId('w1'), null);
  assert.equal(walkRelationId('r0'), null);
});

test('a transit connection: a transit word in operator or network AND a station at an end; the walks it must keep', () => {
  // The two Baltimore connections (relations 14205571 and 14430881).
  assert.equal(
    isTransitConnection({
      network: 'Baltimore Light RailLink',
      operator: 'Maryland Transit Administration',
      state: 'connection',
      from: 'Mount Royal Station',
      to: 'Penn Station',
    }),
    true,
  );
  assert.equal(
    isTransitConnection({
      network: 'rwn',
      operator: 'Maryland Transit Administration',
      from: 'Annapolis Road & Kent Street bus stop',
      to: 'Westport Light RailLink station',
    }),
    true,
  );
  const keep = {
    // Transport for London runs the London LOOP; its ends name no station.
    'London LOOP': {
      network: 'rwn',
      operator: 'TfL Transport for London',
      from: 'Erith',
      to: 'Purfleet',
    },
    // A Polish PTTK connector: state=connection, a real trail.
    'PTTK connector': {
      network: 'rwn',
      operator: 'PTTK',
      state: 'connection',
      from: 'DZIEKANÓW LEŚNY, MPK',
      to: 'ŻELAZOWA WOLA, parking',
    },
    // A trail from station to station, with no transit operator.
    'Fynn Valley Walk': {
      network: 'lwn',
      from: 'Westerfield Station',
      to: 'Woodbridge Station',
    },
    // "Bussum", "Metropolitan" and "Museumstramway" hold no whole transit word.
    Bussum: {
      operator: 'Historische Kring Bussum',
      from: 'Station Naarden-Bussum',
    },
    Halesowen: {
      operator: 'Dudley Metropolitan Borough Council',
      from: 'Halesowen Bus Station',
    },
    Museumstramway: {
      operator: 'Museumstramway (MT)',
      from: 'Museumstramway Haltestelle Erlaufsee',
    },
    // A tourist association's walk from the Bahnhof.
    Verkehrsverein: { operator: 'Verkehrsverein Freienhagen', from: 'Bahnhof' },
    // Pedibus lines (children's walks to school) stay, as local walks.
    Pedibus: { network: 'Pedibus Alpignano', name: 'Pedibus Scuola Matteotti' },
  };
  for (const [name, tags] of Object.entries(keep))
    assert.equal(isTransitConnection(tags), false, name);
  // A station word as part of a word, in another language.
  assert.equal(
    isTransitConnection({
      operator: 'Verkehrsbetriebe Zürich Tram',
      to: 'Hauptbahnhof',
    }),
    true,
  );
  assert.equal(isTransitConnection({}), false);
});
