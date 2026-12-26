# godseye

**Source snapshot**: a point-in-time copy of a working codebase with secrets and
private details removed.

This is a modified copy of
**[God's Eye View](https://github.com/bilawalsidhu/gods-eye-view)** by Bilawal Sidhu
(MIT license, see [LICENSE](LICENSE)), taken from the original of October 2026. The globe,
the cockpit, the voice agent, the live traffic and most of what you see are the original's.
If you want the maintained project, its videos and its community, go there. The original's
author has no part in this copy and does not endorse it.

The app is a 3D globe in the browser that puts public data in one place: aircraft, ships,
satellites, earthquakes, traffic and public cameras. What this copy adds is mostly about the
ground: what the land is like, who has lived there, and what is worth a walk.

This is not a maintained open-source project. There is no issue tracker, no PR workflow, and
no guarantee of updates.

## What this copy adds

- **Land and water.** Elevation from a stack of terrain models down to 1 m, contours, land
  cover, tree canopy, buildings, surface water, flood history, and rivers you can click for
  their name, length and catchment.
- **People and places.** Population, U.S. census tracts, property sales, roads, street
  furniture, places by kind, and the names of localities at every scale.
- **History.** World borders for any year from 2500 BC to today, from the open Cliopatria
  data, and any two or more states laid over each other to compare.
- **Knowledge.** Where Wikipedia has been written about the world, per area and per person,
  and landmarks with recorded video.
- **Walks.** Hiking and walking routes worldwide, from OpenStreetMap.
- **Blocks and Lego.** The same terrain as cubes anchored to the real world, which you can walk
  and fly through, with a gamepad if you like.
- **More cameras.** Featured live streams, volcano observatories, national parks and webcams
  linked from OpenStreetMap, loaded near where you look, each camera shown once.
- **Indoor Street View,** more base maps (several need no key), coordinate grids, your own cutouts,
  color scales, and a Spanish and Russian interface.

[docs/PERSONAL-FORK.md](docs/PERSONAL-FORK.md) says how each one works and what it needs.
Comments that say "Personal fork" mark the added code.

## Run it

You need Node.js 24 (24.14 or later) or 26.

    npm ci
    npm run doctor
    npm run dev

Open http://localhost:4173. No key is needed to start. The app has a panel, **POWER UP**, that
lists every key it can use, what each one switches on and where to get it. The full list of
settings is in [.env.example](.env.example). With Docker, `docker compose up` does the same.

It is made to run on your own computer. Whoever can reach the server can use the keys you gave
it, so read [SECURITY.md](SECURITY.md) before you let anyone else in.

Several layers draw from an index that you build once on your computer: `npm run rivers:build`,
`walks:build`, `overture:build`, `census:build`, `wikipedia:build`, `property:build` and
`world-history:build`. Some of these download many gigabytes. The land layers need your own
Google Earth Engine project.

There is also a web version, made for an ordinary web host. It shows only the sources that are free for everyone, and
visitors can ask about it or change how it looks: [web/README.md](web/README.md).

## What is left out

- The original's README pictures and videos, its changelog and its contributor guides.
- A crawler for public camera directories, because one directory's terms forbid it. The app
  still reads a camera list that you make yourself.
- A bridge to a flight simulator on a rented computer.
- Tests and notes that contain private details. The other tests are here: `npm test`.

Some comments point to planning notes that are not in this snapshot.

## Data and its terms

The license covers the code only. Every data source keeps its own terms, and some allow no
commercial use: [DATA_SOURCES.md](DATA_SOURCES.md) lists them all, and
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and
[public/models/README.md](public/models/README.md) credit the software and the 3D models.
Camera images belong to whoever runs the camera.
