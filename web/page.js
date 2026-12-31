/**
 * What the web version adds to the app: the shared prompt box, and a layer list without the layers that need a key or a
 * server of your own.
 */
import { startSite } from './wikiware/site.js';
import { BLOOMWINNOW } from './wikiware/account.js';
import shown from './layers.json';

const here = new Set(shown);

const note = document.createElement('p');
note.className = 'web-note';
note.innerHTML =
  'The web version shows the sources that are free for everyone. <a href="https://github.com/wecankeepit/godseye" target="_blank" rel="noopener">Run it yourself</a> for worldwide flights, ships, cameras, street level, voice and about 30 more layers. Based on <a href="https://github.com/bilawalsidhu/gods-eye-view" target="_blank" rel="noopener">God\u2019s Eye View</a> by Bilawal Sidhu.';

/** Marks the rows that have no source here, and a heading none of whose rows is left. */
function tidy() {
  const rows = document.querySelectorAll('.data-toggle-row[data-layer-id]');
  if (!rows.length) return;
  const list = rows[0].parentElement;
  let heading = null;
  let left = 0;
  const close = () => {
    if (heading) mark(heading, left > 0);
  };
  for (const part of list.children) {
    if (part.classList.contains('data-layer-group-heading')) {
      close();
      heading = part;
      left = 0;
    } else if (part.dataset.layerId) {
      const on = here.has(part.dataset.layerId);
      mark(part, on);
      left += Number(on);
    }
  }
  close();
  if (list.lastElementChild !== note) list.append(note);
}

function mark(part, on) {
  const said = on ? 'on' : 'off';
  if (part.dataset.web !== said) part.dataset.web = said;
}

// "Begin with a clean globe": nothing left on from an earlier visit, and the whole globe in view.
document.addEventListener('click', (event) => {
  if (!event.target.closest?.('[data-first-run-choice="explore"]')) return;
  document.getElementById('clear-selected-layers')?.click();
  document.getElementById('reset-globe-view')?.click();
});

// Where the page's main thing is, for a screen reader or an agent.
document.getElementById('cesiumContainer')?.setAttribute('role', 'main');

let waiting = false;
new MutationObserver(() => {
  if (waiting) return;
  waiting = true;
  requestAnimationFrame(() => {
    waiting = false;
    tidy();
  });
}).observe(document.body, { childList: true, subtree: true });
tidy();

if (__SITE__.server) {
  startSite({
    name: 'godseye',
    server: __SITE__.server,
    room: 'site',
    answers: 'box',
    story: '/story.json',
    // Bloomwinnow answers only sites it knows.
    ...(__SITE__.bloomwinnow ? { gateway: BLOOMWINNOW, tab: BLOOMWINNOW.tab } : {}),
    protect: [
      '#cesiumContainer',
      '#cesium-credits',
      '.web-note',
      '.web-credit',
      '#loading-screen',
    ],
    suggestions: [
      'What am I looking at?',
      'Make the panels amber',
      'Where does the flight data come from?',
    ],
  });
}
