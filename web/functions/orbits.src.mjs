/**
 * Satellite orbits from CelesTrak, for a public site. CelesTrak updates them every two hours, asks to be asked once per
 * update, and closes its door to addresses that ask more or go on after an error. A function shares its address with
 * strangers, whom CelesTrak may have shut out, and forgets everything when it stops. So the last copy is kept in the
 * database, where a computer of your own can also put one each day. The function asks by itself only when that copy is
 * over a day old, and then once an hour. An orbit a day old still puts a satellite in the right place.
 */
import { readFile } from 'node:fs/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { celestrakTleUrl } from '../../src/data/spaceProviderRequests.js';
import { GROUPS } from './orbits.groups.mjs';
import site from '../site.json';

const FRESH = 26 * 3_600_000;
const STALE = 50 * 3_600_000;
const APART = 3_600_000;
const PART = 900_000; // the database takes a megabyte at a time

const mine = new Map();

async function shelf() {
  if (!site.database) return null;
  const { getFirestore } = await import('firebase-admin/firestore');
  return getFirestore(site.database).collection('orbits');
}

/** The copy that went along with the site when it was built. */
async function packed(group) {
  try {
    const url = new URL(`./orbits/${group}.json`, import.meta.url);
    return JSON.parse(await readFile(url, 'utf8'));
  } catch {
    return null;
  }
}

async function load(kept, group) {
  const head = (await kept.doc(group).get()).data();
  if (!head?.at) return null;
  const parts = await Promise.all(
    Array.from({ length: head.parts }, (_, i) =>
      kept.doc(`${group}-${i}`).get(),
    ),
  );
  if (parts.some((part) => part.data()?.at !== head.at)) return null;
  const packedBody = Buffer.concat(parts.map((part) => part.data().bytes));
  return { at: head.at, body: gunzipSync(packedBody).toString('utf8') };
}

async function save(kept, group, entry) {
  const bytes = gzipSync(entry.body);
  const parts = Math.ceil(bytes.length / PART);
  for (let i = 0; i < parts; i += 1)
    await kept.doc(`${group}-${i}`).set({
      at: entry.at,
      bytes: bytes.subarray(i * PART, (i + 1) * PART),
    });
  await kept.doc(group).set({ at: entry.at, parts }, { merge: true });
}

/** Whether it is this function's turn to ask CelesTrak. */
async function turn(kept, group) {
  if (!kept) return true;
  const ref = kept.doc(group);
  return ref.firestore.runTransaction(async (t) => {
    const tried = (await t.get(ref)).data()?.tried ?? 0;
    if (Date.now() - tried < APART) return false;
    t.set(ref, { tried: Date.now() }, { merge: true });
    return true;
  });
}

async function ask(group, patience) {
  const found = await fetch(celestrakTleUrl(group), {
    signal: AbortSignal.timeout(patience),
  });
  const body = found.ok ? await found.text() : '';
  if (!/^1 /m.test(body)) throw new Error(`CelesTrak: ${found.status}`);
  return { at: Date.now(), body };
}

const newer = (a, b) => (!a || (b && b.at > a.at) ? b : a);

async function find(group) {
  let entry = mine.get(group);
  if (entry && Date.now() - entry.at < FRESH) return entry;
  let kept = null;
  try {
    kept = await shelf();
    if (kept) entry = newer(entry, await load(kept, group));
  } catch (error) {
    console.warn('[orbits] no kept copy', error?.message);
  }
  entry = newer(entry, await packed(group));
  if (!entry || Date.now() - entry.at >= FRESH) {
    try {
      if (await turn(kept, group)) {
        entry = await ask(group, entry ? 4000 : 20_000);
        if (kept) await save(kept, group, entry);
      }
    } catch (error) {
      console.warn('[orbits]', group, error?.cause?.code ?? error?.message);
    }
  }
  if (entry) mine.set(group, entry);
  return entry;
}

const running = new Map();

/** Answers /api/celestrak/<group>. */
export async function orbits(req, res) {
  const group = req.url.replace(/^\//, '').split('?')[0];
  if (!GROUPS.includes(group)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not a group of the web version');
    return;
  }
  if (!running.has(group))
    running.set(
      group,
      find(group).finally(() => running.delete(group)),
    );
  const entry = await running.get(group);
  if (!entry) {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('CelesTrak did not answer and there is no copy');
    return;
  }
  const age = Date.now() - entry.at;
  res.writeHead(200, {
    'Content-Type': 'text/plain',
    'X-Kept-Copy': age < FRESH ? 'fresh' : 'old',
    'x-tle-cache': age < STALE ? 'HIT' : 'STALE-ERROR',
  });
  res.end(entry.body);
}
