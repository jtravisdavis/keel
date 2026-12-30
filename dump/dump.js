// The brain dump page: Home of Làm Gì and nothing else, for a phone that puts thoughts in and never shows any.
// What is put down is kept on the phone until it is sent, and sent to the inbox (js/inbox.js), where the app takes it
// in. This page never asks for a task, a list or a setting, so there is nothing here that could be shown.

import { createOutbox } from '../js/inbox.js';
import { DEFAULT_REPO, tokenUrl } from '../js/github.js';
import { listen } from './listen.js';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const coarse = () => window.matchMedia('(pointer: coarse)').matches; // a finger, so a keyboard on the screen
const MIC = '<svg class="mic" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';

const KEY_URL = tokenUrl('Lam Gi brain dump phone', `Lets the brain dump page on one phone add thoughts to the private ${DEFAULT_REPO} repository.`);
const DRAFT = 'lamgi.dump.draft';
const NO_VOICE = 'lamgi.dump.novoice';
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition || null;

// In Safari on an iPhone this page is only the way to the icon: an app on the Home Screen has a memory of its own,
// so a key given to Safari would not be there.
const iPhone = /iPhone|iPad|iPod/.test(navigator.userAgent);
const onHomeScreen = navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;

const ui = {
  inBrowser: false, // they want to use it in Safari all the same
  rekey: false, // the form for a new key is open
  connecting: false,
  keyError: '',
  problem: '', // why the last thought is still in the box
  saved: false, // something was put down since the page was opened
  sentAt: 0,
  talk: null,
  noVoice: Date.now() - Number(localStorage.getItem(NO_VOICE) || 0) < 7 * 86400000, // asked again in a week
};
const box = createOutbox({ onChange: () => render() });

// ---------- the first time ----------

function installHtml() {
  return `
    <div class="gate">
      <h1 class="gate-name">Làm Gì</h1>
      <p class="gate-lede">Put it on your Home Screen first.</p>
      <ol class="steps">
        <li>Tap <strong>•••</strong> beside the address, then <strong>Share</strong>. On an older iPhone Share is at the bottom.</li>
        <li>Tap <strong>Add to Home Screen</strong>. If you see “Open as Web App”, leave it on.</li>
        <li>Open it from the new icon.</li>
      </ol>
      <p class="fine"><button type="button" class="link" id="in-browser">Use it here in the browser instead</button></p>
    </div>`;
}

function keyHtml() {
  return `
    <div class="gate">
      <h1 class="gate-name">Làm Gì</h1>
      <p class="gate-lede">${ui.rekey ? 'This phone needs a new key. What you put down is kept and goes out with it.' : 'Brain dump only. This phone puts thoughts in and never shows your list.'}</p>
      <form id="key-form" class="stack">
        <label>GitHub access token for this phone
          <input class="field" id="token" name="token" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_…" required${ui.keyError ? ' aria-invalid="true" aria-describedby="key-error"' : ''}>
        </label>
        ${ui.keyError ? `<p class="fine warn-text" id="key-error" role="alert">${esc(ui.keyError)}</p>` : ''}
        <button class="primary" type="submit">${ui.connecting ? 'Checking…' : 'Connect'}</button>
        <p class="fine"><a class="link" href="${esc(KEY_URL)}" target="_blank" rel="noopener">Create a token on GitHub</a></p>
        <p class="fine">Under Repository access choose “Only select repositories” and pick <span class="nb">${esc(DEFAULT_REPO)}</span>. If the form opens empty, also set Contents to “Read and write”. Make one just for this phone, so you can switch it off alone.</p>
        ${ui.rekey ? '<p class="fine"><button type="button" class="link" id="key-later">Not now</button></p>' : ''}
      </form>
    </div>`;
}

// ---------- the page ----------

const HOME = `
  <div class="home">
    <div class="home-bar"></div>
    <main id="main">
      <form id="dump-form" autocomplete="off">
        <textarea id="dump" rows="1" placeholder="Làm gì?" aria-label="Làm gì? What’s on your mind" enterkeyhint="send" autocapitalize="sentences"></textarea>
      </form>
      <section class="home-after" id="home-after" aria-live="polite"></section>
    </main>
    <div class="home-foot"><button type="button" id="home-go"></button></div>
  </div>`;

