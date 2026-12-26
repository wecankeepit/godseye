/**
 * The data behind the web version: the app's own provider code, but only for sources that are free for everyone and
 * need no key. The build bundles this into data.mjs.
 *
 * Two things differ from the app on your own computer. Every answer may be kept by the web host for as long as the
 * source allows, so that a hundred visitors ask it once. And nothing but the hosts in HOSTS can be reached: OpenSky, for
 * one, wants an agreement for a public site, so flights come from adsb.lol here, around the view.
 */
import os from 'node:os';
// Path, and how many seconds the web host may keep an answer.
import sources from '../sources.json';

const KEPT = Object.entries(sources);

const AGENT = 'godseye-web/1.0 (+https://wecankeepit.org)';
const HOSTS = [
  'celestrak.org',
  'api.adsb.lol',
  'adsb.lol',
  'api.adsbdb.com',
  'll.thespacedevs.com',
  'nowcoast.noaa.gov',
  'www.nhc.noaa.gov',
  'mapservices.weather.noaa.gov',
  'services3.arcgis.com',
  'inciweb.wildfire.gov',
  'nominatim.openstreetmap.org',
  'terrain.reearth.land',
];
const RADIO = /^[a-z0-9-]+\.api\.radio-browser\.info$/;

// The providers keep a copy on disk beside the app; here only the temporary folder can be written.
process.chdir(os.tmpdir());

const reach = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : (input.url ?? input));
  if (
    url.protocol !== 'https:' ||
    !(HOSTS.includes(url.hostname) || RADIO.test(url.hostname))
  )
    return Promise.reject(
      new TypeError(`Not a source of the web version: ${url.hostname}`),
    );
  const headers = new Headers(init.headers);
  headers.set('User-Agent', AGENT);
  headers.delete('Referer');
  return reach(input, { ...init, headers });
};

const routes = [];
const middlewares = {
  use: (path, handler) => routes.push({ path, handler }),
};

const [
  { openSkyProxy },
  { adsbLolProxy },
  { adsbdbProxy },
  { celestrakProxy, rocketLaunchesProxy },
  { cycloneProxy },
  { weatherProxy },
  { radioBrowserProxy },
  { firePerimetersProxy },
  { gnssIntegrityProxy },
  { geocodeProxy },
  { terrainHeightsProxy },
] = await Promise.all([
  import('../../server/providers/aircraft/opensky.js'),
  import('../../server/providers/aircraft/adsb-lol.js'),
  import('../../server/providers/aircraft/enrichment.js'),
  import('../../server/providers/space.js'),
  import('../../server/providers/cyclones.js'),
  import('../../server/providers/weather.js'),
  import('../../server/providers/radio.js'),
  import('../../server/providers/firePerimeters.js'),
  import('../../server/providers/gnssIntegrity.js'),
  import('../../server/providers/regional/place.js'),
  import('../../server/providers/terrain.js'),
]);

for (const provider of [
  openSkyProxy(),
  adsbLolProxy(),
  adsbdbProxy(),
  celestrakProxy(),
  rocketLaunchesProxy(),
  cycloneProxy(),
  weatherProxy(),
  radioBrowserProxy(),
  firePerimetersProxy(),
  gnssIntegrityProxy(),
  geocodeProxy(),
  terrainHeightsProxy(),
])
  provider.configureServer({ middlewares });
routes.push({ path: '/api/flights/track', handler: flightTrack });
// The longest path first, as /api/flights/track would else be read as /api/flights.
routes.sort((a, b) => b.path.length - a.path.length);

/**
 * A flight's way so far, which the app asks of OpenSky. Here it comes from adsb.lol, in the shape the app expects. Without
 * one the app draws the way from when it first saw the flight.
 */
async function flightTrack(req, res) {
  const hex = String(
    new URL(req.url, 'http://localhost').searchParams.get('icao24') || '',
  ).toLowerCase();
  if (!/^[0-9a-f]{6}$/.test(hex))
    return refuse(res, 400, 'icao24 must be a 6-char hex string');
  let path = [];
  try {
    const found = await fetch(
      `https://adsb.lol/data/traces/${hex.slice(-2)}/trace_full_${hex}.json`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (found.ok) {
      const { timestamp, trace } = await found.json();
      path = trace.map(([after, lat, lon, feet, , course]) => [
        timestamp + after,
        lat,
        lon,
        typeof feet === 'number' ? feet * 0.3048 : null,
        course ?? null,
        feet === 'ground',
      ]);
    }
  } catch (error) {
    console.warn('[data] no track', error?.message);
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ path }));
}

/** Only a good answer is kept, and only by the web host: the browser asks again as the app decides. */
function keep(res, seconds) {
  const write = res.writeHead;
  res.writeHead = function (status, ...rest) {
    const headers = rest.at(-1);
    const own =
      headers && typeof headers === 'object' && !Array.isArray(headers)
        ? { ...headers }
        : {};
    for (const name of Object.keys(own))
      if (name.toLowerCase() === 'cache-control') delete own[name];
    // Here adsb.lol is the source and not a stand-in for another one, so the app shall not call it a fallback.
    if (own['X-Flight-Source']) {
      own['X-Flight-Source'] = 'ADSBlol';
      own['X-Flight-Coverage'] = 'within 460 km of the view';
    }
    const good =
      status === 200 &&
      seconds > 0 &&
      !/stale/i.test(
        String(own['X-OpenSky-Cache'] ?? own['X-Feed-Cache'] ?? ''),
      );
    own['Cache-Control'] = good
      ? `public, max-age=0, s-maxage=${seconds}`
      : 'no-store';
    return write.call(this, status, own);
  };
}

const matches = (path, prefix) =>
  path === prefix || path.startsWith(`${prefix}/`);

function refuse(res, status, error) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify({ error }));
}

/** One request, as the app's own server would take it. */
export function answer(req, res) {
  const [path] = req.url.split('?');
  const route = routes.find((r) => matches(path, r.path));
  if (!route) {
    // It won't be there in an hour either: the web host may say so without asking again.
    res.writeHead(404, {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=0, s-maxage=3600',
    });
    return res.end(JSON.stringify({ error: 'Not in the web version' }));
  }
  if (req.method !== 'GET') return refuse(res, 405, 'GET only');
  // The providers count requests by address. Behind a web host that is the visitor's, not the host's.
  const visitor = String(
    req.headers['fastly-client-ip'] ||
      req.headers['x-forwarded-for'] ||
      'nobody',
  )
    .split(',')[0]
    .trim();
  const taken = new Proxy(req, {
    get(target, name) {
      if (name === 'url') return target.url.slice(route.path.length) || '/';
      if (name === 'socket') return { remoteAddress: visitor };
      const value = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  keep(res, KEPT.find(([prefix]) => matches(path, prefix))?.[1] ?? 0);
  Promise.resolve(
    route.handler(taken, res, () => refuse(res, 404, 'Not found')),
  ).catch((error) => {
    console.warn('[data]', path, error?.message);
    if (!res.headersSent) refuse(res, 503, 'The source did not answer');
    else res.end();
  });
}
