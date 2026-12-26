import {
  WALKING_TOURS_LAYER_ID,
  createWalkingToursLayer,
} from '../../layers/walkingTours/index.js';
import { createWalksSource } from '../../layers/walkingTours/source.js';
import {
  FIXTURE_STORAGE_KEY,
  createFixtureSource,
} from '../../layers/walkingTours/fixture.js';
import { walksStore } from '../../layers/walkingTours/store.js';
import { governorRequestRender } from '../../renderGovernor.js';
import { registerDynamicCredit } from '../../data/dataCredits.js';
import * as picking from '../../data/pickRegistry.js';
import { isPointerFree } from '../../data/inputOwnership.js';
import { overlayHost } from './overlayHost.js';

/** Whether this browser asked to see the fixture (gev.walks.fixture = 1). */
function fixtureWanted() {
  try {
    return globalThis.localStorage?.getItem(FIXTURE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Personal-fork Walking Tours layer (ANALYSIS in the DATA LAYERS panel,
 * beside Rivers): OpenStreetMap's walking routes from /api/walks, or the
 * fixture where this browser asked for it (its row then says FIXTURE DATA).
 */
export function createApplicationWalkingTours() {
  const fixture = fixtureWanted();
  return createWalkingToursLayer({
    overlayHost,
    requestRender: governorRequestRender,
    credits: { register: registerDynamicCredit },
    picking,
    isPointerFree,
    store: walksStore(),
    source: fixture ? createFixtureSource() : createWalksSource(),
    fixture,
  });
}

/** The layer id, for the panel and the catalog's local-only list. */
export const WALKING_TOURS_ID = WALKING_TOURS_LAYER_ID;
