// Personal fork: "Google indoor views" Street Level provider.
import { msg } from '../../../../i18n/marker.js';
import { createIndoorCoverage } from './coverage.js';
import { createGoogleIndoorViewer } from './viewer.js';
import { passesImageryFilter } from '../../filter.js';
import { metresBetween } from '../../view.js';
import {
  COLORS,
  GSV_INDOOR_CREDIT_HTML,
  GSV_INDOOR_KEY_ID,
  GSV_INDOOR_LABEL,
  GSV_INDOOR_NAME,
  GSV_INDOOR_PROVIDER_ID,
  GSV_INDOOR_SOURCE_METHODS,
  NEAREST_INDOOR_RADIUS_M,
  LINK_STATE_HINTS,
  PICK_PREFIX,
  PROBE_BACKOFF_MS,
  isPanoId,
  panoDateMs,
} from './policy.js';

/** The legend's marks for what is known of a panorama's links. */
const LINK_LEGEND = Object.freeze([
  Object.freeze({
    key: 'walk-through',
    label: msg('Walk-through'),
    mark: 'path',
  }),
  Object.freeze({
    key: 'single',
    label: msg('Single 360° photo'),
    mark: 'ring',
  }),
]);

function createProviderState(context) {
  return {
    context,
    viewer: null,
    /** null until the first status; false when the server cannot probe. */
    configured: null,
    keyRequired: false,
    usage: null,
    /** The server's link walk: {state: 'ready'|'walking'|'cap'|'held'|'off', reason?}, or null. */
    links: null,
    coverage: {
      hits: new Map(),
      /** tour id → {id, count, panos, edges}, from the answers' `tours`. */
      tours: new Map(),
      /** Whether an answer carried `tours` (a server that knows links). */
      linkAware: false,
      selectedTour: null,
      linkTimer: null,
      breakdown: { walkThroughs: 0, singles: 0, others: 0 },
      collection: null,
      tourLines: null,
      drawn: 0,
      loading: false,
      probing: false,
      hint: '',
      error: null,
      holdUntil: 0,
      lastProbe: null,
      debounceTimer: null,
      fetchAbort: null,
      probeAbort: null,
      removeCameraListener: null,
    },
  };
}

/**
 * Places with Google Street View indoor imagery or photospheres, found by the
 * server's metadata probes and kept in its database; opened in the Maps Embed
 * viewer. Off until switched on. `source` is ./source.js or a stand-in.
 * @returns {import('../../registry.js').StreetLevelProvider}
 */
export function createGoogleIndoorProvider({ source }) {
  if (
    !GSV_INDOOR_SOURCE_METHODS.every(
      (method) => typeof source?.[method] === 'function',
    )
  )
    throw new TypeError('A Google indoor-views source is required');

  return Object.freeze({
    id: GSV_INDOOR_PROVIDER_ID,
    name: GSV_INDOOR_NAME,
    label: GSV_INDOOR_LABEL,
    requiresKeyId: GSV_INDOOR_KEY_ID,
    pickPrefix: PICK_PREFIX.root,
    colors: COLORS,
    credit: Object.freeze({ html: GSV_INDOOR_CREDIT_HTML }),
    defaultOn: false,

    create(context) {
      const state = createProviderState(context);
      const coverage = createIndoorCoverage({ state, source });
      const viewer = createGoogleIndoorViewer({
        source,
        lookup: (panoId) => state.coverage.hits.get(panoId) || null,
        lookupTour: (tourId) => state.coverage.tours.get(tourId) || null,
      });

      return {
        async status() {
          const first = state.configured === null;
          state.keyRequired = !source.embedKey();
          try {
            const status = await source.getStatus();
            state.configured = status?.configured === true;
            state.usage = status;
            state.links = status?.links || null;
            state.coverage.error = state.configured
              ? null
              : status?.message || msg('Indoor views are not configured');
            if (!state.configured)
              state.coverage.holdUntil = Date.now() + PROBE_BACKOFF_MS;
          } catch (error) {
            state.configured = false;
            state.coverage.error =
              error?.message || msg('Indoor views status unavailable');
          }
          // Hits already in the database still draw when probing is off.
          if (first) coverage.refresh();
          context.notify();
          return { configured: state.configured && !state.keyRequired };
        },

        init(cesiumViewer) {
          state.viewer = cesiumViewer;
        },

        activate(cesiumViewer) {
          state.viewer = cesiumViewer;
          coverage.attach(cesiumViewer);
        },

        deactivate() {
          coverage.detach();
          state.coverage.selectedTour = null;
          coverage.clear();
          coverage.resetErrors();
        },

        destroy() {
          coverage.detach();
          coverage.clear();
          state.coverage.hits.clear();
        },

        refreshCoverage: () => coverage.refresh(),

        setFilter() {
          coverage.draw();
        },

        coverageStats() {
          const cov = state.coverage;
          return {
            count: coverage.drawnCount(),
            zoom: null,
            kind: 'indoor',
            loading: cov.loading || cov.probing,
            // Pins left unknown say why when the server is not finding links.
            hint: [cov.hint, LINK_STATE_HINTS[state.links?.state] || '']
              .filter(Boolean)
              .join(' · '),
            error: cov.error,
            keyRequired: state.keyRequired,
            // With a server that knows links: walk-throughs counted once,
            // single photos, the rest; and the legend's two marks.
            ...(cov.linkAware
              ? { breakdown: { ...cov.breakdown }, legend: LINK_LEGEND }
              : {}),
          };
        },

        /** A walk-through is this source's sequence: lit whole while one of its panoramas is open. */
        async selectSequence(tourId) {
          coverage.selectTour(tourId);
          context.notify();
        },

        clearSequence() {
          coverage.selectTour(null);
          context.notify();
        },

        sequenceStats() {
          const tour = state.coverage.tours.get(state.coverage.selectedTour);
          return {
            selectedId: tour ? tour.id : null,
            images: tour ? tour.count : 0,
            loading: false,
          };
        },

        handlePick(pickId, click) {
          if (pickId.startsWith(PICK_PREFIX.tour)) {
            // A tour's line: its panorama nearest the click.
            const tourId = pickId.slice(PICK_PREFIX.tour.length).split('#')[0];
            const tour = state.coverage.tours.get(tourId);
            if (!tour) return false;
            const at = click?.groundPoint?.() || null;
            let best = null;
            let bestD = Infinity;
            for (const panoId of tour.panos) {
              const hit = state.coverage.hits.get(panoId);
              if (!hit) continue;
              const d = at ? metresBetween(at, hit) : 0;
              if (d < bestD) {
                best = panoId;
                bestD = d;
              }
            }
            if (!best) return false;
            context.actions.openImage(best);
            return true;
          }
          if (!pickId.startsWith(PICK_PREFIX.pano)) return false;
          const panoId = pickId.slice(PICK_PREFIX.pano.length);
          if (!isPanoId(panoId)) return false;
          context.actions.openImage(panoId);
          return true;
        },

        /** Nearest known indoor view that passes the imagery filter, or null. */
        async nearestImage({ lat, lon }) {
          const filter = context.getFilter();
          let best = null;
          let bestD = Infinity;
          for (const hit of state.coverage.hits.values()) {
            if (
              !passesImageryFilter(
                { isPano: true, capturedAt: panoDateMs(hit.panoDate) || 0 },
                filter,
              )
            )
              continue;
            const d = metresBetween({ lat, lon }, hit);
            if (d < bestD) {
              best = hit;
              bestD = d;
            }
          }
          return best && bestD <= NEAREST_INDOOR_RADIUS_M ? best.panoId : null;
        },

        viewer,
      };
    },
  });
}