// One line at most, and never a word of what was put down: only whether it is safe.
function afterHtml() {
  if (ui.problem) return `<p class="fine warn-text" id="dump-error" role="alert">${esc(ui.problem)}</p>`;
  const { state, message, waiting: n } = box.status;
  const kept = n === 1 ? 'Your thought is kept on this phone' : `Your ${n} thoughts are kept on this phone`;
  if (n && state === 'auth') return `<p class="home-note">The key on this phone cannot save. ${kept}.</p><div class="choices"><button type="button" id="new-key">Use a new key</button></div>`;
  if (n && state === 'offline') return `<p class="home-note">No connection. ${kept} and ${n === 1 ? 'goes' : 'go'} out when you open this online.</p>`;
  if (n && state === 'error') return `<p class="home-note">Not sent yet. ${kept} and tried again. ${esc(message)}</p>`;
  if (!ui.saved) return '';
  return `<p class="home-note">${n ? 'Saving…' : 'Saved.'}</p>`;
}

function render() {
  const app = $('#app');
  const page = !box.connected && iPhone && !onHomeScreen && !ui.inBrowser ? 'install' : !box.connected || ui.rekey ? 'key' : 'home';
  if (page !== 'home') {
    const typed = $('#token') ? $('#token').value : '';
    app.innerHTML = page === 'install' ? installHtml() : keyHtml();
    if (typed && $('#token')) $('#token').value = typed;
    return;
  }
  if (!$('#dump')) {
    app.innerHTML = HOME;
    setDump(localStorage.getItem(DRAFT) || '');
    $('#dump').focus({ preventScroll: true }); // a phone holds its keyboard back until the first touch
  }
  const after = $('#home-after');
  const html = afterHtml();
  if (after.dataset.html !== html) {
    after.innerHTML = html;
    after.dataset.html = html;
  }
  button();
}

// The one button does the next thing: talk while the page is empty, save once there are words.
function button() {
  const go = $('#home-go');
  const state = ui.talk ? 'listening' : $('#dump').value.trim() ? 'save' : 'talk';
  go.hidden = state === 'talk' && (!Speech || ui.noVoice);
  if (go.dataset.state === state) return;
  go.dataset.state = state;
  go.innerHTML = state === 'save' ? 'Save' : MIC;
  go.setAttribute('aria-label', { talk: 'Talk', listening: 'Stop and save', save: 'Save' }[state]);
  $('#dump').placeholder = ui.talk ? 'Listening' : 'Làm gì?';
}

// The box grows with what is in it. A thought that is not finished is kept on the phone, so closing the page halfway
// does not lose it.
function fit() {
  const el = $('#dump');
  const page = $('#main');
  const at = page.scrollTop;
  try {
    if (el.value) localStorage.setItem(DRAFT, el.value);
    else localStorage.removeItem(DRAFT);
  } catch {
    /* no room on the phone: the box still holds the words */
  }
  el.classList.toggle('is-long', el.value.length > 110);
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
  page.scrollTop = el.selectionEnd === el.value.length ? Math.max(at, el.offsetTop + el.offsetHeight - page.clientHeight) : at;
  button();
}
function setDump(words) {
  $('#dump').value = words;
  fit();
}

function save(via = 'typed') {
  const words = $('#dump').value;
  if (!words.trim()) return;
  if (!box.keep(words, via)) {
    ui.problem = 'This phone has no room left to keep it. Your words are still in the box.';
    render();
    return;
  }
  ui.problem = '';
  ui.saved = true;
  ui.sentAt = Date.now();
  setDump('');
  render();
}

