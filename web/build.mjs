/** Builds the web version: the page into web/dist, the data function into web/functions/data.mjs. */
import { copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build as buildPage } from 'vite';
import { build as bundle } from 'esbuild';
import { packOrbits } from './orbits.mjs';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));

copyFileSync(here('site.json'), here('functions/site.json'));
await packOrbits();
await bundle({
  entryPoints: [here('functions/data.src.mjs')],
  outfile: here('functions/data.mjs'),
  bundle: true,
  external: ['firebase-admin'],
  platform: 'node',
  format: 'esm',
  target: 'node22',
  logLevel: 'warning',
});
await buildPage({ configFile: here('vite.config.js') });
