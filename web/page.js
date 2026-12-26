/**
 * What the web version adds to the app: the shared prompt box, and a layer list without the layers that need a key or a
 * server of your own.
 */
import { startSite } from './wikiware/site.js';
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
  if (note.previousElementSibling !== list) list.after(note);
}

function mark(part, on) {
  const said = on ? 'on' : 'off';
  if (part.dataset.web !== said) part.dataset.web = said;
}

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
    protect: ['#cesium-credits', '.web-note', '#loading-screen'],
    suggestions: [
      'What am I looking at?',
      'Make the panels amber',
      'Where does the flight data come from?',
    ],
  });
  // The app has shortcuts on single keys and hears them before any field does. What is typed in the box stays in the box:
  // the box gets the press as an event that doesn't leave it, and the browser still writes the letter.
  for (const kind of ['keydown', 'keypress', 'keyup'])
    window.addEventListener(kind, keepInBox, true);
}

function keepInBox(event) {
  if (event.target?.localName !== 'wikiware-box') return;
  event.stopImmediatePropagation();
  const inside = new KeyboardEvent(event.type, {
    key: event.key,
    code: event.code,
    location: event.location,
    repeat: event.repeat,
    isComposing: event.isComposing,
    ctrlKey: event.ctrlKey,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    metaKey: event.metaKey,
    bubbles: true,
    cancelable: true,
    composed: false,
  });
  if (!event.composedPath()[0].dispatchEvent(inside)) event.preventDefault();
}
