// Personal fork: what the Walking Tours layer says (presentation.js): its
// row (class switches, legend with counts in view, status) and its card.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cardModel,
  createWalkCard,
  lengthText,
  listModel,
  LIST_MAX,
  rowControls,
  statusText,
} from './presentation.js';
import { WALK_CLASSES, WALK_CLASS_STYLE } from './classes.js';
import { toCatalog, toRoute } from './source.js';
import { FIXTURE_CATALOG, FIXTURE_ROUTES } from './fixture.js';

const catalog = toCatalog(FIXTURE_CATALOG);

test('the row: a switch per class, the legend counts what is in view, the status says why nothing shows', () => {
  const switched = [];
  const controls = rowControls({
    enabled: true,
    catalog,
    shown: ['heritage', 'long', 'local'],
    counts: { heritage: 3, long: 1, regional: 9, local: 2 },
    onClass: (id, on) => switched.push([id, on]),
  });
  assert.deepEqual(
    controls.chips.map((chip) => [chip.id, chip.label, chip.active]),
    [
      ['class-heritage', 'HERITAGE', true],
      ['class-long', 'LONG', true],
      ['class-regional', 'REGIONAL', false],
      ['class-local', 'LOCAL', true],
    ],
  );
  controls.chips[0].onClick();
  controls.chips[2].onClick();
  assert.deepEqual(switched, [
    ['heritage', false],
    ['regional', true],
  ]);
  assert.deepEqual(
    controls.legend.map(({ label, color, count }) => [label, color, count]),
    [
      ['Heritage and city walks', WALK_CLASS_STYLE.heritage.color, 3],
      ['Long-distance trails', WALK_CLASS_STYLE.long.color, 1],
      ['Local walks', WALK_CLASS_STYLE.local.color, 2],
    ],
    'only the classes shown, with their counts in view',
  );
  assert.deepEqual(
    rowControls({ enabled: false, catalog, shown: WALK_CLASSES }),
    { chips: [], legend: [], info: '' },
  );
  assert.equal(statusText({ catalog: null }), 'Loading the walking routes…');
  assert.match(
    statusText({ catalog: toCatalog({ configured: false }) }),
    /No walking route data yet/,
  );
  assert.match(
    statusText({ catalog: { configured: false, failed: true } }),
    /did not load/,
  );
  assert.equal(
    statusText({ catalog, view: { tooFar: true } }),
    'Zoom in to see walking routes · Built 2026-11-23',
  );
  assert.equal(
    statusText({ catalog, view: { truncated: true }, fixture: true }),
    'FIXTURE DATA, not real routes · Some routes here are not shown',
  );
});

test('the card: name, class, length, operator, stops, links and the attribution', () => {
  const heritage = cardModel(
    toRoute({
      ...FIXTURE_ROUTES.find((r) => r.id === 'r9000002'),
      bbox: [0, 0, 1, 1],
    }),
  );
  assert.equal(heritage.title, 'FIXTURE Mount Vernon Monuments Tour');
  assert.deepEqual(heritage.lines, [
    'Heritage and city walks · local network · 1.9 km',
    'Run by FIXTURE Walking Tours Co.',
    '4 stops',
    'The stops are published; the line between them is ours',
  ]);
  assert.deepEqual(heritage.links, [
    { href: 'https://example.org/mount-vernon', label: 'Website' },
    {
      href: 'https://en.wikipedia.org/wiki/Mount_Vernon%2C_Baltimore',
      label: 'Wikipedia',
    },
  ]);
  assert.equal(heritage.attribution, '© OpenStreetMap contributors');
  const long = cardModel(
    toRoute({ ...FIXTURE_ROUTES.find((r) => r.id === 'r9000004') }),
  );
  assert.equal(
    long.lines[0],
    'Long-distance trails · national network · 182 km, plus 24 km of side paths',
  );
  const loop = cardModel(
    toRoute({ ...FIXTURE_ROUTES.find((r) => r.id === 'r9000006') }),
  );
  assert.equal(loop.lines[0], 'Local walks · 1.4 km · round trip');
  assert.deepEqual(loop.links, []);
  const pin = cardModel(
    toRoute({ ...FIXTURE_ROUTES.find((r) => r.id === 'r9000003') }),
  );
  assert.ok(pin.lines.includes('Only the meeting point is known'));
  const declared = cardModel(toRoute({ id: 'r1', distanceKm: 12.5 }));
  assert.equal(declared.lines[0], 'Local walks · 12.5 km (declared)');
  assert.equal(declared.title, 'Unnamed route');
  assert.equal(cardModel(null), null);
  assert.equal(lengthText(640), '640 m');
  assert.equal(lengthText(1234), '1.2 km');
  assert.equal(lengthText(23456), '23 km');
  assert.equal(lengthText(0), '');
});

