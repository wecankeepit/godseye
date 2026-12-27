# The web version

The same globe, built to run from an ordinary web host instead of your own computer. It shows only sources that are free
for everyone and need no key, and it has a prompt box at the bottom: a visitor can ask about the site or change how it
looks, in their own browser.

| File                                 | What it is                                                                                   |
| ------------------------------------ | -------------------------------------------------------------------------------------------- |
| `site.json`                          | the address of your site and of its prompt-box function; empty here                          |
| `page.js`, `page.css`, `layers.json` | what is added to the app's page, and which layers it lists                                   |
| `here.js`, `sources.json`            | which addresses of the app's server exist here; the others are answered in the browser       |
| `vite.config.js`, `build.mjs`        | the build. It reads no `.env`, so no key can end up in the page                              |
| `functions/data.src.mjs`             | the app's own provider code for the free sources, with a list of the only hosts it may reach |
| `orbits.mjs`, `functions/orbits.*`   | satellite orbits: a copy goes along with each build, and the newest is kept in the database  |
| `functions/wikiware/`, `wikiware/`   | the prompt box                                                                               |
| `functions/wikiware.settings.js`     | what the prompt box knows about the site                                                     |

## Try it

    npm ci
    npm run web:build
    npm --prefix web/functions install
    cd web && npx firebase-tools emulators:start --only hosting,functions --project demo-godseye

## Put it online

It is made for Firebase (a project on the Blaze plan, as it has functions). Put your addresses in `site.json`. Put 64
random hexadecimal characters in `web/functions/.env` as `OPENROUTER_SEAL=`, and keep that file out of git. Then build and
run `npx firebase-tools deploy`. A new function gets its address at the first deploy; put it in `site.json` as `server`,
build again, and deploy again.

Without a `gateway` in `site.json` the prompt box has no free AI. Visitors can still use their own OpenRouter account.
With `"bloomwinnow": true` the box also offers onebrowser: it asks subscriptions a visitor already has, through Bloomwinnow, which answers only sites on its list.

The sources are run by volunteers and public agencies for everybody. `functions/data.src.mjs` lets the web host keep
their answers, so that many visitors ask them once. Please leave that on.
