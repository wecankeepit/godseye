// Personal fork: the User-Agents this fork's own code sends (userAgents.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  USER_AGENT_BASE,
  WIKIMEDIA_CONTACT,
  genericUserAgent,
  isWikimediaHost,
  userAgentFor,
  wikimediaUserAgent,
} from './userAgents.js';

test('one generic agent with no link or contact; the approved contact for Wikimedia alone', () => {
  assert.equal(USER_AGENT_BASE, 'gods-eye-view-personal/0.1');
  assert.equal(genericUserAgent(), 'gods-eye-view-personal/0.1');
  assert.equal(
    genericUserAgent('camindex'),
    'gods-eye-view-personal/0.1 camindex',
  );
  assert.equal(WIKIMEDIA_CONTACT, '(+https://wecankeepit.org)');
  assert.equal(
    wikimediaUserAgent('wikipedia-coverage'),
    'gods-eye-view-personal/0.1 wikipedia-coverage (+https://wecankeepit.org)',
  );
  assert.equal(
    wikimediaUserAgent(),
    'gods-eye-view-personal/0.1 (+https://wecankeepit.org)',
  );
  for (const agent of [genericUserAgent('x'), wikimediaUserAgent('x')]) {
    assert.doesNotMatch(agent, /github|personal-fork|Mozilla|@/i);
  }
  assert.doesNotMatch(genericUserAgent('x'), /https?:/);
});

test('Wikimedia hosts are the projects and their subdomains, nothing that only looks like one', () => {
  for (const host of [
    'en.wikipedia.org',
    'dumps.wikimedia.org',
    'commons.wikimedia.org',
    'query.wikidata.org',
    'www.wikidata.org',
    'WIKIPEDIA.ORG',
    'en.wikivoyage.org.',
  ])
    assert.equal(isWikimediaHost(host), true, host);
  for (const host of [
    'qlever.dev',
    'wikipedia.org.example.com',
    'notwikipedia.org',
    'developer.nps.gov',
    '',
  ])
    assert.equal(isWikimediaHost(host), false, host);
  assert.equal(
    userAgentFor('https://query.wikidata.org/sparql?query=x', 'cctv'),
    'gods-eye-view-personal/0.1 cctv (+https://wecankeepit.org)',
  );
  assert.equal(
    userAgentFor('https://qlever.dev/api/osm-planet', 'cctv'),
    'gods-eye-view-personal/0.1 cctv',
  );
  assert.equal(userAgentFor('not a url'), 'gods-eye-view-personal/0.1');
});
