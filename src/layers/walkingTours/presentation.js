/**
 * Personal fork: what the Walking Tours layer says in its DATA LAYERS row
 * (a switch per class, the legend with each class's count in view, a line
 * on the build and the view) and on its card (name, class, length,
 * operator, website, Wikipedia, stops, the attribution).
 */
import { formatNumber, msg, t, tn } from '../../i18n/index.js';
import { WALK_CLASSES, WALK_CLASS_STYLE } from './classes.js';

const NETWORK_WORDS = Object.freeze({
  iwn: msg('international'),
  nwn: msg('national'),
  rwn: msg('regional'),
  lwn: msg('local'),
});

/** A length as read: metres under a kilometre, else km with one decimal under 10. */
export function lengthText(metres) {
  if (!Number.isFinite(metres) || metres <= 0) return '';
  if (metres < 1000) return t('{n} m', { n: formatNumber(Math.round(metres)) });
  const km = metres / 1000;
  return t('{n} km', {
    n: formatNumber(km, { maximumFractionDigits: km < 10 ? 1 : 0 }),
  });
}

/**
 * The row's controls: a switch per class, the legend with the count of each
 * class's routes in view, and a line on the build and the view.
 * @param {{enabled: boolean, catalog: object|null, shown: string[],
 *   counts: object, view: {tooFar?: boolean, loading?: boolean,
 *   truncated?: boolean, failed?: boolean}, fixture?: boolean,
 *   onClass: (id: string, shown: boolean) => void}} options
 */
export function rowControls({
  enabled,
  catalog,
  shown,
  counts = {},
  view = {},
  fixture = false,
  onClass,
}) {
  if (!enabled) return { chips: [], legend: [], info: '' };
  const chips = WALK_CLASSES.map((id) => {
    const on = shown.includes(id);
    return {
      id: `class-${id}`,
      label: t(WALK_CLASS_STYLE[id].chip),
      title: on
        ? t('Hide {what}', { what: t(WALK_CLASS_STYLE[id].label) })
        : t('Show {what}', { what: t(WALK_CLASS_STYLE[id].label) }),
      active: on,
      onClick: () => onClass(id, !on),
    };
  });
  const legend = WALK_CLASSES.filter((id) => shown.includes(id)).map((id) => ({
    label: t(WALK_CLASS_STYLE[id].label),
    color: WALK_CLASS_STYLE[id].color,
    count: counts[id] ?? 0,
  }));
  return { chips, legend, info: statusText({ catalog, view, fixture }) };
}

/**
 * The row's line: the build, then what the view shows. No data (nothing
 * built, a build of another format, the service answering 503) says so
 * plainly; only a service that failed says it did not load.
 */
export function statusText({ catalog, view = {}, fixture = false }) {
  if (!catalog) return t('Loading the walking routes…');
  if (!catalog.configured)
    return catalog.failed
      ? t('The walking routes did not load')
      : t('No walking route data yet (npm run walks:build)');
  const parts = [];
  if (fixture) parts.push(t('FIXTURE DATA, not real routes'));
  if (view.tooFar) parts.push(t('Zoom in to see walking routes'));
  else if (view.loading) parts.push(t('Loading…'));
  if (view.truncated) parts.push(t('Some routes here are not shown'));
  if (view.failed) parts.push(t('Some tiles did not load'));
  if (catalog.builtAt && !fixture)
    parts.push(t('Built {date}', { date: catalog.builtAt }));
  return parts.join(' · ');
}

