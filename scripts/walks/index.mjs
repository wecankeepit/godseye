#!/usr/bin/env node
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_BATCH,
  DEFAULT_PAUSE_MS,
  fetchWalks,
  parseBox,
} from './fetch.mjs';
import { buildWalks } from './build.mjs';
import {
  WALKS_OVERPASS_DEFAULT,
  currentWalksBuild,
  walksDir,
} from '../../server/providers/walks/sources.js';

/**
 * The Walking Tours layer's data (docs/WALKING-TOURS-PLAN.md):
 *
 *   node scripts/walks/index.mjs fetch [--box s,w,n,e] [--batch N]
 *        [--pause MS] [--max-batches N] [--check] [--drop-vm-cache]
 *        [--url URL] [--dir DIR]
 *   node scripts/walks/index.mjs build [--force] [--dir DIR] [--out DIR]
 *   node scripts/walks/index.mjs status [--json] [--dir DIR]
 *
 * `fetch` lists the walking route relations of the local Overpass
 * (WALKS_OVERPASS_URL, else 127.0.0.1:12345; worldwide, or in --box) and
 * asks for every one not kept yet with its members' geometry, --batch
 * relations a request (50), one request at a time with --pause ms between
 * (300). Under 2 GB of free memory it asks nothing and waits, measuring
 * every 30 s, until 2.6 GB are free; after 30 minutes under 2 GB without
 * a break it stops, and a later fetch resumes where it stopped.
 * Any reading under 1.5 GB free ends it at once (exit code 3, as for any
 * stop). --drop-vm-cache drops the Overpass VM's file cache every 10
 * batches whatever the reading, and when free memory runs under 2.6 GB (at
 * most every minute; falling under 2 GB, at once if the last was 30 s ago;
 * measured again 30 s after). Every 20 batches a line gives the time, free
 * memory and the VM's working set (vmmem).
 * --check also fetches again the kept relations whose tags or members
 * changed. `build` writes build/<id>.partial/, renames it build/<id>/
 * when whole and then points current.json at it; it does not start under
 * 2 GB free, reads memory at each of its 6 stages and every 25 batch
 * files, and under 1.5 GB stops (exit code 3), its partial directory
 * removed and the live build unchanged. Everything lives in WALKS_DIR (default .gev-cache/walks, the
 * directory the server reads); --dir, or `--root` (a checkout whose
 * .gev-cache to use), changes that. A test build writes to --out DIR (or
 * WALKS_BUILD_DIR) instead, reading the fetched data where it is.
 *
 * Personal fork tooling; not part of upstream God's Eye View.
 */

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const MIN_FREE_BYTES = 2 * 1024 ** 3;

/**
 * Drop the file cache of the Docker VM the local Overpass runs in (WSL's
 * docker-desktop distribution): the planet's way geometry read for the
 * fetch fills it, and WSL hands that memory back to Windows only slowly.
 * Transient: no setting changes, the container keeps running.
 */
export function dropVmCache() {
  return new Promise((resolve, reject) =>
    execFile(
      'wsl',
      [
        '-d',
        'docker-desktop',
        '-e',
        'sh',
        '-c',
        'sync; echo 3 > /proc/sys/vm/drop_caches',
      ],
      { timeout: 60_000, windowsHide: true },
      (error) => (error ? reject(error) : resolve()),
    ),
  );
}

/** The working set of the WSL VM (vmmem), in bytes, or null. */
export function vmWorkingSet() {
  return new Promise((resolve) =>
    execFile(
      'tasklist',
      ['/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq vmmem*'],
      { timeout: 15_000, windowsHide: true },
      (error, stdout) => {
        if (error) return resolve(null);
        resolve(parseTasklistMemory(stdout));
      },
    ),
  );
}

/** The summed "Mem Usage" (KB) of tasklist's CSV lines, in bytes, or null. */
export function parseTasklistMemory(text) {
  let total = 0;
  let found = false;
  for (const line of String(text).split(/\r?\n/)) {
    const cells = line.match(/"([^"]*)"/g);
    if (!cells || cells.length < 5) continue;
    const kb = Number(cells[4].replace(/[^\d]/g, ''));
    if (!Number.isFinite(kb)) continue;
    total += kb * 1024;
    found = true;
  }
  return found ? total : null;
}

