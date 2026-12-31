/** Builds the web version: the page into web/dist, the data function into web/functions/data.mjs. */
import { execFileSync } from 'node:child_process';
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
// How the site came to be, for the question marks beside its parts.
execFileSync(
  process.execPath,
  [
    here('functions/wikiware/story.js'),
    here('../annotations.json'),
    here('story.parts.json'),
    here('dist/story.json'),
  ],
  { stdio: 'inherit' },
);
