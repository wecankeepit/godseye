/**
 * The version of the globe that runs from an ordinary web host: the same app, built without any key, with the shared
 * prompt box in it. Its data comes from functions/data.src.mjs, which holds only sources that are free for everyone.
 *
 *   npm run web:build
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { createBrowserViteConfig } from '../build/vite.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const site = JSON.parse(
  readFileSync(new URL('./site.json', import.meta.url), 'utf8'),
);

/** Lines of the app that promise something the web version doesn't have. */
const CHANGED = [
  [
    'src/firstRunExperience.js',
    "['earthquakes', 'local-firms']",
    "['earthquakes', 'fire-perimeters']",
  ],
  [
    'src/firstRunExperience.js',
    'Live earthquakes and active fires, from USGS and NASA',
    'Live earthquakes and wildfires, from USGS and NIFC',
  ],
];

function webPage() {
  return {
    name: 'web-page',
    transform(code, id) {
      const file = id.split('?')[0];
      let changed = false;
      for (const [name, from, to] of CHANGED) {
        if (!file.endsWith(`/${name}`)) continue;
        if (!code.includes(from))
          this.error(`${name} no longer holds: ${from}`);
        code = code.replace(from, to);
        changed = true;
      }
      return changed ? { code, map: null } : null;
    },
    transformIndexHtml: {
      order: 'pre',
      handler: (html) =>
        html
          .replace(/<title>[^<]*<\/title>/, '<title>godseye</title>')
          .replace(
            '<script type="module" src="/src/main.js">',
            '<script type="module" src="/web/here.js"></script>\n  <script type="module" src="/src/main.js">',
          )
          .replace(
            '</head>',
            '  <link rel="stylesheet" href="/web/page.css" />\n</head>',
          )
          .replace(
            '</body>',
            '  <script type="module" src="/web/page.js"></script>\n</body>',
          ),
    },
  };
}

/** The app's own name is another project's. The line below it says where this copy comes from. */
function ownName() {
  return {
    name: 'own-name',
    transformIndexHtml: {
      order: 'post',
      handler: (html) =>
        html
          .replaceAll(
            'GOD\'S EYE <span class="title-accent">VIEW</span>',
            'GODS<span class="title-accent">EYE</span>',
          )
          .replace(
            '<p class="subtitle" data-i18n>NO PLACE LEFT BEHIND</p>',
            '<p class="subtitle web-credit">A copy of God\u2019s Eye View by Bilawal Sidhu</p>',
          ),
    },
  };
}

export default defineConfig(({ command }) => {
  const config = createBrowserViteConfig({
    plugins: [webPage(), ownName()],
    command,
  });
  return {
    ...config,
    root,
    envDir: fileURLToPath(new URL('./functions/no-env', import.meta.url)),
    define: {
      ...config.define,
      __SITE__: JSON.stringify({
        server: site.server,
        bloomwinnow: Boolean(site.bloomwinnow),
      }),
    },
    build: {
      ...config.build,
      outDir: 'web/dist', // the Cesium plugin wants it relative to the root
      emptyOutDir: true,
    },
  };
});
