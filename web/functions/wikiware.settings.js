/** Settings of the shared prompt box. What differs per host is in ../site.json, which the build copies here. */
const site = require('./site.json');

module.exports = {
  site: {
    address: site.address,
    label: new URL(site.address).host,
    origins: [site.address],
    back: '/',
  },
  marks: { ip: 'godseye-ip', work: 'godseye', seal: 'godseye-seal' },
  secrets: ['OPENROUTER_SEAL'],
  limits: site.limits,
  ...(site.gateway ? { gateway: site.gateway } : {}),
  copilot: { clientId: '' },
  web: { agent: 'godseye-web/1.0 (https://wecankeepit.org)' },
  box: {
    // The sealing words are in functions/.env, not in Secret Manager.
    secrets: [],
    ...(site.database ? { database: site.database } : {}),
    ...(site.report ? { report: site.report } : {}),
    source: {
      repo: 'wecankeepit/godseye',
      files:
        /^(README\.md|DATA_SOURCES\.md|docs\/[\w-]+\.md|web\/[\w.-]+|src\/layers\/[\w-]+\/(index|source|policy)\.js|src\/ui\/[\w-]+\.js)$/,
    },
    about: `The site is godseye: a globe in the browser that puts public signals in one place. It is a modified copy of God's Eye View, an open-source \
project by Bilawal Sidhu (github.com/bilawalsidhu/gods-eye-view, MIT license), who has no part in this copy. Its code is at github.com/wecankeepit/godseye. \
Contact: ionoff.com@proton.me.

What this web version shows: satellites (CelesTrak), flights within about 460 km of the view and military flights (adsb.lol), simulated road traffic, recent \
satellite imagery (NASA GIBS), license-plate-reader locations and dams and data centers (OpenStreetMap), submarine cables (TeleGeography), rocket launches \
(Launch Library 2), earthquakes (USGS), wildfire perimeters (NIFC), GPS interference, air quality, rain radar, clouds, lightning and cyclones (NOAA), and internet radio. \
Worldwide flights, ships, public cameras, street level, transit, voice control and about 30 more layers need the app run on one's own computer, some with a key.

Parts of the page: DATA LAYERS and SCENES at the left; DISPLAY and CONTEXT at the right; LOCATION (cities and a place search) and VISUAL PRESETS (CRT, night \
vision, FLIR, anime, noir, snow) in the dock at the bottom; round buttons at the top for clearing layers, sharing a link, tilt, north and the whole globe. \
You can't move the globe or switch layers yourself; say where the visitor finds it. \
The readouts among the page's words tell what is in view: LAT and LON of its middle, ALT, the SUMMARY line, and which layers are ON.`,
    look: 'The globe is one canvas, which style rules can only filter as a whole (#cesiumContainer). The panels take style rules like any page. \
Their titles are .panel-title, .pp-header-label and .location-toolbar-label, the headings in the layer list .data-layer-group-heading, its rows .data-toggle-row, and the frames \
#data-panel, #scene-panel, #control-panel, #location-bar and #global-context-panel. All stand on near black, so a color for a panel means its titles, lines and borders, not its ground. \
Everything but the panels lies over the globe with nothing behind it: a ground on body, html or a part that fills the window hides the globe.',
  },
};