test('the card says a route’s side paths beside its length, and when it is a junction network segment; an older build’s card is as before', () => {
  // The live Rheinsteig: 313,572 m measured, 254,363 m of side paths.
  const rheinsteig = cardModel(
    toRoute({
      id: 'r2685',
      class: 'long',
      network: 'iwn',
      name: 'Rheinsteig',
      lengthM: 313572,
      sideLengthM: 254363,
      nodeNetwork: false,
    }),
  );
  assert.equal(
    rheinsteig.lines[0],
    'Long-distance trails · international network · 314 km, plus 254 km of side paths',
  );
  // Short side paths in the card's own units.
  assert.equal(
    cardModel(toRoute({ id: 'r1', lengthM: 4200, sideLengthM: 650 })).lines[0],
    'Local walks · 4.2 km, plus 650 m of side paths',
  );
  // None, or an older build that sends neither field: as before.
  const none = cardModel(
    toRoute({ id: 'r2', lengthM: 4200, sideLengthM: 0, nodeNetwork: false }),
  );
  const older = cardModel(toRoute({ id: 'r3', lengthM: 4200 }));
  assert.equal(none.lines[0], 'Local walks · 4.2 km');
  assert.equal(older.lines[0], 'Local walks · 4.2 km');
  assert.equal(toRoute({ id: 'r3' }).sideLengthM, 0);
  assert.equal(toRoute({ id: 'r3' }).nodeNetwork, false);
  assert.equal(toRoute({ id: 'r4', sideLengthM: 'x' }).sideLengthM, 0);
  assert.equal(toRoute({ id: 'r4', nodeNetwork: 'yes' }).nodeNetwork, false);
  // A node network's segment explains itself.
  const junction = cardModel(
    toRoute({ ...FIXTURE_ROUTES.find((r) => r.id === 'r9000007') }),
  );
  assert.equal(
    junction.lines[0],
    'Local walks · regional network · junction network segment · 1.2 km',
  );
  // The national-trail exception keeps its class and still says so.
  assert.equal(
    cardModel(
      toRoute({
        id: 'r5',
        class: 'long',
        network: 'nwn',
        nodeNetwork: true,
        lengthM: 150000,
      }),
    ).lines[0],
    'Long-distance trails · national network · junction network segment · 150 km',
  );
  // Side paths but no measured length (declared only): the declared length.
  assert.equal(
    cardModel(toRoute({ id: 'r6', distanceKm: 12, sideLengthM: 3000 }))
      .lines[0],
    'Local walks · 12 km (declared), plus 3 km of side paths',
  );
});

/** Just enough DOM for the card. */
class El extends EventTarget {
  constructor(tag) {
    super();
    this.tagName = tag;
    this.children = [];
    this.parent = null;
    this.className = '';
    this.textContent = '';
    this.attributes = {};
    this.listeners = {};
    this.style = { setProperty: (k, v) => (this.style[k] = v) };
  }
  append(...nodes) {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }
  appendChild(node) {
    this.append(node);
    return node;
  }
  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  all(cls) {
    return this.children.flatMap((child) => [
      ...(child.className === cls ? [child] : []),
      ...child.all(cls),
    ]);
  }
}

