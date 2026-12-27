// The check page (check.html): one tap sends 26 made-up sentences to Claude with the key saved on this device.
// Each request is built and sent by the app's own assistant; how many go at a time, and when a run ends itself,
// is the page's own (check-run.js). It shows whether Claude told a day the person named from a day it picked.
// Nothing is sent before the tap, none of the person's tasks are read, and the key goes to Anthropic and nowhere else.

import { dayString } from './core.js';
import { createAssistant } from './assistant.js';
import { CASES, runCheck, tap, readyView, runningView, finishedView } from './check-run.js';

const root = document.getElementById('check');
const net = tap((url, init) => fetch(url, init));
const assistant = createAssistant({ loadSdk: () => import('./vendor/anthropic-sdk.js').then((m) => m.default), fetch: net.fetch });

const state = { phase: 'ready', done: 0, run: null, stop: null, copied: '', version: '' };

function render({ focus = false } = {}) {
  root.innerHTML = state.phase === 'running'
    ? runningView({ done: state.done })
    : state.phase === 'finished'
      ? finishedView({ run: state.run, seen: net.seen, copied: state.copied, version: state.version, date: dayString(new Date()) })
      : readyView({ hasKey: assistant.hasKey, online: navigator.onLine !== false });
  if (focus) root.querySelector('h1').focus();
}

async function run() {
  // One run at a time: a second tap while one is going starts nothing.
  if (state.phase === 'running') return;
  if (!assistant.hasKey || navigator.onLine === false) {
    state.phase = 'ready';
    render({ focus: true });
    return;
  }
  state.stop = new AbortController();
  Object.assign(state, { phase: 'running', done: 0, copied: '' });
  render({ focus: true });
  state.run = await runCheck({
    assistant,
    meter: net,
    signal: state.stop.signal,
    onProgress: (done) => {
      state.done = done;
      // The count changes in place, so the Stop button under it keeps the focus.
      const count = document.getElementById('check-count');
      if (count) count.textContent = `${done} of ${CASES.length}`;
    },
  });
  state.phase = 'finished';
  render({ focus: true });
}

async function copy() {
  const text = document.getElementById('check-report').textContent;
  try {
    await navigator.clipboard.writeText(text);
    state.copied = 'Copied. Paste it to Claude.';
  } catch {
    state.copied = 'This browser did not allow copying. Open “What gets copied” below and copy it by hand.';
  }
  document.getElementById('check-copied').textContent = state.copied;
}

root.addEventListener('click', (e) => {
  const act = e.target.closest('[data-act]');
  if (!act) return;
  if (act.dataset.act === 'run') run();
  if (act.dataset.act === 'stop' && state.stop) state.stop.abort();
  if (act.dataset.act === 'copy') copy();
});

// The version the app is on, for the report. It is the service worker's own line, read as text.
fetch('sw.js').then((r) => r.text()).then((t) => {
  state.version = (t.match(/lam-gi-v\d+/) || [''])[0];
}).catch(() => {});

render();
