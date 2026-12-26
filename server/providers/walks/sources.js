// Personal fork: where the Walking Tours layer's data lives (docs/WALKING-
// TOURS-PLAN.md): WALKS_DIR, else .gev-cache/walks. raw/ holds what was
// fetched from the local Overpass, build/<id>/ a build, current.json the
// build the server reads. Not part of upstream God's Eye View.
import fs from 'node:fs';
import path from 'node:path';

export const NEEDS_WALKS_BUILD =
  'Run npm run walks:fetch and npm run walks:build to build the walking routes';
export const WALKS_OVERPASS_DEFAULT = 'http://127.0.0.1:12345/api/interpreter';

/** The walks directory (WALKS_DIR, else <root>/.gev-cache/walks). */
export function walksDir(env = process.env, sourceRoot = process.cwd()) {
  const dir = String(env.WALKS_DIR || '').trim();
  return dir
    ? path.resolve(sourceRoot, dir)
    : path.join(sourceRoot, '.gev-cache', 'walks');
}

/** The build current.json names, as {id, dir, manifest}, or null. */
export function currentWalksBuild(dir) {
  try {
    const { build } = JSON.parse(
      fs.readFileSync(path.join(dir, 'current.json'), 'utf8'),
    );
    if (!/^[0-9a-f]{12}$/.test(String(build))) return null;
    const buildDir = path.join(dir, 'build', build);
    return {
      id: build,
      dir: buildDir,
      manifest: JSON.parse(
        fs.readFileSync(path.join(buildDir, 'manifest.json'), 'utf8'),
      ),
    };
  } catch {
    return null;
  }
}
