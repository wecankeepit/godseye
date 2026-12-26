/**
 * Personal fork: the Walking Tours layer's route classes and evidence
 * (docs/WALKING-TOURS-PLAN.md, "Classes" and "Evidence"). The class is the
 * build's; it drives the colour, the width and the zoom a route first shows
 * at (the server's bands say which classes each band holds). Evidence says
 * how a route is known: its published line (solid), its published stops with
 * our line (dashed, with the stops), or only its meeting point (a pin).
 * Nothing here imports Cesium.
 */
import { msg } from '../../i18n/marker.js';

/** In the order the legend lists them: the routes closest to a tour first. */
export const WALK_CLASSES = Object.freeze([
  'heritage',
  'long',
  'regional',
  'local',
]);

export const WALK_EVIDENCE = Object.freeze(['line', 'stops', 'start']);

/** Each class's look and words; `code` is its letter in the share link. */
export const WALK_CLASS_STYLE = Object.freeze({
  heritage: Object.freeze({
    code: 'h',
    color: '#ffb347',
    width: 4,
    label: msg('Heritage and city walks'),
    chip: msg('HERITAGE'),
  }),
  long: Object.freeze({
    code: 'n',
    color: '#ff6f91',
    width: 3.5,
    label: msg('Long-distance trails'),
    chip: msg('LONG'),
  }),
  regional: Object.freeze({
    code: 'r',
    color: '#4fc3f7',
    width: 3,
    label: msg('Regional routes'),
    chip: msg('REGIONAL'),
  }),
  local: Object.freeze({
    code: 'l',
    color: '#a5d66f',
    width: 2.5,
    label: msg('Local walks'),
    chip: msg('LOCAL'),
  }),
});

/** A class from the data, unknown ones as `local` (the plan's "everything else"). */
export const walkClassOf = (value) =>
  WALK_CLASSES.includes(value) ? value : 'local';

/** Evidence from the data, unknown as `line`. */
export const walkEvidenceOf = (value) =>
  WALK_EVIDENCE.includes(value) ? value : 'line';