/** The card's content for a route (from /api/walks/route). */
export function cardModel(route) {
  if (!route) return null;
  const style = WALK_CLASS_STYLE[route.class] || WALK_CLASS_STYLE.local;
  const main =
    lengthText(route.lengthM) ||
    (route.distanceKm
      ? t('{n} km (declared)', {
          n: formatNumber(route.distanceKm, { maximumFractionDigits: 1 }),
        })
      : '');
  // The measured length leaves out side paths (approaches, alternatives,
  // excursions); the card says both when there are some.
  const side = lengthText(route.sideLengthM);
  const length =
    main && side
      ? t('{length}, plus {side} of side paths', { length: main, side })
      : main;
  const facts = [
    t(style.label),
    route.network && NETWORK_WORDS[route.network]
      ? t('{level} network', { level: t(NETWORK_WORDS[route.network]) })
      : '',
    // One of a node network's many short junction-to-junction pieces.
    route.nodeNetwork ? t('junction network segment') : '',
    length,
    route.roundtrip ? t('round trip') : '',
  ].filter(Boolean);
  const lines = [facts.join(' · ')];
  if (route.operator)
    lines.push(t('Run by {operator}', { operator: route.operator }));
  if (route.stops.length)
    lines.push(
      tn(route.stops.length, '{count} stop', '{count} stops', {
        count: formatNumber(route.stops.length),
      }),
    );
  if (route.evidence === 'stops')
    lines.push(t('The stops are published; the line between them is ours'));
  if (route.evidence === 'start')
    lines.push(t('Only the meeting point is known'));
  const links = [];
  if (route.website) links.push({ href: route.website, label: t('Website') });
  if (route.wikipedia)
    links.push({ href: route.wikipedia, label: t('Wikipedia') });
  // The longer trail it belongs to, opened from the card.
  const up = route.parent?.id
    ? {
        id: route.parent.id,
        label: route.parent.side
          ? route.parent.name
            ? t('Side path of {name} ›', { name: route.parent.name })
            : t('Side path of a longer trail ›')
          : route.parent.name
            ? t('Part of {name} ›', { name: route.parent.name })
            : t('Part of a longer trail ›'),
      }
    : null;
  return {
    up,
    title: route.name || t('Unnamed route'),
    subtitle:
      route.nameLocal && route.nameLocal !== route.name ? route.nameLocal : '',
    color: style.color,
    lines,
    links,
    attribution: route.attribution || '© OpenStreetMap contributors',
  };
}

/** The most rows a list of routes under a click shows. */
export const LIST_MAX = 12;

/**
 * The list a click on a shared stretch opens: a row per route (name, class
 * colour, class and length), nearest first, at most LIST_MAX, then "and N
 * more".
 * @param {{id: string, class: string, name?: string, lengthM?: number|null}[]} routes
 * @param {{total?: number, attribution?: string}} [options]
 */
export function listModel(routes, { total, attribution } = {}) {
  const list = Array.isArray(routes) ? routes : [];
  const count = Math.max(total ?? list.length, list.length);
  const rows = list.slice(0, LIST_MAX).map((route) => {
    const style = WALK_CLASS_STYLE[route.class] || WALK_CLASS_STYLE.local;
    return {
      id: route.id,
      title: route.name || t('Unnamed route'),
      color: style.color,
      detail: [t(style.label), lengthText(route.lengthM)]
        .filter(Boolean)
        .join(' · '),
    };
  });
  return {
    title: tn(count, '{count} route here', '{count} routes here', {
      count: formatNumber(count),
    }),
    rows,
    more:
      count > rows.length
        ? t('and {count} more', { count: formatNumber(count - rows.length) })
        : '',
    attribution: attribution || '© OpenStreetMap contributors',
  };
}

/** How long a "no route here" or failed-card notice shows, ms. */
export const CARD_NOTICE_MS = 4000;

/**
 * A small floating card beside the click (links can be followed), one at a
 * time; closes with its ×, Escape, or the next click elsewhere.
 * @param {{document?: Document, window?: Window}} [options]
 */
