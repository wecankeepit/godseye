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

function webPage() {
  return {
    name: 'web-page',
    transformIndexHtml: {
      order: 'pre',
      handler: (html) =>
        html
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

export default defineConfig(({ command }) => {
  const config = createBrowserViteConfig({ plugins: [webPage()], command });
  return {
    ...config,
    root,
    envDir: fileURLToPath(new URL('./functions/no-env', import.meta.url)),
    define: {
      ...config.define,
      __SITE__: JSON.stringify({ server: site.server }),
    },
    build: {
      ...config.build,
      outDir: 'web/dist', // the Cesium plugin wants it relative to the root
      emptyOutDir: true,
    },
  };
});
