// Personal fork: indoor-view pins for the view, and probes of unexplored ground.
import { msg } from '../../../../i18n/marker.js';
import * as Cesium from 'cesium';
import { passesImageryFilter } from '../../filter.js';
import {
  cameraHeightAboveGround,
  metresBetween,
  viewCentre,
} from '../../view.js';
import {
  COLORS,
  COVERAGE_DEBOUNCE_MS,
  COVERAGE_MAX_HEIGHT_M,
  FETCH_RADIUS_MAX_M,
  FETCH_RADIUS_MIN_M,
  FETCH_RADIUS_PER_HEIGHT,
  MAX_PINS,
  PICK_PREFIX,
  PIN_SIZE_PX,
  TOUR_ID_PATTERN,
  TOUR_LINE_PX,
  TOUR_LIT_PX,
  PROBE_BACKOFF_MS,
  PROBE_BELOW_HEIGHT_M,
  PROBE_RADIUS_KM,
  LINK_CHECKS_MAX,
  LINK_CHECK_MS,
  LINK_FIRST_CHECK_MS,
  isPanoId,
  linkState,
  panoDateMs,
} from './policy.js';

/** Hits further than this many fetch radii from the view are forgotten. */
/** A tour line behind the building's walls, as a share of its alpha. */
const TOUR_HIDDEN_ALPHA = 0.6;

const PRUNE_FACTOR = 4;

/** Radius (m) of ground worth fetching hits for at a camera height. */
export function fetchRadiusM(heightM) {
  if (!Number.isFinite(heightM)) return FETCH_RADIUS_MIN_M;
  return Math.min(
    FETCH_RADIUS_MAX_M,
    Math.max(FETCH_RADIUS_MIN_M, heightM * FETCH_RADIUS_PER_HEIGHT),
  );
}

/**
 * Whether to probe now: zoomed in, the server reports unprobed cells, no
 * probe in flight or held back, and quota left today.
 */
export function shouldProbe({
  heightM,
  unprobedCells,
  probing,
  holdUntil,
  now,
  remainingToday,
}) {
  if (!Number.isFinite(heightM) || heightM > PROBE_BELOW_HEIGHT_M) return false;
  if (!(unprobedCells > 0) || probing) return false;
  if (now < holdUntil) return false;
  if (Number.isFinite(remainingToday) && remainingToday <= 0) return false;
  return true;
}

/** A hit's `links` and `tour` as drawn: null when unknown or not sent. */
function linkFields(hit) {
  const links =
    Number.isInteger(hit?.links) && hit.links >= 0 ? hit.links : null;
  const tour =
    typeof hit?.tour === 'string' && TOUR_ID_PATTERN.test(hit.tour)
      ? hit.tour
      : null;
  return { links, tour };
}

/** A tour as drawn: its panoramas and its undirected edges between them. */
export function toTour(row) {
  if (typeof row?.id !== 'string' || !TOUR_ID_PATTERN.test(row.id)) return null;
  const panos = (Array.isArray(row.panos) ? row.panos : []).filter(isPanoId);
  const members = new Set(panos);
  const seen = new Set();
  const edges = [];
  for (const edge of Array.isArray(row.edges) ? row.edges : []) {
    const [a, b] = Array.isArray(edge) ? edge : [];
    if (!members.has(a) || !members.has(b) || a === b) continue;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push([a, b]);
  }
  if (panos.length < 2) return null;
  const count =
    Number.isInteger(row.count) && row.count >= panos.length
      ? row.count
      : panos.length;
  return { id: row.id, count, panos, edges };
}

/**
 * What the panel counts in view: a walk-through once, single photos, and
 * panoramas not yet checked.
 */
export function linkBreakdown(shown) {
  const tours = new Set();
  let singles = 0;
  let others = 0;
  for (const hit of shown) {
    const state = linkState(hit);
    if (state === 'tour') tours.add(hit.tour);
    else if (state === 'single') singles++;
    else others++;
  }
  return { walkThroughs: tours.size, singles, others };
}

/**
 * A hit as the imagery filter sees it: always a panorama, dated by month. A
 * panorama the link walk found has no date: it takes its tour's newest, so
 * SINCE keeps or drops a walk-through whole.
 */
function filterRecord(hit, tourDates = null) {
  return {
    isPano: true,
    capturedAt:
      panoDateMs(hit.panoDate) || (hit.tour && tourDates?.get(hit.tour)) || 0,
  };
}

/** Each tour's newest dated panorama among the hits (epoch ms). */
function tourDates(hits) {
  const dates = new Map();
  for (const hit of hits) {
    const ms = hit.tour ? panoDateMs(hit.panoDate) : null;
    if (ms && ms > (dates.get(hit.tour) || 0)) dates.set(hit.tour, ms);
  }
  return dates;
}