test('the card opens beside the click, its links open in a new tab, and it closes', () => {
  const body = new El('body');
  const doc = Object.assign(new EventTarget(), {
    body,
    createElement: (tag) => new El(tag),
  });
  const card = createWalkCard({
    document: doc,
    window: { innerWidth: 1000, innerHeight: 700 },
  });
  const model = cardModel(
    toRoute({ ...FIXTURE_ROUTES.find((r) => r.id === 'r9000001') }),
  );
  card.show(model, { x: 900, y: 100 });
  const panel = body.children[0];
  assert.equal(panel.className, 'walk-card');
  assert.equal(
    panel.style.left,
    `${900 - 16 - 280}px`,
    'left of a click near the edge',
  );
  assert.equal(panel.style['--walk-class'], WALK_CLASS_STYLE.heritage.color);
  assert.equal(panel.all('walk-card-title')[0].textContent, model.title);
  const links = panel.all('walk-card-links')[0].children;
  assert.deepEqual(
    links.map((a) => [a.textContent, a.target, a.rel]),
    [
      ['Website ↗', '_blank', 'noopener noreferrer'],
      ['Wikipedia ↗', '_blank', 'noopener noreferrer'],
    ],
  );
  assert.equal(
    panel.all('walk-card-credit')[0].textContent,
    '© OpenStreetMap contributors',
  );
  // Escape closes it; so does its ×.
  const escape = new Event('keydown');
  escape.key = 'Escape';
  doc.dispatchEvent(escape);
  assert.equal(card.isOpen(), false);
  card.show(model, { x: 10, y: 10 });
  assert.equal(
    body.children[0].style.left,
    '26px',
    'right of a click near the left',
  );
  body.children[0].all('walk-card-close')[0].dispatchEvent(new Event('click'));
  assert.equal(body.children.length, 0);
});

test('the list of routes under a click: nearest first, class colour and length, at most 12 rows then "and N more"', () => {
  assert.equal(LIST_MAX, 12);
  const two = listModel([
    { id: 'r1', class: 'heritage', name: 'Old Town Walk', lengthM: 3150 },
    { id: 'r2', class: 'local', name: '', lengthM: null },
  ]);
  assert.equal(two.title, '2 routes here');
  assert.deepEqual(two.rows, [
    {
      id: 'r1',
      title: 'Old Town Walk',
      color: WALK_CLASS_STYLE.heritage.color,
      detail: 'Heritage and city walks · 3.2 km',
    },
    {
      id: 'r2',
      title: 'Unnamed route',
      color: WALK_CLASS_STYLE.local.color,
      detail: 'Local walks',
    },
  ]);
  assert.equal(two.more, '');
  assert.equal(two.attribution, '© OpenStreetMap contributors');
  const many = listModel(
    Array.from({ length: 14 }, (_, i) => ({
      id: `r${i}`,
      class: 'local',
      name: `Segment ${i}`,
      lengthM: 1000 + i,
    })),
  );
  assert.equal(many.title, '14 routes here');
  assert.equal(many.rows.length, 12);
  assert.equal(many.more, 'and 2 more');
  // The layer asks route answers for its first rows only: the total says the rest.
  assert.equal(
    listModel([{ id: 'r1', class: 'long' }], { total: 30 }).more,
    'and 29 more',
  );
});

test('the list opens beside the click; a row lights its route on hover and opens its card on a click; the card goes back; Escape closes', () => {
  const body = new El('body');
  const doc = Object.assign(new EventTarget(), {
    body,
    createElement: (tag) => new El(tag),
  });
  const card = createWalkCard({
    document: doc,
    window: { innerWidth: 1000, innerHeight: 700 },
  });
  const heard = [];
  const model = listModel(
    [
      { id: 'r1', class: 'heritage', name: 'Old Town Walk', lengthM: 3150 },
      { id: 'r2', class: 'long', name: 'Long Trail', lengthM: 182000 },
    ],
    { total: 14 },
  );
  card.showList(
    model,
    { x: 100, y: 100 },
    {
      onOpen: (id) => heard.push(['open', id]),
      onHover: (id) => heard.push(['hover', id]),
    },
  );
  const panel = body.children[0];
  assert.equal(panel.className, 'walk-card walk-card-list');
  assert.equal(panel.all('walk-card-title')[0].textContent, '14 routes here');
  const rows = panel.all('walk-card-row');
  assert.deepEqual(
    rows.map((row) => [
      row.attributes['data-route-id'],
      row.style['--walk-class'],
      row.all('walk-card-row-name')[0].textContent,
      row.all('walk-card-row-detail')[0].textContent,
    ]),
    [
      [
        'r1',
        WALK_CLASS_STYLE.heritage.color,
        'Old Town Walk',
        'Heritage and city walks · 3.2 km',
      ],
      [
        'r2',
        WALK_CLASS_STYLE.long.color,
        'Long Trail',
        'Long-distance trails · 182 km',
      ],
    ],
  );
  assert.equal(
    panel.all('walk-card-line walk-card-more')[0].textContent,
    'and 12 more',
  );
  rows[1].dispatchEvent(new Event('mouseenter'));
  rows[1].dispatchEvent(new Event('mouseleave'));
  rows[1].dispatchEvent(new Event('click'));
  assert.deepEqual(heard, [
    ['hover', 'r2'],
    ['hover', null],
    ['open', 'r2'],
  ]);
  // A card from the list has its way back.
  let back = 0;
  card.show(
    cardModel(toRoute({ ...FIXTURE_ROUTES.find((r) => r.id === 'r9000004') })),
    { x: 100, y: 100 },
    { onBack: () => back++ },
  );
  assert.equal(body.children.length, 1, 'the card replaces the list');
  const button = body.children[0].all('walk-card-back')[0];
  assert.equal(button.textContent, '‹ All routes here');
  button.dispatchEvent(new Event('click'));
  assert.equal(back, 1);
  // A card opened on its own has none.
  card.show(
    cardModel(toRoute({ ...FIXTURE_ROUTES.find((r) => r.id === 'r9000004') })),
  );
  assert.equal(body.children[0].all('walk-card-back').length, 0);
  // The list closes like the card: Escape.
  card.showList(model, {}, {});
  assert.equal(card.isOpen(), true);
  doc.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
  assert.equal(card.isOpen(), false);
  assert.equal(body.children.length, 0);
});