export function parseArgs(argv) {
  const [command = 'status', ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--'))
      throw new Error(`unexpected argument ${token}`);
    const name = token.slice(2);
    if (['check', 'force', 'json', 'drop-vm-cache'].includes(name))
      flags[name] = true;
    else if (
      [
        'box',
        'batch',
        'pause',
        'max-batches',
        'url',
        'dir',
        'root',
        'out',
      ].includes(name)
    ) {
      if (rest[i + 1] === undefined) throw new Error(`--${name} needs a value`);
      flags[name] = rest[++i];
    } else throw new Error(`unknown option --${name}`);
  }
  if (!['fetch', 'build', 'status'].includes(command))
    throw new Error(`unknown command ${command} (fetch, build or status)`);
  const positive = (name, fallback) => {
    if (flags[name] === undefined) return fallback;
    const n = Number(flags[name]);
    if (!Number.isInteger(n) || n < (name === 'pause' ? 0 : 1))
      throw new Error(`--${name} is a whole number`);
    return n;
  };
  return {
    command,
    box: parseBox(flags.box),
    batch: positive('batch', DEFAULT_BATCH),
    pauseMs: positive('pause', DEFAULT_PAUSE_MS),
    maxBatches: positive('max-batches', Infinity),
    check: Boolean(flags.check),
    force: Boolean(flags.force),
    json: Boolean(flags.json),
    dropVmCache: Boolean(flags['drop-vm-cache']),
    url: flags.url,
    dir: flags.dir,
    out: flags.out,
    root: flags.root,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const root = options.root ? path.resolve(options.root) : ROOT;
  const dir = options.dir
    ? path.resolve(options.dir)
    : walksDir(process.env, root);
  const log = (line) => console.log(line);
  const freeMemory = () => os.freemem();
  if (options.command === 'fetch') {
    // Under 2 GB free it waits before asking anything (fetchWalks).
    const result = await fetchWalks({
      rawDir: path.join(dir, 'raw'),
      url:
        options.url || process.env.WALKS_OVERPASS_URL || WALKS_OVERPASS_DEFAULT,
      box: options.box,
      batch: options.batch,
      pauseMs: options.pauseMs,
      maxBatches: options.maxBatches,
      check: options.check,
      freeMemory,
      minFreeBytes: MIN_FREE_BYTES,
      relieveMemory: options.dropVmCache ? dropVmCache : null,
      vmMemory: process.platform === 'win32' ? vmWorkingSet : null,
      log,
    });
    log(`walks: fetch ${JSON.stringify(result)}`);
    if (result.stopped) process.exitCode = 3;
    return;
  }
  if (options.command === 'build') {
    // A test build reads the fetched data and writes elsewhere (--out or
    // WALKS_BUILD_DIR), never over the build the running server reads.
    const out = options.out || process.env.WALKS_BUILD_DIR;
    const result = buildWalks({
      dir,
      outDir: out ? path.resolve(out) : dir,
      force: options.force,
      log,
      freeMemory,
      minFreeBytes: MIN_FREE_BYTES,
    });
    if (result.stopped) {
      log(`walks: build ${result.id} stopped (${result.reason})`);
      process.exitCode = 3;
      return;
    }
    log(
      `walks: build ${result.id}${result.skipped ? ' (current)' : `, ${result.manifest.routes} routes, ${(result.manifest.bytes / 1e6).toFixed(1)} MB, ${result.manifest.seconds} s`}`,
    );
    return;
  }
  const current = currentWalksBuild(dir);
  let ids = null;
  let kept = 0;
  try {
    ids = JSON.parse(
      fs.readFileSync(path.join(dir, 'raw', 'ids.json'), 'utf8'),
    );
    kept = Object.keys(
      JSON.parse(fs.readFileSync(path.join(dir, 'raw', 'index.json'), 'utf8')),
    ).length;
  } catch {
    /* nothing fetched */
  }
  const status = {
    dir,
    listed: ids
      ? {
          scope: ids.scope,
          box: ids.box,
          count: ids.ids.length,
          listedAt: ids.listedAt,
          osmBase: ids.osmBase,
        }
      : null,
    kept,
    build: current ? current.manifest : null,
  };
  if (options.json) return log(JSON.stringify(status, null, 2));
  log(`Walks: ${dir}`);
  log(
    status.listed
      ? `  listed ${status.listed.count} relations (${status.listed.scope}), ${kept} kept`
      : '  nothing fetched (npm run walks:fetch)',
  );
  if (current) {
    const m = current.manifest;
    log(
      `  build ${m.id}, ${m.builtAt}: ${m.routes} routes ${JSON.stringify(m.byClass)}, ${m.stops} stops, ${(m.bytes / 1e6).toFixed(1)} MB`,
    );
  } else log('  not built (npm run walks:build)');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href)
  main().catch((error) => {
    console.error(error?.message || error);
    process.exitCode = 1;
  });
