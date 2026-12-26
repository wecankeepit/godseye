/**
 * Runs before the app. The app asks many addresses of its own server that the web version doesn't have, some every few
 * seconds. They are answered here, in the browser, the way that server answers when a key is missing, so that no
 * visitor's page keeps calling the web host for nothing.
 */
import sources from './sources.json';

const served = Object.keys(sources);
const has = (path) =>
  served.some((source) => path === source || path.startsWith(`${source}/`));

/** What the app's own server says when a service isn't set up. */
const NOT_SET_UP = {
  '/api/openai/hud-summary': {
    configured: false,
    code: 'OPENAI_NOT_CONFIGURED',
    error: null,
    summary: null,
  },
  '/api/overpass/status': { configured: false },
  '/api/military-installations': {
    unavailable: true,
    code: 'OVERPASS_NOT_CONFIGURED',
    retryable: false,
  },
  '/api/tomtom/status': { hasKey: false },
};

const json = (body, status) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const reach = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const { origin, pathname } = new URL(
    input instanceof Request ? input.url : input,
    location.href,
  );
  if (
    origin !== location.origin ||
    !pathname.startsWith('/api/') ||
    has(pathname)
  )
    return reach(input, init);
  init?.signal?.throwIfAborted();
  const known = NOT_SET_UP[pathname];
  return known
    ? json(known, 200)
    : json({ error: 'Not in the web version' }, 404);
};
