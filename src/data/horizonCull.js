/**
 * Hide billboards and points that skip the depth test once they are behind
 * the Earth's horizon. With the photoreal map the Cesium globe is hidden, so
 * nothing writes the far side's depth: a pin with disableDepthTestDistance
 * Infinity (kept so pins do not sink into buildings) is otherwise drawn
 * through the planet. Shared by Street Level, Recorded Video and Walking
 * Tours. A hidden item is neither drawn nor picked.
 */
import * as Cesium from 'cesium';

/**
 * Horizon occluder depth below WGS84 (m): ground can lie below the ellipsoid
 * (NYC −22 m), and an occluder at 0 m would hide the cones around it.
 */
export const HORIZON_CULL_DEPTH_M = 1000;
const HORIZON_CULL_ELLIPSOID = new Cesium.Ellipsoid(
  Cesium.Ellipsoid.WGS84.radii.x - HORIZON_CULL_DEPTH_M,
  Cesium.Ellipsoid.WGS84.radii.y - HORIZON_CULL_DEPTH_M,
  Cesium.Ellipsoid.WGS84.radii.z - HORIZON_CULL_DEPTH_M,
);

/**
 * Hide billboards and points behind the horizon: they skip the depth test, so
 * nothing else stops the far side drawing through the globe. Re-culls on
 * pre-render after the camera moves; stops when nothing is left to cull.
 * @param {{getViewer: () => object|null, items: () => Iterable<{position: object, show: boolean}>, onChange?: () => void}} options
 */
export function createHorizonCull({ getViewer, items, onChange }) {
  const occluder = new Cesium.EllipsoidalOccluder(HORIZON_CULL_ELLIPSOID);
  let from = null;
  let stopListening = null;

  /** Show what is in front of the horizon, hide the rest; the count seen. */
  function cull(list, position) {
    occluder.cameraPosition = position;
    let seen = 0;
    let changed = false;
    for (const item of list) {
      seen++;
      const show = occluder.isPointVisible(item.position);
      if (item.show !== show) {
        item.show = show;
        changed = true;
      }
    }
    if (changed) onChange?.();
    return seen;
  }

  /** Cull everything from the camera at `position`; the count seen. */
  function cullAll(position) {
    from = Cesium.Cartesian3.clone(position, from);
    return cull(items(), position);
  }

  function onPreRender() {
    const position = getViewer()?.camera?.positionWC;
    if (!position || (from && Cesium.Cartesian3.equals(from, position))) return;
    if (!cullAll(position)) stop();
  }

  /** Cull `added` items (or all) now, then all again whenever the camera moves. */
  function update(added) {
    const viewer = getViewer();
    const position = viewer?.camera?.positionWC;
    if (position && !(added ? cull(added, position) : cullAll(position)))
      return;
    stopListening ||=
      viewer?.scene?.preRender?.addEventListener(onPreRender) || null;
  }

  function stop() {
    stopListening?.();
    stopListening = null;
    from = null;
  }

  return { update, stop };
}

/**
 * A test of [lon, lat] ground points against the horizon seen from
 * `cameraPosition` (world Cartesian3), on the same lowered ellipsoid as the
 * cull; null without a camera position (everything then counts as in front).
 * @param {object|null|undefined} cameraPosition
 * @returns {((lon: number, lat: number) => boolean)|null}
 */
export function horizonTest(cameraPosition) {
  if (!cameraPosition) return null;
  const occluder = new Cesium.EllipsoidalOccluder(
    HORIZON_CULL_ELLIPSOID,
    cameraPosition,
  );
  const scratch = new Cesium.Cartesian3();
  return (lon, lat) =>
    occluder.isPointVisible(
      Cesium.Cartesian3.fromDegrees(lon, lat, 0, undefined, scratch),
    );
}