test('the card names the longer trail a route belongs to: part of, side path of, a longer trail; none from an older service', () => {
  const stage = cardModel(
    toRoute({ ...FIXTURE_ROUTES.find((r) => r.id === 'r9000001') }),
  );
  assert.deepEqual(stage.up, {
    id: 'r9000010',
    label: 'Part of FIXTURE Baltimore Waterfront Trail ›',
  });
  const side = cardModel(
    toRoute({ ...FIXTURE_ROUTES.find((r) => r.id === 'r9000006') }),
  );
  assert.equal(
    side.up.label,
    'Side path of FIXTURE Baltimore Waterfront Trail ›',
  );
  // A parent with no name.
  assert.equal(
    cardModel(
      toRoute({ id: 'r1', parent: { id: 'r2', name: null, side: false } }),
    ).up.label,
    'Part of a longer trail ›',
  );
  assert.equal(
    cardModel(toRoute({ id: 'r1', parent: { id: 'r2', side: true } })).up.label,
    'Side path of a longer trail ›',
  );
  // None, an older service without the field, or an id that is no id.
  assert.equal(cardModel(toRoute({ id: 'r1', parent: null })).up, null);
  assert.equal(cardModel(toRoute({ id: 'r1' })).up, null);
  assert.equal(toRoute({ id: 'r1' }).parent, null);
  assert.equal(
    cardModel(toRoute({ id: 'r1', parent: { id: 'bad id!', name: 'X' } })).up,
    null,
  );
});

test('the card’s "Part of" line opens the longer trail; a way back names where it goes', () => {
  const body = new El('body');
  const doc = Object.assign(new EventTarget(), {
    body,
    createElement: (tag) => new El(tag),
  });
  const card = createWalkCard({ document: doc, window: {} });
  const heard = [];
  card.show(
    cardModel(toRoute({ ...FIXTURE_ROUTES.find((r) => r.id === 'r9000001') })),
    {},
    {
      onUp: (id) => heard.push(['up', id]),
      onBack: () => heard.push(['back']),
      backLabel: '‹ Back to FIXTURE Mount Vernon Monuments Tour',
    },
  );
  const panel = body.children[0];
  const up = panel.all('walk-card-up')[0];
  assert.equal(up.textContent, 'Part of FIXTURE Baltimore Waterfront Trail ›');
  assert.equal(up.attributes['data-route-id'], 'r9000010');
  up.dispatchEvent(new Event('click'));
  const back = panel.all('walk-card-back')[0];
  assert.equal(
    back.textContent,
    '‹ Back to FIXTURE Mount Vernon Monuments Tour',
  );
  back.dispatchEvent(new Event('click'));
  assert.deepEqual(heard, [['up', 'r9000010'], ['back']]);
  // No parent: no line.
  card.show(
    cardModel(toRoute({ ...FIXTURE_ROUTES.find((r) => r.id === 'r9000004') })),
    {},
    { onUp: () => heard.push(['never']) },
  );
  assert.equal(body.children[0].all('walk-card-up').length, 0);
});