export function createWalkCard({
  document: doc = globalThis.document,
  window: win = globalThis.window,
} = {}) {
  let panel = null;
  const onKey = (event) => {
    if (event.key === 'Escape') close();
  };

  function close() {
    if (!panel) return;
    panel.remove();
    panel = null;
    doc?.removeEventListener?.('keydown', onKey);
  }

  /** Where the card goes: beside the click, kept inside the window. */
  function placeAt(x, y) {
    const width = 280;
    const height = 190;
    const vw = win?.innerWidth || 1280;
    const vh = win?.innerHeight || 800;
    const left = x + 16 + width > vw ? Math.max(8, x - 16 - width) : x + 16;
    const top = Math.min(Math.max(8, y - 24), Math.max(8, vh - height - 8));
    return { left, top };
  }

  /** A fresh panel beside the click with its header (title and ×). */
  function open(title, color, { x = 0, y = 0 } = {}) {
    close();
    panel = doc.createElement('div');
    panel.className = 'walk-card';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', title);
    const { left, top } = placeAt(x, y);
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    if (color) panel.style.setProperty?.('--walk-class', color);
    const header = doc.createElement('div');
    header.className = 'walk-card-header';
    const heading = doc.createElement('span');
    heading.className = 'walk-card-title';
    heading.textContent = title;
    const shut = doc.createElement('button');
    shut.type = 'button';
    shut.className = 'walk-card-close';
    shut.textContent = '×';
    shut.setAttribute('aria-label', t('Close the route card'));
    shut.addEventListener('click', close);
    header.append(heading, shut);
    panel.append(header);
    return panel;
  }

  /**
   * A route's card. `onBack` adds the way back to where it came from (the
   * list, or the card of a part, named by `backLabel`); `onUp` opens the
   * longer trail its `up` line names.
   */
  function show(model, at = {}, { onBack, backLabel, onUp } = {}) {
    if (!doc || !model) return;
    open(model.title, model.color, at);
    if (typeof onBack === 'function') {
      const back = doc.createElement('button');
      back.type = 'button';
      back.className = 'walk-card-back';
      back.textContent = backLabel || t('‹ All routes here');
      back.addEventListener('click', () => onBack());
      panel.append(back);
    }
    if (model.subtitle) {
      const sub = doc.createElement('div');
      sub.className = 'walk-card-subtitle';
      sub.textContent = model.subtitle;
      panel.append(sub);
    }
    for (const text of model.lines) {
      const line = doc.createElement('div');
      line.className = 'walk-card-line';
      line.textContent = text;
      panel.append(line);
    }
    if (model.up && typeof onUp === 'function') {
      const up = doc.createElement('button');
      up.type = 'button';
      up.className = 'walk-card-up';
      up.textContent = model.up.label;
      up.setAttribute('data-route-id', model.up.id);
      up.addEventListener('click', () => onUp(model.up.id));
      panel.append(up);
    }
    if (model.links.length) {
      const links = doc.createElement('div');
      links.className = 'walk-card-links';
      for (const { href, label } of model.links) {
        const a = doc.createElement('a');
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = `${label} ↗`;
        links.append(a);
      }
      panel.append(links);
    }
    const credit = doc.createElement('div');
    credit.className = 'walk-card-credit';
    credit.textContent = model.attribution;
    panel.append(credit);
    doc.body.appendChild(panel);
    doc.addEventListener?.('keydown', onKey);
  }

  /**
   * The routes under a click to choose from: a row each (hover lights the
   * route, a click opens its card), then "and N more".
   */
  function showList(model, at = {}, { onOpen, onHover } = {}) {
    if (!doc || !model) return;
    open(model.title, '', at);
    panel.className = 'walk-card walk-card-list';
    for (const row of model.rows) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'walk-card-row';
      button.style.setProperty?.('--walk-class', row.color);
      button.setAttribute('data-route-id', row.id);
      const name = doc.createElement('span');
      name.className = 'walk-card-row-name';
      name.textContent = row.title;
      const detail = doc.createElement('span');
      detail.className = 'walk-card-row-detail';
      detail.textContent = row.detail;
      button.append(name, detail);
      button.addEventListener('click', () => onOpen?.(row.id));
      button.addEventListener('mouseenter', () => onHover?.(row.id));
      button.addEventListener('mouseleave', () => onHover?.(null));
      button.addEventListener('focus', () => onHover?.(row.id));
      button.addEventListener('blur', () => onHover?.(null));
      panel.append(button);
    }
    if (model.more) {
      const more = doc.createElement('div');
      more.className = 'walk-card-line walk-card-more';
      more.textContent = model.more;
      panel.append(more);
    }
    const credit = doc.createElement('div');
    credit.className = 'walk-card-credit';
    credit.textContent = model.attribution;
    panel.append(credit);
    doc.body.appendChild(panel);
    doc.addEventListener?.('keydown', onKey);
  }

  return { show, showList, close, isOpen: () => Boolean(panel) };
}
