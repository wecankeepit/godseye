/**
 * Fetches the satellite orbits that go along with the web version, so that a new site has some before its function
 * reaches CelesTrak. A file younger than three hours is left as it is: CelesTrak asks to be asked once per update.
 */
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { celestrakTleUrl } from '../src/data/spaceProviderRequests.js';
import { GROUPS } from './functions/orbits.groups.mjs';

const folder = new URL('./functions/orbits/', import.meta.url);

export async function packOrbits() {
  await mkdir(folder, { recursive: true });
  for (const group of GROUPS) {
    const file = new URL(`${group}.json`, folder);
    const last = await stat(file).catch(() => null);
    if (last && Date.now() - last.mtimeMs < 3 * 3_600_000) continue;
    try {
      const found = await fetch(celestrakTleUrl(group), {
        headers: {
          'User-Agent': 'godseye-web/1.0 (+https://wecankeepit.org)',
        },
        signal: AbortSignal.timeout(30_000),
      });
      const body = found.ok ? await found.text() : '';
      if (!/^1 /m.test(body)) throw new Error(`HTTP ${found.status}`);
      await writeFile(file, JSON.stringify({ at: Date.now(), body }));
    } catch (error) {
      // After one error CelesTrak wants no more questions.
      console.warn(
        `No orbits from CelesTrak now (${group}: ${error.message}).`,
      );
      return;
    }
  }
}
