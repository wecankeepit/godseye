// Personal fork: the User-Agents this fork's own code sends to outside
// services. Not part of upstream God's Eye View.
//
// One generic agent with no link and no contact, a purpose word after it
// where a caller has one ('gods-eye-view-personal/0.1 camindex'); never a
// browser-like agent. Wikimedia's hosts alone get the contact approved for
// them, as their User-Agent policy asks; no other contact goes anywhere.

/** The agent every host but Wikimedia's sees. */
export const USER_AGENT_BASE = 'gods-eye-view-personal/0.1';
/** The contact approved for Wikimedia's hosts only. */
export const WIKIMEDIA_CONTACT = '(+https://wecankeepit.org)';

/** The generic agent, with an optional purpose word. */
export function genericUserAgent(purpose = '') {
  const word = String(purpose || '').trim();
  return word ? `${USER_AGENT_BASE} ${word}` : USER_AGENT_BASE;
}

/** The agent for Wikimedia's hosts: the generic one and the contact. */
export function wikimediaUserAgent(purpose = '') {
  return `${genericUserAgent(purpose)} ${WIKIMEDIA_CONTACT}`;
}

const WIKIMEDIA_DOMAINS = Object.freeze([
  'wikipedia.org',
  'wikimedia.org',
  'wikidata.org',
  'mediawiki.org',
  'wikimediafoundation.org',
  'wikivoyage.org',
  'wiktionary.org',
  'wikibooks.org',
  'wikinews.org',
  'wikiquote.org',
  'wikisource.org',
  'wikiversity.org',
]);

/** Whether a host is Wikimedia's (the domain itself or a subdomain of it). */
export function isWikimediaHost(host) {
  const name = String(host || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  return WIKIMEDIA_DOMAINS.some(
    (domain) => name === domain || name.endsWith(`.${domain}`),
  );
}

/** The agent for a URL: Wikimedia's for its hosts, else the generic one. */
export function userAgentFor(url, purpose = '') {
  let host = '';
  try {
    host = new URL(String(url)).hostname;
  } catch {
    /* not a URL: the generic agent */
  }
  return isWikimediaHost(host)
    ? wikimediaUserAgent(purpose)
    : genericUserAgent(purpose);
}
