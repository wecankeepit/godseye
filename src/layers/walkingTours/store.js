/**
 * Personal fork: the Walking Tours layer's state in the share link, one
 * param `wt`: on or off, then the classes shown as their letters (h
 * heritage, n long, r regional, l local), e.g. `wt=1.hrl`. Left out when the
 * layer is off with every class shown. The layer is local-only (no layer
 * state token): a link that says on turns it on once the page is up, as the
 * World History layer's `wh` does.
 */
import { WALK_CLASSES, WALK_CLASS_STYLE } from './classes.js';

export const WALKS_PARAM = 'wt';

export const defaultWalksState = () => ({
  enabled: false,
  classes: [...WALK_CLASSES],
});

const byCode = new Map(
  WALK_CLASSES.map((id) => [WALK_CLASS_STYLE[id].code, id]),
);

/** The classes kept, in the legend's order, without repeats or unknowns. */
const cleanClasses = (classes) =>
  WALK_CLASSES.filter((id) => (classes || []).includes(id));

/** The state as its share-link token ('' at the defaults). */
export function encodeWalksParam(state) {
  const s = { ...defaultWalksState(), ...state };
  const classes = cleanClasses(s.classes);
  if (!s.enabled && classes.length === WALK_CLASSES.length) return '';
  return `${s.enabled ? 1 : 0}.${classes
    .map((id) => WALK_CLASS_STYLE[id].code)
    .join('')}`;
}

/** encodeWalksParam's token back; the defaults for a missing or bad one. */
export function decodeWalksParam(token) {
  const state = defaultWalksState();
  const match = /^([01])\.([a-z]{0,8})$/.exec(String(token ?? ''));
  if (!match) return state;
  state.enabled = match[1] === '1';
  state.classes = cleanClasses(
    [...match[2]].map((code) => byCode.get(code)).filter(Boolean),
  );
  return state;
}

function hashStateNow() {
  try {
    const hash = String(globalThis.location?.hash || '').slice(1);
    return decodeWalksParam(new URLSearchParams(hash).get(WALKS_PARAM));
  } catch {
    return defaultWalksState();
  }
}

/** @param {{initial?: object}} [options] */
export function createWalksStore({ initial = hashStateNow() } = {}) {
  let state = { ...defaultWalksState(), ...initial };
  state.classes = cleanClasses(state.classes);
  const listeners = new Set();
  const set = (patch) => {
    const next = { ...state, ...patch };
    next.classes = cleanClasses(next.classes);
    if (
      next.enabled === state.enabled &&
      next.classes.join() === state.classes.join()
    )
      return false;
    state = next;
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch (error) {
        console.warn('[Walking tours] listener failed:', error);
      }
    }
    return true;
  };
  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setEnabled: (enabled) => set({ enabled: enabled === true }),
    /** One class shown or hidden. */
    setClass: (id, shown) =>
      WALK_CLASSES.includes(id) &&
      set({
        classes: shown
          ? [...state.classes, id]
          : state.classes.filter((c) => c !== id),
      }),
    shows: (id) => state.classes.includes(id),
    param: () => encodeWalksParam(state),
  };
}

let shared = null;
/** The page's store, made from its hash the first time it is asked for. */
export function walksStore() {
  shared ||= createWalksStore();
  return shared;
}