function startTalk() {
  ui.problem = '';
  ui.talk = listen({
    Speech,
    words: () => $('#dump').value,
    write: setDump,
    end(problem, code) {
      ui.talk = null;
      if (code === 'service-not-allowed') {
        ui.noVoice = true;
        localStorage.setItem(NO_VOICE, String(Date.now()));
      }
      ui.problem = problem;
      if (!problem) save('voice');
      render();
    },
  });
  render();
}
function dropTalk() {
  if (!ui.talk) return;
  ui.talk.drop();
  ui.talk = null;
  button();
}

function go() {
  if (ui.talk) ui.talk.stop();
  else if ($('#dump').value.trim()) save();
  else if (Date.now() - ui.sentAt > 400) { // not the second half of a double tap on Save
    if (coarse()) $('#dump').blur(); // the keyboard makes way for talking
    startTalk();
  }
}

// ---------- events ----------

// A tap on the button must not take the cursor away first: the keyboard would close, everything would move under the
// finger and the tap would miss.
document.addEventListener('mousedown', (e) => {
  if (e.target.closest('.home button') && document.activeElement && document.activeElement.id === 'dump') e.preventDefault();
});
// A phone does not let a page bring up the keyboard by itself, so the first touch anywhere does it. Where the box
// has the cursor already but no keyboard came, the cursor is taken off and put back within the touch.
let held = false;
document.addEventListener('pointerdown', () => {
  held = coarse() && Boolean(document.activeElement) && document.activeElement.id === 'dump' && !document.documentElement.classList.contains('kb-up');
});
document.addEventListener('click', (e) => {
  const on = e.target.closest('button');
  if (on && on.id === 'home-go') go();
  else if (on && on.id === 'in-browser') {
    ui.inBrowser = true;
    render();
  } else if (on && on.id === 'new-key') {
    ui.rekey = true;
    render();
    $('#token').focus();
  } else if (on && on.id === 'key-later') {
    ui.rekey = false;
    render();
  } else if (!on && $('#dump') && !ui.talk && e.target.closest('.home') && !String(window.getSelection())) {
    if (held) $('#dump').blur();
    $('#dump').focus();
  }
});
document.addEventListener('input', (e) => {
  if (e.target.id !== 'dump') return;
  dropTalk(); // typing takes over from talking
  ui.problem = '';
  fit();
  render();
});
document.addEventListener('keydown', (e) => {
  if (e.target.id !== 'dump' || e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  dropTalk();
  save();
});
document.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (e.target.id !== 'key-form' || ui.connecting) return;
  const token = $('#token').value;
  ui.connecting = true;
  ui.keyError = '';
  render();
  const { ok, message } = await box.connect(token);
  ui.connecting = false;
  ui.keyError = ok ? '' : message;
  if (ok) ui.rekey = false;
  render();
});

// How much of the screen the keyboard covers, so that the page ends right above it.
let tallest = 0;
let wide = 0;
function fitScreen() {
  const seen = window.visualViewport;
  const root = document.documentElement;
  if (seen.scale > 1.01) return; // zoomed in: leave everything where it is
  if (window.innerWidth !== wide) {
    wide = window.innerWidth;
    tallest = 0;
  }
  tallest = Math.max(tallest, window.innerHeight, seen.height);
  root.style.setProperty('--seen-top', `${Math.max(0, seen.offsetTop)}px`);
  root.style.setProperty('--kb', `${Math.max(0, window.innerHeight - seen.height - seen.offsetTop)}px`);
  root.classList.toggle('kb-up', tallest - seen.height > 120);
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', fitScreen);
  window.visualViewport.addEventListener('scroll', fitScreen);
  fitScreen();
}

// Put away, the page is empty again for the next time. What is waiting goes out at once.
function putAway() {
  if (ui.talk && $('#dump').value.trim()) { // what was said so far is not left in the box
    dropTalk();
    save('voice');
  }
  ui.saved = false;
  box.send();
  if (!ui.talk) render();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') putAway();
  else {
    box.send();
    if ($('#dump') && !ui.talk) $('#dump').focus({ preventScroll: true });
  }
});
window.addEventListener('pagehide', putAway);
window.addEventListener('online', () => box.send());

if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); // what waits here is not to be cleaned up
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('./sw.js').catch(() => {});

render();
box.send();