/**
 * Coverage over the provider state: fetch the database's hits for the view on
 * camera settle, draw them as pins, and probe unexplored ground when zoomed in.
 */
export function createIndoorCoverage({ state, source, now = Date.now }) {
  const { context } = state;
  const cov = state.coverage;

  function requestRender() {
    context.services?.render?.governorRequestRender?.('gsv-indoor-coverage');
  }

  function hits() {
    return [...cov.hits.values()];
  }

  function visibleHits() {
    const filter = context.getFilter();
    const all = hits();
    const dates = tourDates(all);
    return all.filter((hit) =>
      passesImageryFilter(filterRecord(hit, dates), filter),
    );
  }

  /**
   * The server finds links after a probe, in the background: ask for the
   * view again after a few seconds, then while its status says the walk is
   * running (at most LINK_CHECKS_MAX times), so pins turn from unknown to
   * walk-through or single photo by themselves.
   */
  function checkLinksLater(attempt = 0) {
    clearTimeout(cov.linkTimer);
    cov.linkTimer = null;
    if (attempt >= LINK_CHECKS_MAX) return;
    cov.linkTimer = setTimeout(
      async () => {
        cov.linkTimer = null;
        if (!context.isActive()) return;
        // A probe this refresh starts does not restart the count.
        cov.linkChecking = true;
        try {
          try {
            const status = await source.getStatus();
            state.links = status?.links || null;
          } catch {
            /* the view is asked anyway */
          }
          if (!context.isActive()) return;
          await refresh();
        } finally {
          cov.linkChecking = false;
        }
        if (state.links?.state === 'walking') checkLinksLater(attempt + 1);
        context.notify();
      },
      attempt === 0 ? LINK_FIRST_CHECK_MS : LINK_CHECK_MS,
    );
    // Never what keeps a test process (or Node) alive.
    cov.linkTimer?.unref?.();
  }

  function removePrimitive(primitive) {
    if (!primitive) return;
    const scene = state.viewer?.scene;
    try {
      scene?.primitives?.remove(primitive);
    } catch {
      /* already gone */
    }
    if (!primitive.isDestroyed?.()) primitive.destroy?.();
  }

  function removeCollection() {
    removePrimitive(cov.collection);
    cov.collection = null;
    removePrimitive(cov.tourLines);
    cov.tourLines = null;
  }

  /** A pin's look by what is known of its links; the lit tour in the selected colour. */
  function pinStyle(hit, colors) {
    const state = linkState(hit);
    if (state === 'tour')
      return {
        // A walk-through: filled, with a dark rim, joined by its lines.
        color:
          hit.tour === cov.selectedTour ? colors.selected : colors.coverage,
        pixelSize: PIN_SIZE_PX,
        outlineColor: colors.rim,
        outlineWidth: 2,
      };
    if (state === 'single')
      return {
        // One 360° photo: a ring.
        color: Cesium.Color.TRANSPARENT,
        pixelSize: PIN_SIZE_PX,
        outlineColor: colors.coverage,
        outlineWidth: 3,
      };
    return {
      color: colors.coverage,
      pixelSize: PIN_SIZE_PX,
      outlineColor: Cesium.Color.WHITE,
      outlineWidth: 2,
    };
  }

  /**
   * Thin lines along each tour's edges between its panoramas' positions (both
   * ends known and shown); the selected tour lit, wider, in the selected
   * colour. Drawn through the building (a depth-fail look), as the pins are.
   */
  function drawTourLines(shown, colors) {
    const at = new Map(shown.map((hit) => [hit.panoId, hit]));
    const instances = [];
    for (const tour of cov.tours.values()) {
      const lit = tour.id === cov.selectedTour;
      const color = lit ? colors.selected : colors.coverage.withAlpha(0.85);
      tour.edges.forEach(([a, b], i) => {
        const from = at.get(a);
        const to = at.get(b);
        if (!from || !to) return;
        instances.push(
          new Cesium.GeometryInstance({
            id: `${PICK_PREFIX.tour}${tour.id}#${i}`,
            geometry: new Cesium.PolylineGeometry({
              positions: Cesium.Cartesian3.fromDegreesArray([
                from.lon,
                from.lat,
                to.lon,
                to.lat,
              ]),
              width: lit ? TOUR_LIT_PX : TOUR_LINE_PX,
              arcType: Cesium.ArcType.GEODESIC,
            }),
            // The depth-fail appearance reads its own per-instance colour:
            // without `depthFailColor` Cesium stops rendering ("A
            // depthFailColor per-instance attribute is required…").
            attributes: {
              color: Cesium.ColorGeometryInstanceAttribute.fromColor(color),
              depthFailColor: Cesium.ColorGeometryInstanceAttribute.fromColor(
                color.withAlpha(color.alpha * TOUR_HIDDEN_ALPHA),
              ),
            },
          }),
        );
      });
    }
    if (!instances.length) return null;
    return new Cesium.Primitive({
      geometryInstances: instances,
      appearance: new Cesium.PolylineColorAppearance({ translucent: true }),
      depthFailAppearance: new Cesium.PolylineColorAppearance({
        translucent: true,
      }),
      asynchronous: false,
    });
  }

  function draw() {
    removeCollection();
    const scene = state.viewer?.scene;
    cov.drawn = 0;
    if (!scene?.primitives || !context.isActive()) return;
    const shown = visibleHits().slice(0, MAX_PINS);
    cov.breakdown = linkBreakdown(shown);
    if (!shown.length) {
      requestRender();
      return;
    }
    const colors = {
      coverage: Cesium.Color.fromCssColorString(COLORS.coverage),
      selected: Cesium.Color.fromCssColorString(COLORS.selected),
      rim: Cesium.Color.fromCssColorString('#0b0f14'),
    };
    // The lines first, so the pins sit on top of them.
    const lines = drawTourLines(shown, colors);
    if (lines) {
      scene.primitives.add(lines);
      cov.tourLines = lines;
    }
    const collection = new Cesium.PointPrimitiveCollection();
    for (const hit of shown)
      collection.add({
        id: `${PICK_PREFIX.pano}${hit.panoId}`,
        position: Cesium.Cartesian3.fromDegrees(hit.lon, hit.lat),
        ...pinStyle(hit, colors),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      });
    scene.primitives.add(collection);
    cov.collection = collection;
    // A walk-through counts once in view; without the server's link fields
    // every panorama counts, as before.
    cov.drawn = cov.linkAware
      ? cov.breakdown.walkThroughs +
        cov.breakdown.singles +
        cov.breakdown.others
      : shown.length;
    requestRender();
  }

  function merge(list) {
    let changed = false;
    for (const hit of Array.isArray(list) ? list : []) {
      if (!isPanoId(hit?.panoId)) continue;
      if (!Number.isFinite(hit.lat) || !Number.isFinite(hit.lon)) continue;
      const previous = cov.hits.get(hit.panoId);
      const fields = linkFields(hit);
      if (
        !previous ||
        previous.checkedAt !== hit.checkedAt ||
        previous.name !== hit.name ||
        previous.links !== fields.links ||
        previous.tour !== fields.tour
      ) {
        cov.hits.set(hit.panoId, { ...hit, ...fields });
        changed = true;
      }
    }
    return changed;
  }

  /** An answer's tours; an answer that carries `tours` knows links. */
  function mergeTours(list) {
    if (!Array.isArray(list)) return false;
    cov.linkAware = true;
    let changed = false;
    for (const row of list) {
      const tour = toTour(row);
      if (!tour) continue;
      const previous = cov.tours.get(tour.id);
      if (
        !previous ||
        previous.count !== tour.count ||
        previous.edges.length !== tour.edges.length
      ) {
        cov.tours.set(tour.id, tour);
        changed = true;
      }
    }
    return changed;
  }

  /** Forget hits far from the view, so a long session stays small. */
  function prune(centre) {
    const keep = FETCH_RADIUS_MAX_M * PRUNE_FACTOR;
    for (const [id, hit] of cov.hits)
      if (metresBetween(centre, hit) > keep) cov.hits.delete(id);
    // A tour with none of its panoramas kept goes too (not the lit one).
    for (const [id, tour] of cov.tours)
      if (id !== cov.selectedTour && !tour.panos.some((p) => cov.hits.has(p)))
        cov.tours.delete(id);
  }

  function view() {
    const viewer = state.viewer;
    if (!viewer) return null;
    const centre = viewCentre(viewer);
    if (!Number.isFinite(centre?.lat) || !Number.isFinite(centre?.lon))
      return null;
    const heightM = cameraHeightAboveGround(viewer, {
      groundAt: context.groundCaster?.groundAt,
    });
    return { centre, heightM };
  }

  /** Server answers that say the API is not usable: show why and hold off. */
  function applyRefusal(result) {
    if (result?.configured === false) {
      state.configured = false;
      cov.error = result.error || msg('Indoor views are not configured');
      cov.holdUntil = now() + PROBE_BACKOFF_MS;
      return true;
    }
    return false;
  }

  async function probe(centre) {
    cov.probing = true;
    cov.hint = msg('Looking for indoor views here…');
    context.notify();
    const controller = new AbortController();
    cov.probeAbort = controller;
    try {
      const result = await source.probe(
        { lat: centre.lat, lon: centre.lon, radiusKm: PROBE_RADIUS_KM },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (result?.usage) state.usage = result.usage;
      if (result?.busy) cov.holdUntil = now() + 5000;
      else if (!applyRefusal(result)) {
        state.configured = true;
        cov.error = null;
        if (result?.capReached) {
          cov.holdUntil = Infinity;
          cov.hint = msg('Daily Street View lookup cap reached');
        } else if (result?.stopped && result.stopped !== 'aborted') {
          cov.holdUntil = now() + PROBE_BACKOFF_MS;
          cov.error = result.error || null;
        } else if (result?.incomplete) {
          // The area stays unprobed (Places failed): try again later, not on every settle.
          cov.holdUntil = now() + PROBE_BACKOFF_MS;
        }
        cov.lastProbe = {
          at: now(),
          newHits: result?.newHits?.length || 0,
          requests: result?.requests || null,
        };
      }
      const tours = mergeTours(result?.tours);
      if (merge(result?.hits) || tours) draw();
      // Its links come later: ask again (not after a refused or busy probe).
      if (
        !result?.busy &&
        state.configured !== false &&
        !cov.linkChecking &&
        !cov.linkTimer
      )
        checkLinksLater();
    } catch (error) {
      if (controller.signal.aborted) return;
      cov.holdUntil = now() + PROBE_BACKOFF_MS;
      cov.error = error?.message || msg('Indoor probe failed');
    } finally {
      if (cov.probeAbort === controller) cov.probeAbort = null;
      cov.probing = false;
      if (cov.hint !== msg('Daily Street View lookup cap reached'))
        cov.hint = '';
      context.notify();
    }
  }

  async function refresh() {
    if (!context.isActive() || !state.viewer) return;
    if (state.configured === null) return; // status first
    const current = view();
    if (!current) return;
    const { centre, heightM } = current;
    if (Number.isFinite(heightM) && heightM > COVERAGE_MAX_HEIGHT_M) {
      cov.hint = msg('Zoom in to see indoor views');
      removeCollection();
      cov.drawn = 0;
      requestRender();
      context.notify();
      return;
    }
    cov.fetchAbort?.abort();
    const controller = new AbortController();
    cov.fetchAbort = controller;
    cov.loading = true;
    context.notify();
    let answer;
    try {
      answer = await source.hitsNear(
        {
          lat: centre.lat,
          lon: centre.lon,
          radiusKm: fetchRadiusM(heightM) / 1000,
        },
        { signal: controller.signal },
      );
    } catch (error) {
      if (controller.signal.aborted) return;
      cov.error = error?.message || msg('Indoor views could not be loaded');
      answer = null;
    } finally {
      if (cov.fetchAbort === controller) {
        cov.fetchAbort = null;
        cov.loading = false;
      }
    }
    if (controller.signal.aborted || !context.isActive()) return;
    if (answer) {
      if (cov.hint === msg('Zoom in to see indoor views')) cov.hint = '';
      mergeTours(answer.tours);
      merge(answer.hits);
      prune(centre);
      draw();
      if (
        // Refused before (API not enabled yet): ask again after the backoff.
        (state.configured !== false || now() >= cov.holdUntil) &&
        shouldProbe({
          heightM,
          unprobedCells: answer.unprobedCells,
          probing: cov.probing,
          holdUntil: cov.holdUntil,
          now: now(),
          remainingToday: state.usage?.remainingToday,
        })
      )
        probe(centre);
    }
    context.notify();
  }

  function scheduleRefresh() {
    clearTimeout(cov.debounceTimer);
    cov.debounceTimer = setTimeout(() => {
      cov.debounceTimer = null;
      refresh();
    }, COVERAGE_DEBOUNCE_MS);
  }

  return {
    refresh,
    draw,
    merge,
    mergeTours,
    hits,
    drawnCount: () => cov.drawn || 0,

    /** Light a whole tour (its lines and pins); null lights none. */
    selectTour(tourId) {
      const id = tourId && cov.tours.has(tourId) ? tourId : null;
      if (id === cov.selectedTour) return;
      cov.selectedTour = id;
      draw();
    },

    attach(viewer) {
      state.viewer = viewer;
      cov.removeCameraListener?.();
      const camera = viewer?.camera;
      if (camera?.moveEnd?.addEventListener) {
        const removeEnd = camera.moveEnd.addEventListener(scheduleRefresh);
        cov.removeCameraListener = () => removeEnd();
      }
      refresh();
    },

    detach() {
      cov.removeCameraListener?.();
      cov.removeCameraListener = null;
      clearTimeout(cov.debounceTimer);
      cov.debounceTimer = null;
      clearTimeout(cov.linkTimer);
      cov.linkTimer = null;
      cov.fetchAbort?.abort();
      cov.fetchAbort = null;
      cov.probeAbort?.abort();
      cov.probeAbort = null;
      cov.loading = false;
      cov.probing = false;
    },

    clear() {
      removeCollection();
      cov.drawn = 0;
      cov.hint = '';
      requestRender();
    },

    resetErrors() {
      cov.error = null;
      if (cov.holdUntil !== Infinity) cov.holdUntil = 0;
    },
  };
}
