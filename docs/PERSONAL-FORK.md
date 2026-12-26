# What this copy adds to God's Eye View

A short guide to the added code. In the code, comments that say "Personal fork" mark it. Each
layer sits in the DATA LAYERS panel under the heading named here. Settings are in
`.env.example`; sources and their terms are in `DATA_SOURCES.md`. Everything the app fetches or
builds is kept in `.gev-cache/`, which git ignores.

Some comments name sections of a longer working document that is not part of this snapshot, or
planning notes such as `docs/BLOCKS-PLAN.md`.

## Terrain, land and water (ANALYSIS)

These layers draw Google Earth Engine images over the globe through the app's own server. They
need a Google Cloud project registered for Earth Engine: `EARTH_ENGINE_KEY_FILE` and
`EARTH_ENGINE_PROJECT`. `EARTH_ENGINE_DAILY_TILES` limits what is fetched in a day.

- **Elevation, slope, aspect, hillshade and contours** use the best free terrain model at each
  place and zoom (`src/data/demStack.js`): 1 m where the U.S. has lidar, 30 m in most of the world.
- **Land cover, forest types, tree canopy, buildings, surface water, flood history, population
  and census tracts**, each with a legend, an opacity and a choice of colors
  (`docs/colour-scales.md`).
- **Rivers** (`src/layers/rivers/`): a click on a river gives its name, length, flow and the land that
  drains into it. For the Americas, `npm run rivers:build` makes a finer network from
  HydroSHEDS v2 on your own computer.

## People and places

- **Localities** (REFERENCE, `src/layers/localities/`): names of places at every height, from
  Natural Earth far out to OpenStreetMap close in.
- **Places and Roads** (ANALYSIS): Overture Maps' points of interest by kind, and roads by class
  or speed limit. Build them once with `npm run overture:build`.
- **Street assets** (ANALYSIS): charging stations, bike lanes, hydrants, street lights and
  signals.
- **Property sales** (ANALYSIS, U.S.): public-record fields only, never owners' names. Build with
  `npm run property:build` from the file you download yourself.
- **Baltimore cameras** (Infrastructure): where the city's enforcement and police cameras are.
  Locations only.

## World history (REFERENCE)

Any year from 2500 BC on, with the shapes of the
[Cliopatria](https://github.com/Seshat-Global-History-Databank/cliopatria) data (CC BY 4.0).
Pick two or more states to lay them over each other, at their largest or in the year shown. Build
the index with `npm run world-history:build`.

## Wikipedia, landmarks and walks

- **Wikipedia** (REFERENCE): every English article that has a place, as dots, or as articles per
  km² or per 100,000 people. Build with `npm run wikipedia:build`.
- **Recorded video**: landmarks with a video about them, found through the YouTube Data API with
  your own key.
- **Walking tours**: hiking and walking routes from OpenStreetMap. `npm run walks:fetch`, then
  `npm run walks:build`. The fetch is a long job: point `OVERPASS_UPSTREAMS` at a server of your
  own (`tools/overpass/README.md`).

## Lego and Blocks

The drop-down beside the ANALYSIS heading chooses how height is shown.

- **Lego** turns the layer switched on last into stacks of bricks, as tall as its value.
- **Blocks** draws the ground around you as cubes on a grid fixed to the world, 1 m where the
  terrain model allows, with buildings, water and land cover as materials.
- **Walk and Fly** move you through either at eye height, with keyboard and mouse or a gamepad.
  Dropped pins keep the places you want to come back to.

## Cameras

- Cameras load around the place you look at, instead of one worldwide list.
- Added sources: featured live streams, USGS volcano observatories, the National Park Service,
  webcams linked from OpenStreetMap and Wikidata, Windy (with your own key) and Maryland's
  traffic cameras. The last is **off** unless you set `CCTV_MDOT_ENABLED=1`: the feed states no
  license, so ask its operator before any use beyond your own.
- A camera listed by several sources gets one pin.
- **HIDE WINDY** hides Windy's pictures before you take a screenshot, because Windy's terms forbid
  publishing them.
- **Your own list.** The `camindex` source reads `.gev-cache/camindex/catalog.json`: an object with
  a `cameras` array. `src/data/cctvCamindex.test.mjs` shows the fields. The crawler that made such
  a list is not part of this snapshot.

## Maps, grids and cutouts

- More base maps, several without a key, and a plain one of countries.
- **Grid** (REFERENCE): latitude and longitude, or military grid squares.
- **Custom cutouts** (REFERENCE): cuts Google's 3D city to a boundary you choose, on a plain
  plate.
- **Hexagons**: counts of cameras, places and sales per H3 cell, finer as you come closer.
- **Google indoor** (Street Level): marks places with indoor pictures. Its searches are billed to
  your Google key; `STREETVIEW_INDOOR_PLACES_DAILY_CAP` limits them.

## Smaller additions

- The readout shows the height above ground, the map's real precision and the spot you aim at,
  and you can type a camera position into it.
- The interface in Spanish and Russian (`docs/I18N.md`).
- `npm test` blocks the network, so that no test calls an outside service.
