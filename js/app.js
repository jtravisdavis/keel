import {
  LABEL, DEFAULT_SETTINGS, dayString, addDays, diffDays, longDate, shortDate, relativeDay, weekdayName,
  formatMinutes, autoMode, nextBoundary, derive, audit, reentry, waitsOn, waitsSince, passedTo, passedLine, dueFor, afterWaiting,
  FIND, ALONE, unfold, dayWords, dayMeaning, selectNow, selectWaiting, selectDeep, selectAhead, selectThoughts, selectUnclear, selectCarried, pillFor,
} from './core.js';
import { createStore } from './data.js';
import { INBOX } from './inbox.js';
import { createSync, cleanSettings } from './sync.js';
import { config, DEFAULT_REPO, TOKEN_URL } from './github.js';
import { createAssistant, resolveEdit, KEY_URL } from './assistant.js';
import { asTask, createSorter, placeText } from './triage.js';
import { afterDone, afterRest, asksWhy, freshMemory, pickCard, shownFace, stepOf, withTiny, withoutTiny, withoutSkips } from './card.js';
import { IGNORED_MOST, SMALLER_MOST, afterAsk, afterOffer, askedBack, closes, freshUse, handLine, mayOffer, moveLine, twoMinutes } from './one.js';
import { FIVE as FIVE_MS, before as stepBefore, calendarEvent, canHand, canPass, clockWords, handedWords, leftOf, placeFor, plain, planLink } from './move.js';
import { IN_VIEW, KEY as PEOPLE, NAME_MOST, WAYS, messageTo, readPeople, readPerson, wayWords, wayName, withPerson } from './people.js';

// ---------- small helpers ----------

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many || `${one}s`}`;
const coarse = () => window.matchMedia('(pointer: coarse)').matches; // a finger, so a keyboard on the screen
const NO_VOICE = 'keel.novoice';
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Task text can hold links and bold. Everything else is shown as plain text.
function inline(text) {
  let out = esc(text);
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  out = out.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (m, pre, url) => {
    let host = url;
    try {
      host = new URL(url.replace(/&amp;/g, '&')).hostname.replace(/^www\./, '');
    } catch {
      host = url;
    }
    return `${pre}<a href="${url}" target="_blank" rel="noopener">${host}</a>`;
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  return out;
}
const block = (text) => inline(text).replace(/\n/g, '<br>');

const local = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
  },
};

// ---------- state ----------

const settings = { ...DEFAULT_SETTINGS, ...local.get('keel.settings.v1', {}) };
const saveSettings = () => local.set('keel.settings.v1', settings);

// Settings travel between devices through a private GitHub repository (see sync.js).
let started = false;
const sync = createSync({
  read: () => cleanSettings(settings),
  apply: (remote) => {
    Object.assign(settings, cleanSettings(remote));
    saveSettings();
  },
  onStatus: () => {
    if (typeof render === 'function' && started) render({ background: true });
  },
});

const ui = {
  view: 'home',
  dump: '', // the words in the box on Home, kept here so that no redraw can lose them
  dumpError: '',
  talking: false,
  talkIn: '', // the box that is listening, other than the one on Home
  heard: '', // and what it has heard
  spoken: '', // the box whose words are being sent after talking
  since: Date.now(), // when this visit began: Home speaks only of what happened since
  ask: null, // the question on screen
  asked: new Set(), // questions that already popped up once
  told: new Set(), // thoughts whose place was already said in a short message
  addDraft: '', // the words in the Add box on the lists
  noVoice: Date.now() - Number(localStorage.getItem(NO_VOICE) || 0) < 7 * 86400000, // this browser has said that it cannot listen
  fix: null, // the filed thing being put right
  allLessons: false,
  restOpen: false,
  allOpen: false, // on Now: all of today, in place of the one card
  flipAt: 0, // when it last switched between the two
  sent: {}, // when each box was last sent, or stopped listening
  kept: null, // words that wait in a box for its button: { id, of, words }
  open: new Set(),
  sheet: null,
  sweep: null,
  burst: null,
  welcome: null,
  search: '',
  toast: null,
  captureArea: null,
  claude: null,
  signInError: '',
  todoistError: '',
  rekeyError: '',
  rekeyBusy: false,
  leaving: new Set(),
  card: null, // what the card on Now shows: { id, focus }. It stays until it is dealt with
  cardAt: 0, // when it last changed
  cardWas: '', // and what it showed
  about: false, // on the page with one thing: what it belongs to is open
  tiny: null, // a step that is being made smaller: { id, stop }
  said: null, // what they said is in the way, for as long as no first step has come of it: { id, step, words }
  five: null, // five minutes with a clock, on the page of the one thing: { id, text, began, over }
  closed: false, // "that's all" was said, and nothing has been put down since
  last: null, // the one thing that was shown last. Asked again it is still the same
  offered: 0, // the visit in which the line under a saved thought was counted
  passed: null, // what was passed to someone a moment ago, to be said again when they are back: { id, text, undo, at, left }
  bundles: new Set(), // bundles that are open on the lists
};

// What the last draw put on the page, to tell whether a background draw would change anything.
let drawn = null;

const store = createStore({
  onChange: () => {
    if (!ui.rekeyBusy && !(store.trouble && store.trouble.state === 'auth')) ui.rekeyError = '';
    render({ background: true });
    // A try the store made by itself has just worked: the welcome that was waiting for a good sync can show.
    if (started && welcomeHeld && store.status.state === 'ok' && !store.trouble) checkWelcome();
  },
  // A sync that fails for a passing reason is tried again by itself after 5, 15 and 30 seconds,
  // then once a minute until it works.
  retryDelays: [5000, 15000, 30000, 60000],
  // Thoughts from the brain dump page (dump/) go on the list, and are sorted like the ones put down here.
  intake: {
    task: ({ said, at, day }) => asTask(said, { today: dayString(new Date()), saidOn: day, side: autoMode(new Date(at), settings) }),
    arrived: (thought) => sorter.arrive(thought),
  },
});

// Tell Claude: the official SDK is large, so it is fetched the first time it is needed.
const assistant = createAssistant({ loadSdk: () => import('./vendor/anthropic-sdk.js').then((m) => m.default) });

// Home: every thought is saved first and sorted right after (see triage.js).
const sorter = createSorter({
  assistant,
  store,
  view: () => {
    compute();
    return { rows: model.rows, lessons: store.lessons, today: model.today, settings, zone: timeZone() };
  },
  side: () => (currentMode() === 'all' ? autoMode(new Date(), settings) : currentMode()),
  onChange: () => {
    if (!started || !store.signedIn) return;
    popQuestion();
    render({ background: true });
    sayFiled();
  },
});

function currentMode() {
  const o = local.get('keel.mode', null);
  if (o && new Date(o.until) > new Date()) return o.mode;
  return autoMode(new Date(), settings);
}
function setMode(mode) {
  const now = new Date();
  if (mode === autoMode(now, settings)) localStorage.removeItem('keel.mode');
  else local.set('keel.mode', { mode, until: nextBoundary(now, settings).toISOString() });
  ui.captureArea = null;
  render();
}

let model = null;
function compute() {
  const today = dayString(new Date());
  const rows = derive(store.items, today, settings);
  model = { today, rows, audit: audit(rows, today), mode: currentMode() };
  return model;
}

// ---------- actions on tasks ----------

// more: one other thing that can be done about it, { say, act }
// undoSay: the word on the button that takes it back, where "Undo" would not say what it does
// near: a second tap close to that button is not meant for what lies there then (see sameSpot). The mark for it is on the
// button, so it is given here, before the message is drawn. handed, back: the task it is about, see hadAlready()
function toast(text, undo = null, more = null, { undoSay = 'Undo', near = false, handed = '', back = '' } = {}) {
  clearTimeout(toast.timer);
  ui.toast = { text, undo, more, undoSay, near, handed, back };
  toast.timer = setTimeout(() => {
    ui.toast = null;
    renderToast();
  }, undo ? 7000 : 3500);
  renderToast();
}

// Rows that are sliding away. What each one stands for (a finish, a move, a drop) happens when
// the slide ends, or at once if the app is put away first: see finishLeaving.
const sliding = new Set();
function animateOut(id, then) {
  const el = document.querySelector(`[data-row="${CSS.escape(id)}"]`);
  if (!el || reducedMotion() || document.visibilityState === 'hidden') return then();
  el.classList.add('is-leaving');
  // The page no longer matches what was drawn, so the next draw must not be skipped.
  drawn = null;
  let over = false;
  const finish = () => {
    if (over) return;
    over = true;
    sliding.delete(finish);
    then();
  };
  sliding.add(finish);
  setTimeout(finish, 260);
  return null;
}
// A hidden page may be frozen before a 260 ms slide ends, and the change behind it would wait
// until the app is opened again. So when the app is put away, every slide ends now.
function finishLeaving() {
  [...sliding].forEach((finish) => finish());
}

// One tap, one change. A second tap on a row that is already on its way out is ignored,
// so a repeating task is not finished twice and Undo keeps working.
function leave(id, then) {
  if (ui.leaving.has(id)) return;
  ui.leaving.add(id);
  animateOut(id, () => {
    ui.leaving.delete(id);
    then();
  });
}

const actions = {
  done(id, { say = 'Done.' } = {}) {
    const row = model.rows.get(id);
    if (!row) return;
    leave(id, () => {
      // Looked up first: closing it draws the screen again, with the next card and one step less.
      const before = cardMemory();
      const shown = ui.card;
      let top = row;
      // At most eight up: a sheet edited by hand can hold a task that is a step of itself.
      for (let i = 0; i < 8 && top.ridesWithParent && model.rows.has(top.parentId); i += 1) top = model.rows.get(top.parentId);
      const last = row.parentId === top.id && top.children.length === 1;
      const alone = ui.view === 'one';
      const snap = store.close(id);
      if (!snap) return;
      ui.open.delete(id); // a repeating task can stay in the list, and its Done is not to lie under the finger again
      bump('done');
      saveMemory(afterDone(before, row, top));
      if (!last && top === row) ui.card = null;
      if (alone) {
        count({ done: 1 });
        ui.last = null;
        blank(); // finishing is the end of it: another one comes only when it is asked for
      }
      const next = store.item(id);
      const comesBack = next && next.due && next.due.date;
      toast(last ? 'Done. That was the last step.' : !next ? say : comesBack ? 'Done. It will come back on its next date.' : 'Done. Give it its next date, because the app cannot read how it repeats.', () => {
        saveMemory(before);
        ui.card = shown; // the same card comes back, not the next one in the order
        store.restore(snap);
      });
      render();
    });
  },
  // "Not now" on the card: this one rests, and nothing about the task changes.
  // ask: it was said to this step before, so "Get it moving" comes up as well. That is an extra: the step rests
  // from this moment, whatever is chosen there or not. spot: where the button was, see coverSpot().
  rest(id, { ask = false, spot = null } = {}) {
    const row = model.rows.get(id);
    if (!row) return;
    const before = cardMemory();
    const shown = ui.card;
    const step = stepOf(shownFace(row, model.rows, before));
    const after = afterRest(before, { row, focus: Boolean(shown && shown.focus), step });
    const soon = new Date(after.rest[row.id]) - Date.now() < 179 * 60000;
    const said = soon ? `It rests until ${row.time}.` : 'It rests for 3 hours.';
    saveMemory(after);
    const alone = ui.view === 'one';
    const back = () => {
      saveMemory(before);
      if (alone) {
        count({ rested: -1 });
        ui.last = shown;
        showOne();
        return;
      }
      ui.card = shown;
      render();
    };
    if (alone) count({ rested: 1 });
    if (ask) {
      // Until a choice takes its place, no choice is "just not now". That is true as well when the page is thrown away.
      count({ why: 1, whyNotNow: 1 });
      ui.sheet = { type: 'move', id, at: Date.now(), step, before, said, back, spot, rested: true, fall: 'whyNotNow', from: 'card-rest' };
      ui.toast = null; // Undo for the one before would bring that one back under this sheet
      renderToast();
      render();
      return;
    }
    ui.card = null;
    if (alone) { // no offer of another one
      ui.last = null;
      blank();
    }
    render();
    toast(said, back);
  },
  // The first step of something longer is done. What was done goes in the notes, and the next one is needed.
  // tiny: what was on the screen was a smaller one, made for today
  stepDone(id, tiny = false) {
    const row = model.rows.get(id);
    if (!row) return;
    const before = cardMemory();
    const all = { say: 'All of it is done', act: () => actions.done(id) };
    if (tiny) {
      // Only the little bit that was made of it is done. The step itself is still there, and nothing on the list changes.
      saveMemory(uncounted({ ...(before.tiny[id] ? withoutTiny(before, id) : before), run: 0 }, id));
      const alone = ui.view === 'one';
      if (alone) {
        count({ done: 1 });
        blank();
      }
      render();
      toast('Good. The rest stays on your list.', null, alone ? all : null);
      return;
    }
    if (ui.view === 'one') {
      // Asking what comes next would be one more thing to deal with. Claude finds it, and it is there next time.
      const undo = row.recurring ? null : store.stepDone(id, assistant.hasKey ? FIND : '');
      saveMemory(uncounted({ ...before, run: 0, begun: row.recurring ? [...before.begun, id] : before.begun }, id));
      count({ done: 1 });
      blank();
      render();
      if (undo) {
        sorter.findStep(id);
        toast('Step done.', () => {
          saveMemory(before);
          undo();
          render();
        }, { say: all.say, act: () => {
          undo(); // the step goes back first, so that the task is closed as it was
          all.act();
        } });
      } else if (row.recurring) toast('Step done.', null, all);
      return;
    }
    ui.card = { id, focus: false }; // stay with it: getting back in later costs more than going on
    if (row.recurring) {
      // Next time it begins with the same step again, so the step stays and only today's card moves on.
      saveMemory(uncounted({ ...before, run: 0, begun: [...before.begun, id] }, id));
      render();
      toast('Step done.', () => {
        saveMemory(before);
        render();
      });
      return;
    }
    const undo = store.stepDone(id, assistant.hasKey ? FIND : '');
    if (!undo) {
      render(); // the step was changed on another device meanwhile: show what is there now
      return;
    }
    saveMemory(uncounted({ ...before, run: 0 }, id));
    ui.sheet = { type: 'step', id, next: true, at: Date.now() };
    render();
    toast('Step done. It is in the notes.', () => {
      ui.sheet = null;
      saveMemory(before);
      undo();
      render();
    });
  },
  step(id, words, next = false) {
    const item = store.item(id);
    const text = words.replace(/\s+/g, ' ').trim();
    if (!item) return;
    const row = model.rows.get(id);
    if (row && row.ridesWithParent) {
      if (text && text !== item.content) store.update(id, { content: text }, `Reword "${item.content}"`);
      return;
    }
    const was = row ? row.step : '';
    if (text === was) return;
    store.update(id, { step: text, step_minutes: 0 }, `First step of "${item.content}"`);
    // Changing what Claude wrote is a correction, and it is learned like any other.
    if (was && text && !next) store.learn(`For “${clipped(item.content, 80)}” the first step they want is “${clipped(text, 100)}”, not “${clipped(was, 100)}”.`);
  },
  unbundle(id) {
    const item = store.item(id);
    if (!item || !item.bundle) return;
    const name = item.bundle;
    store.update(id, { bundle: ALONE }, `Take "${item.content}" out of ${name}`);
    const lesson = store.learn(`“${clipped(item.content, 80)}” is not part of “${name}”.`);
    toast('It stands on its own now.', () => {
      store.update(id, { bundle: name }, `Put "${item.content}" back in ${name}`);
      if (lesson) store.forget(lesson);
    });
  },
  move(id, day, label) {
    const item = store.item(id);
    if (!item) return;
    const before = store.snapshot(id);
    const row = model.rows.get(id);
    leave(id, () => {
      // A day they pick is theirs, today included: only such a day can be carried. While a task waits on someone,
      // the day they pick is the day to check, and that is never a promise.
      const fixed = day >= model.today && !(row && row.bucket === 'waiting');
      store.update(id, { due: dueFor(item, day), fixed }, `Move "${item.content}"`);
      toast(`Moved to ${label || relativeDay(day, model.today)}.`, () => store.update(id, { due: before.due, fixed: Boolean(before.fixed) }, 'Undo move'));
    });
  },
  waiting(id, days = 3) {
    const item = store.item(id);
    if (!item) return;
    const before = store.snapshot(id);
    const day = addDays(model.today, days);
    const labels = [...new Set([...(item.labels || []), LABEL.waiting])];
    // The app picks the day to check, so it is not a day of their own.
    store.update(id, { labels, due: dueFor(item, day), fixed: false }, `Waiting: "${item.content}"`);
    const named = (before.labels || []).includes(LABEL.waiting) ? () => {} : noName(id);
    toast(`In Waiting. It comes back ${relativeDay(day, model.today)} if nothing arrives.`, () => {
      store.update(id, { labels: before.labels, due: before.due, fixed: Boolean(before.fixed) }, 'Undo waiting');
      named();
    });
  },
  // "Pass it to someone": the message has just been opened in the app they are reached in, and the task waits on them.
  // That is what waiting() does, and one line in the notes that says who has it. Undo takes back that and nothing that
  // was changed since, because it can still be there when they are back from the message some minutes later.
  pass(id, person) {
    const item = store.item(id);
    if (!item) return;
    const before = store.snapshot(id);
    const had = (before.labels || []).includes(LABEL.waiting);
    const due = dueFor(item, addDays(model.today, 3));
    store.update(id, { labels: [...new Set([...(item.labels || []), LABEL.waiting])], due, fixed: false }, `Waiting: "${item.content}"`);
    const line = passedLine(item.description, person.name);
    const noted = Boolean(line) && store.note(id, line);
    const text = `Passed to ${person.name}.`;
    const undo = () => {
      ui.passed = null;
      const now = store.item(id);
      if (!now) {
        toast(GONE);
        return;
      }
      const back = {};
      if (!had) back.labels = (now.labels || []).filter((l) => l !== LABEL.waiting);
      if (now.due && now.due.date === due.date && !now.fixed) Object.assign(back, { due: before.due, fixed: Boolean(before.fixed) });
      if (Object.keys(back).length) store.update(id, back, 'Undo passing it on');
      if (noted) store.unnote(id, line);
    };
    toast(text, undo, null, { near: true });
    ui.passed = { id, text, undo, at: Date.now(), left: false };
  },
  notWaiting(id) {
    const item = store.item(id);
    if (!item) return;
    const before = store.snapshot(id);
    const labels = (item.labels || []).filter((l) => l !== LABEL.waiting);
    // A day to check that has passed is no promise: the task comes up today, and that day is not theirs.
    // A day still to come is left alone, so one they named stays theirs.
    const freed = afterWaiting(item, model.today);
    store.update(id, { labels, ...freed }, 'Not waiting');
    if (freed) toast('Not waiting any more. It comes up today.', () => store.update(id, { labels: before.labels, due: before.due, fixed: Boolean(before.fixed) }, 'Undo not waiting'));
  },
  confirmWaiting(id) {
    const item = store.item(id);
    if (!item) return;
    store.update(id, { labels: [...new Set([...(item.labels || []), LABEL.waiting])] }, 'Confirm waiting');
    noName(id);
  },
  nudged(id, days = 3) {
    const item = store.item(id);
    if (!item) return;
    const before = store.snapshot(id);
    const day = addDays(model.today, days);
    store.update(id, { due: dueFor(item, day), fixed: false }, `Nudged: "${item.content}"`);
    toast(`Nudge noted. Next check ${relativeDay(day, model.today)}.`, () => store.update(id, { due: before.due, fixed: Boolean(before.fixed) }, 'Undo nudge'));
  },
  area(id, area) {
    const item = store.item(id);
    if (!item) return;
    const row = model.rows.get(id);
    if (row) sorter.noticeSide(id, row.area, area);
    const labels = (item.labels || []).filter((l) => l !== LABEL.work && l !== LABEL.personal);
    labels.push(area);
    store.update(id, { labels }, `Sort "${item.content}" as ${area}`);
  },
  deep(id, on) {
    const item = store.item(id);
    if (!item) return;
    const labels = (item.labels || []).filter((l) => l !== LABEL.deep);
    if (on) labels.push(LABEL.deep);
    store.update(id, { labels }, on ? 'Mark as deep work' : 'Not deep work');
  },
  drop(id) {
    const row = model.rows.get(id);
    const item = store.item(id);
    if (!row || !item) return;
    const snap = store.snapshot(id);
    leave(id, () => {
      if (!row.recurring) store.update(id, { labels: [...new Set([...(item.labels || []), LABEL.dropped])] }, `Drop "${item.content}"`);
      store.close(id, `Drop "${item.content}"`);
      toast(row.recurring ? 'Skipped this time.' : 'Dropped. It stays in your history.', () => store.restore(snap));
    });
  },
  block(id, day, time, minutes) {
    const item = store.item(id);
    if (!item) return;
    store.update(id, { due: dueFor(item, day, time), duration: { amount: minutes, unit: 'minute' } }, `Block time for "${item.content}"`);
  },
  // "Claude, do this": the task is marked for the Claude session that picks such tasks up, and that is all the app
  // does. They stay here: on the page of the one thing it ends as Done and Not now do, on the empty page.
  // It takes the id of a task and nothing else, and checks for itself whether that may be, so any page can offer it.
  hand(id) {
    const shown = ui.card; // before anything is saved: that draws the page again, with the next card on Now
    if (!pickupOn() || !handOver(id)) return false;
    const alone = ui.view === 'one';
    count({ handed: 1 });
    if (alone) {
      ui.card = null;
      ui.last = null;
      blank();
    }
    render();
    toast('Handed to Claude.', () => {
      if (!alone && shown && shown.id === id) ui.card = shown; // on the card on Now it was this one: it comes back there
      store.unhand(id);
      count({ tookBack: 1 });
      if (!alone) return;
      ui.last = shown;
      showOne();
    }, null, { undoSay: 'Take it back', near: true, handed: id });
    return true;
  },
  // "Take it back": the mark and the link come off, whatever a session has written there, and nothing else about
  // the task changes. Only the app's own word can be put back, so only then is there an Undo. For the rest it asks first.
  takeBack(id) {
    const item = store.item(id);
    if (!item || (!item.handed && !item.handed_link)) return;
    const own = item.handed === 'asked';
    if (!own && !window.confirm('Take this back from Claude? What Claude has written in its own session stays there. This task only forgets where that is.')) return;
    if (!store.unhand(id)) return;
    count({ tookBack: 1 });
    render();
    toast('Taken back.', own ? () => {
      if (handOver(id)) count({ tookBack: -1 });
    } : null, null, own ? { near: true, back: id } : {});
  },
  // "Something comes first": what they named becomes a step of the same task, in front of the one on the page.
  first(id, faceId, words) {
    const row = model.rows.get(id);
    const text = words.replace(/\s+/g, ' ').trim();
    if (!row || !text) return;
    const { parentId, order } = stepBefore(row, faceId, model.rows);
    if (!store.item(parentId)) return;
    const added = store.add({ content: text, labels: [row.area], parentId, order });
    render();
    toast('That comes first now.', () => {
      // Taken out the way the app takes out anything it added: dropped, and kept in the history as that.
      const shown = ui.view === 'one' && ui.card && ui.card.id === id && ui.card.face === added && { id, focus: ui.card.focus };
      const item = store.item(added);
      if (item) {
        store.update(added, { labels: [...new Set([...(item.labels || []), LABEL.dropped])] }, `Undo adding "${text}"`);
        store.close(added, `Undo adding "${text}"`);
      }
      // The page showed the new step, and a step that is gone leaves the page empty. Here they took it out
      // themselves, so the page shows the step that stood behind it.
      if (shown) {
        ui.last = shown;
        showOne();
      } else render();
    });
  },
  capture(text, via = 'typed') {
    const entry = sorter.capture(text, { marked: ui.captureArea, via });
    if (!entry) return;
    const row = model.rows.get(entry.taskId);
    if (ui.view === 'home') render();
    else if (assistant.hasKey) toast('Saved. Claude is sorting it.');
    else if (row) toast(`Added to ${row.area}, ${relativeDay(row.day, model.today)}.`);
  },
  // A thought kept for later has become something to do.
  makeTask(id) {
    const item = store.item(id);
    if (!item) return;
    const before = store.snapshot(id);
    // The button names today, so today is their day.
    store.update(id, { labels: (item.labels || []).filter((l) => l !== LABEL.thought), due: dueFor(item, model.today), fixed: true }, `Make "${item.content}" a task`);
    toast('Now a task for today.', () => store.update(id, { labels: before.labels, due: before.due, fixed: Boolean(before.fixed) }, 'Undo making it a task'));
  },
};

// The one way a task is handed over. What came in since the page was drawn counts: Claude can have it by now, or the
// task it is a step of, or a step inside it.
function handOver(id) {
  compute();
  const row = model.rows.get(id);
  return Boolean(row) && canHand(row, model.rows) && store.hand(id);
}

// What was put down here, in this visit. Only that is spoken of: a thought that came in from the brain dump page is not.
const putDownHere = (entry) => entry.at >= ui.since && !entry.phone;

// Away from Home there is no receipt to read, so a short message says where the thought went.
function sayFiled() {
  if (ui.view === 'home' || ui.view === 'one') return;
  const entry = sorter.entries.find((e) => e.state === 'filed' && !e.seen && putDownHere(e) && !ui.told.has(e.id));
  if (!entry) return;
  ui.told.add(entry.id);
  const line = entry.lines[0];
  const item = line && sorter.taskNow(line.id);
  const row = item && model.rows.get(item.id);
  if (line && line.type === 'change') {
    if (ui.view !== 'now') toast('That changes something already on your list. It waits on Now.');
  } else if (row) toast(`${line.type !== 'already' ? 'Sorted' : line.added ? 'Already on your list, your words added' : 'Already on your list'}: ${placeText(row, model.today, { shown: true })}${entry.lines.length > 1 ? `, and ${entry.lines.length - 1} more` : ''}.`, () => sorter.undo(entry.id));
}

// A small local tally so a burst day shows what got done. Resets each day.
function bump(kind) {
  const today = dayString(new Date());
  const t = local.get('keel.tally', { day: today, done: 0 });
  const tally = t.day === today ? t : { day: today, done: 0 };
  if (kind === 'done') tally.done += 1;
  local.set('keel.tally', tally);
}
function doneToday() {
  const t = local.get('keel.tally', null);
  return t && t.day === dayString(new Date()) ? t.done : 0;
}

// What the card remembers: what was put aside, and what the last few were. Only on this device. For the day, but
// for a rest that goes on past midnight and the count of "Not now" said to a step, which is kept for three weeks.
const cardMemory = () => freshMemory(local.get('keel.card', null), dayString(new Date()));
const saveMemory = (memory) => local.set('keel.card', memory);
// Something was done about a task: the count of "Not now" said to it, and to what was on the card, starts again.
const uncounted = (memory, id) => withoutSkips(ui.card ? withoutSkips(memory, ui.card.id) : memory, id);

// How asking goes, on this device: it decides when the line on Home goes away, and the Ledger shows it.
const use = () => freshUse(local.get('keel.use', null));
function count(more) {
  const u = use();
  for (const [k, n] of Object.entries(more)) u[k] += n;
  local.set('keel.use', u);
}

// ---------- pieces of screen ----------

function areaTag(row, mode) {
  if (row.areaGuessed) {
    return `<button class="tag tag-guess" data-act="sheet-area" data-id="${esc(row.id)}" title="Sorted by guess. Tap to confirm or change.">${row.area === 'work' ? 'Work' : 'Personal'}?</button>`;
  }
  if (mode === 'all') return `<span class="tag">${row.area === 'work' ? 'Work' : 'Personal'}</span>`;
  return '';
}

function metaBits(row, { showDay = false } = {}) {
  const bits = [];
  if (showDay && row.day) bits.push(`<span>${esc(dayWords(row, model.today, { kind: true }))}${row.time ? ` ${row.time}` : ''}</span>`);
  if (row.minutes) bits.push(`<span>${formatMinutes(row.minutes)}</span>`);
  if (row.deadline) bits.push(`<span class="deadline">Deadline ${esc(relativeDay(row.deadline, model.today))}</span>`);
  if (row.recurring) bits.push('<span>Repeats</span>');
  if (row.children.length) {
    const next = model.rows.get(row.children[0]);
    bits.push(`<span>${plural(row.children.length, 'item')} inside</span>`);
    if (next && next.ridesWithParent) bits.push(`<span class="next-step">Next: ${esc(clipped(next.content, 60))}</span>${handedTag(next)}`);
  }
  if (row.bucket === 'waiting' && row.passed && row.passed.name) bits.push(`<span>Waiting on ${esc(row.passed.name)}</span>`);
  if (row.pending) bits.push('<span class="saving">Saving</span>');
  return bits.join('');
}

// The bundle a row belongs to. When others of it are tucked away behind this row, a tap brings them out.
function bundleTag(row) {
  if (!row.bundle || row.tucked) return '';
  const n = (row.more || []).length;
  if (!n) return `<span class="part-of">Part of ${esc(row.bundle.name)}</span>`;
  const open = ui.bundles.has(row.bundle.key);
  return `<button class="bundle" data-act="bundle" data-key="${esc(row.bundle.key)}" aria-expanded="${open}">${esc(row.bundle.name)}: ${open ? 'hide' : 'show'} ${n} more</button>`;
}
const mates = (row, draw) => ((row.more || []).length && ui.bundles.has(row.bundle.key) ? `<ul class="plain mates">${row.more.map((m) => draw({ ...m, tucked: true })).join('')}</ul>` : '');

function claudeLine(row) {
  if (!row.claude) return '';
  const c = row.claude;
  const say = c.phrase ? `Say “${esc(c.phrase)}”${c.project ? ` in ${esc(c.project)}` : ''}` : 'Has a Claude session';
  return `<button class="claude" data-act="claude" data-id="${esc(row.id)}"><span class="claude-mark" aria-hidden="true"></span>${say}<span class="claude-go">Open</span></button>`;
}

// Handed to Claude: a small mark in the lists, in the words the page of the one thing uses.
function handedTag(row) {
  const words = handedWords(row);
  return words ? `<span class="with-claude"><span class="claude-mark" aria-hidden="true"></span>${words}</span>` : '';
}

// The words of a task in a list: a tap opens its options, and another one closes them.
const titleButton = (row) => `<button class="title" data-act="toggle" data-near data-id="${esc(row.id)}" aria-expanded="${ui.open.has(row.id)}">${inline(row.content)}</button>`;
// The mark beside them does the same and nothing else: a first tap on a row never finishes the task. For a reader and
// the Tab key the words are that button already, so the mark is hidden from both.
const openMark = (row) => `<button class="opens" data-act="toggle" data-near data-id="${esc(row.id)}" tabindex="-1" aria-hidden="true"></button>`;

// finish: with Done as the first choice. The first row on Now has that button in the row itself.
function detail(row, { finish = true } = {}) {
  const kids = row.children.map((id) => model.rows.get(id)).filter(Boolean);
  const plan = row.handed === 'plan' ? planLink(row) : '';
  return `
    <div class="detail">
      ${row.description ? `<p class="desc">${block(row.description)}</p>` : ''}
      ${row.recurring ? `<p class="fine">Repeats ${esc(row.dueString)}.</p>` : ''}
      ${row.step && !kids.length ? `<p class="start-with">Start with: ${esc(row.step)} <button class="link" data-act="sheet-step" data-id="${esc(row.id)}" aria-label="Change the first step">Change</button></p>` : ''}
      ${kids.length ? `<ul class="kids">${kids.map((k) => `<li data-row="${esc(k.id)}"><button class="check small" data-act="done" data-id="${esc(k.id)}" aria-label="Finish ${esc(k.content)}"></button><span>${inline(k.content)}</span>${handedTag(k)}${k.handed || k.handedLink ? `<button class="link" data-act="take-back" data-near data-id="${esc(k.id)}" aria-label="Take ${esc(k.content)} back from Claude">Take it back</button>` : ''}</li>`).join('')}</ul>` : ''}
      <div class="choices">
        ${finish ? `<button class="primary" data-act="done" data-near data-own data-id="${esc(row.id)}" aria-label="Done: ${esc(row.content)}">Done</button>` : ''}
        ${row.day !== model.today ? `<button data-act="move" data-id="${esc(row.id)}" data-days="0">Today</button>` : ''}
        <button data-act="move" data-id="${esc(row.id)}" data-days="1">Tomorrow</button>
        <button data-act="move" data-id="${esc(row.id)}" data-days="7">Next week</button>
        <button data-act="sheet-later" data-id="${esc(row.id)}">Other</button>
      </div>
      <div class="choices quiet">
        ${row.thought ? `<button data-act="make-task" data-id="${esc(row.id)}">Make it a task for today</button>` : ''}
        ${pickupOn() && canHand(row, model.rows) ? `<button data-act="hand" data-near data-id="${esc(row.id)}"><span class="claude-mark" aria-hidden="true"></span>Claude, do this</button>` : ''}
        ${canPass(row, model.rows) ? `<button data-act="pass" data-near data-id="${esc(row.id)}">Pass it to someone</button>` : ''}
        ${row.waiting && !row.waitingGuessed ? `<button data-act="not-waiting" data-id="${esc(row.id)}">Stop waiting</button>` : `<button data-act="waiting" data-id="${esc(row.id)}">Waiting on someone</button>`}
        <button data-act="deep" data-id="${esc(row.id)}" data-on="${row.labels.includes(LABEL.deep) ? '0' : '1'}">${row.labels.includes(LABEL.deep) ? 'Not deep work' : 'Needs a block of time'}</button>
        <button data-act="sheet-area" data-id="${esc(row.id)}">${row.area === 'work' ? 'Work' : 'Personal'}</button>
        ${row.bundle ? `<button data-act="unbundle" data-id="${esc(row.id)}">Not part of ${esc(row.bundle.name)}</button>` : ''}
        <button data-act="drop" data-id="${esc(row.id)}">${row.recurring ? 'Skip this time' : 'Drop'}</button>
        ${plan ? `<a href="${esc(plan)}" target="_blank" rel="noopener">Open Claude’s plan</a>` : ''}
        ${row.handed || row.handedLink ? `<button data-act="take-back" data-near data-id="${esc(row.id)}">Take it back from Claude</button>` : ''}
      </div>
    </div>`;
}

function taskRow(row, { reason = true, showDay = false, number = null, lead = false } = {}) {
  const open = ui.open.has(row.id);
  return `
    <li class="task${lead ? ' lead' : ''}${open ? ' is-open' : ''}" data-row="${esc(row.id)}">
      <div class="task-line">
        ${number ? `<span class="rank" aria-hidden="true">${number}</span>` : ''}
        ${openMark(row)}
        <div class="task-body">
          ${titleButton(row)}
          ${reason ? `<p class="reason${row.why ? ' from-claude' : ''}">${esc(row.reason)}</p>` : ''}
          <p class="meta">${areaTag(row, model.mode)}${metaBits(row, { showDay })}${bundleTag(row)}${handedTag(row)}</p>
          ${claudeLine(row)}
          ${lead ? `<div class="lead-actions"><button class="primary" data-act="done" data-near data-id="${esc(row.id)}">Done</button><button data-act="sheet-later" data-id="${esc(row.id)}">Not now</button></div>` : ''}
        </div>
      </div>
      ${open ? detail(row, { finish: !lead }) : ''}
      ${mates(row, (m) => taskRow(m))}
    </li>`;
}

// Opens or closes the options of a task. The row that was tapped stays where it is on the screen. The page would move
// it in two cases: in the Ledger the same task can stand higher up as well and opens there too, and a page that gets
// shorter than where it is scrolled to is pulled down by the browser.
function toggleRow(el, id, byKey) {
  const all = () => [...document.querySelectorAll(`[data-row="${CSS.escape(id)}"]`)];
  const which = all().indexOf(el.closest('[data-row]'));
  const top = all()[which].getBoundingClientRect().top;
  if (ui.open.has(id)) ui.open.delete(id);
  else ui.open.add(id);
  render();
  const row = all()[which];
  if (!row) return;
  const off = () => row.getBoundingClientRect().top - top;
  if (off()) window.scrollBy(0, off());
  if (off() >= 1) {
    $('#app').style.paddingBottom = `${Math.ceil(off())}px`; // until the page is drawn again
    window.scrollBy(0, off());
  }
  if ($('.lead .title')) $('.lead .title').style.animation = 'none'; // it has come in already
  // On a keyboard the next Tab goes on from here, into the options.
  if (byKey) row.querySelector('.title').focus({ preventScroll: true });
}

// ---------- views ----------

// What moved during some days away. It is worked out when it is shown, so it never speaks of what has been dealt with
// since. It is there until it is looked at, or until the day is over.
const AWAY = 'keel.away';
function awayFacts() {
  const a = local.get(AWAY, null);
  if (!a || dayString(new Date(a.to)) !== model.today) return null;
  const w = reentry(model.rows, a.from, model.today, new Date(a.to));
  if (!w) return null;
  w.added = w.added.filter((r) => r.addedAt <= a.to);
  return w.carried.length || w.added.length || w.deadlines.length || w.nudges.length ? w : null;
}

function viewNow() {
  const { rows, mode, today } = model;
  const now = selectNow(rows, mode);
  const waiting = selectWaiting(rows, mode, today);
  const nudges = waiting.filter((w) => w.nudgeDue);
  const unclear = selectUnclear(rows);
  const carried = selectCarried(rows, mode);
  const thoughts = selectThoughts(rows, mode, today).due;
  const burstPool = unfold([...now.top, ...now.rest]).filter((r) => !r.deep);
  const burstMinutes = burstPool.reduce((sum, r) => sum + (r.minutes || settings.burstMinutes), 0);
  const finished = doneToday();

  // One thing, or all of today. It starts with one, so opening this page never puts a pile in front of anyone.
  let first = cardHtml();
  if (!first) {
    const next = selectAhead(rows, mode, today)[0];
    const say = now.top.length ? 'The rest of today is below.' : next ? `Next up is ${esc(relativeDay(next.rows[0].day, today))}: ${inline(next.rows[0].content)}` : 'Add something below when it comes to mind.';
    first = `<div class="clear">
        <h2>Nothing needs you right now.</h2>
        <p>${say}</p>
      </div>`;
  }
  const top = now.top.length ? `<ol class="top">${now.top.map((r, i) => taskRow(r, { number: i + 1, lead: i === 0 })).join('')}</ol>` : '';

  const deepPart = now.deep.length
    ? `<section class="strip">
        <h3>Deep work today</h3>
        <ul class="plain">${now.deep.map((r) => deepRow(r)).join('')}</ul>
      </section>`
    : '';

  const lines = [];
  if (nudges.length) {
    lines.push(`<button class="line" data-act="view" data-view="waiting"><strong>${plural(nudges.length, 'reply', 'replies')} to check on</strong><span>${esc(nudges.map((n) => waitsOn(n) || n.content).slice(0, 3).join(', '))}</span></button>`);
  } else if (waiting.length) {
    lines.push(`<button class="line" data-act="view" data-view="waiting"><strong>Waiting on ${plural(waiting.length, 'reply', 'replies')}</strong><span>Next check ${esc(relativeDay(waiting[0].day, today))}</span></button>`);
  }
  if (carried.length >= 3) {
    lines.push(`<button class="line" data-act="sweep" data-kind="carried"><strong>${plural(carried.length, 'task')} carried over</strong><span>Sort them in about ${Math.max(1, Math.round(carried.length / 4))} min</span></button>`);
  }
  if (unclear.length) {
    lines.push(`<button class="line" data-act="sweep" data-kind="unclear"><strong>${plural(unclear.length, 'note')} with no date</strong><span>Give each a day so it comes back</span></button>`);
  }

  if (thoughts.length) {
    lines.push(`<button class="line" data-act="sweep" data-kind="thoughts"><strong>${plural(thoughts.length, 'thought')} to look at again</strong><span>${esc(clipped(thoughts[0].content, 60))}</span></button>`);
  }

  const restPart = now.rest.length
    ? `<section class="rest">
        <button class="disclose" data-act="rest" aria-expanded="${ui.restOpen}">${ui.restOpen ? 'Hide' : 'Show'} ${plural(unfold(now.rest).length, 'more task')} for today</button>
        ${ui.restOpen ? `<ul class="plain">${now.rest.map((r) => taskRow(r)).join('')}</ul>` : ''}
      </section>`
    : '';

  const burstPart = burstPool.length >= 2
    ? `<button class="burst-start" data-act="burst"><strong>Start a burst</strong><span>${plural(burstPool.length, 'task')} one at a time, about ${formatMinutes(burstMinutes)}</span></button>`
    : '';

  const more = [top, deepPart, lines.length ? `<section class="lines">${lines.join('')}</section>` : '', restPart, burstPart].filter(Boolean).join('');
  const open = Boolean(ui.allOpen && more);
  const away = awayFacts();
  return `
    <header class="day">
      <h1>${esc(longDate(today))}</h1>
      ${finished ? `<p class="tally">${plural(finished, 'thing')} done today</p>` : ''}
    </header>
    ${open && top ? '' : `<section class="next" aria-label="Do this next" aria-live="polite">${first}</section>`}
    ${away ? `<button class="line is-ask" data-act="away"><strong>Away ${plural(away.daysAway, 'day')}</strong><span>See what moved</span></button>` : ''}
    ${questionLine(sorter.questions)}
    ${changesHtml(sorter.changes)}
    ${more ? `<section class="all">
        <button class="disclose" data-act="all" aria-expanded="${open}">${open ? 'Show one thing' : 'Show everything for today'}</button>
        ${open ? more : ''}
      </section>` : ''}`;
}

function deepRow(r) {
  const blocked = r.day === model.today && r.time;
  return `
    <li class="task deep-row${ui.open.has(r.id) ? ' is-open' : ''}" data-row="${esc(r.id)}">
      <div class="task-line">
        ${openMark(r)}
        <div class="task-body">
          ${titleButton(r)}
          <p class="meta">${areaTag(r, model.mode)}<span>${r.minutes ? formatMinutes(r.minutes) : 'No length set'}</span>${blocked ? `<span>Blocked at ${r.time}</span>` : r.day > model.today ? `<span>${esc(relativeDay(r.day, model.today))}${r.time ? ` ${r.time}` : ''}</span>` : r.rolled ? `<span>Carried from ${esc(relativeDay(r.day, model.today))}</span>` : ''}${r.deadline ? `<span class="deadline">Deadline ${esc(relativeDay(r.deadline, model.today))}</span>` : ''}${bundleTag(r)}${handedTag(r)}</p>
          ${claudeLine(r)}
        </div>
        <button class="block-btn" data-act="sheet-block" data-id="${esc(r.id)}">${blocked ? 'Change' : 'Block time'}</button>
      </div>
      ${ui.open.has(r.id) ? detail(r) : ''}
      ${mates(r, (m) => taskRow(m))}
    </li>`;
}

function viewWaiting() {
  const list = selectWaiting(model.rows, model.mode, model.today);
  if (!list.length) {
    return `<header class="day"><h1>Waiting</h1></header>
      <div class="clear"><h2>You are not waiting on anyone.</h2><p>When you send something and need an answer, open the task and choose “Waiting on someone”. It will come back on the day you should check.</p></div>`;
  }
  const item = (r) => {
    const who = waitsOn(r);
    const since = waitsSince(r);
    return `
      <li class="task wait${ui.open.has(r.id) ? ' is-open' : ''}" data-row="${esc(r.id)}">
        <div class="task-line">
          <div class="task-body">
            ${who ? `<p class="who">${esc(who.charAt(0).toUpperCase() + who.slice(1))}</p>` : ''}
            ${titleButton(r)}
            <p class="meta">${areaTag(r, model.mode)}${since ? `<span>Since ${esc(since)}</span>` : ''}<span>${r.nudgeDue ? 'Check today' : `Check ${esc(relativeDay(r.day, model.today))}`}</span>${handedTag(r)}</p>
            <div class="choices">
              <button data-act="done" data-id="${esc(r.id)}">They replied</button>
              <button data-act="nudged" data-id="${esc(r.id)}">I nudged them</button>
              <button data-act="sheet-later" data-id="${esc(r.id)}">Check later</button>
              ${r.waitingGuessed ? `<button data-act="confirm-waiting" data-id="${esc(r.id)}">Keep in Waiting</button>` : ''}
            </div>
          </div>
        </div>
        ${ui.open.has(r.id) ? detail(r) : ''}
      </li>`;
  };
  const due = list.filter((r) => r.nudgeDue);
  const later = list.filter((r) => !r.nudgeDue);
  return `
    <header class="day"><h1>Waiting</h1><p class="tally">${plural(list.length, 'reply', 'replies')} you are waiting on</p></header>
    ${due.length ? `<section><h3>Check today</h3><ul class="plain">${due.map(item).join('')}</ul></section>` : ''}
    ${later.length ? `<section><h3>Not yet</h3><ul class="plain">${later.map(item).join('')}</ul></section>` : ''}`;
}

function viewDeep() {
  const d = selectDeep(model.rows, model.mode, model.today);
  const total = [...d.needsBlock, ...d.blockedToday, ...d.later].length;
  if (!total) {
    return `<header class="day"><h1>Deep work</h1></header>
      <div class="clear"><h2>No deep work on the list.</h2><p>Work that needs a block of time lives here, apart from quick tasks. Open any task and choose “Needs a block of time”, or give it a length of ${settings.deepMinutes} minutes or more.</p></div>`;
  }
  const mins = [...d.needsBlock, ...d.blockedToday].reduce((s, r) => s + r.minutes, 0);
  return `
    <header class="day"><h1>Deep work</h1>${mins ? `<p class="tally">${formatMinutes(mins)} wanted today</p>` : ''}</header>
    ${d.needsBlock.length ? `<section><h3>Needs a block</h3><ul class="plain">${d.needsBlock.map(deepRow).join('')}</ul></section>` : ''}
    ${d.blockedToday.length ? `<section><h3>Blocked today</h3><ul class="plain">${d.blockedToday.map(deepRow).join('')}</ul></section>` : ''}
    ${d.later.length ? `<section><h3>Coming up</h3><ul class="plain">${d.later.map(deepRow).join('')}</ul></section>` : ''}`;
}

function viewAhead() {
  const groups = selectAhead(model.rows, model.mode, model.today);
  const thoughts = selectThoughts(model.rows, model.mode, model.today).resting;
  if (!groups.length && !thoughts.length) {
    return `<header class="day"><h1>Ahead</h1></header><div class="clear"><h2>Nothing is scheduled ahead.</h2><p>Tasks with a future date wait here and move to Now on their day.</p></div>`;
  }
  return `
    <header class="day"><h1>Ahead</h1><p class="tally">These come to Now on their day. Home may offer one a little sooner.</p></header>
    ${groups.map((g) => `<section><h3>${g.label}</h3><ul class="plain ahead">${g.rows.map((r) => aheadRow(r)).join('')}</ul></section>`).join('')}
    ${thoughts.length ? `<section class="thoughts"><h3>Thoughts kept for later</h3><ul class="plain ahead">${thoughts.map((r) => aheadRow(r)).join('')}</ul></section>` : ''}`;
}

function aheadRow(r) {
  return `
    <li class="task${ui.open.has(r.id) ? ' is-open' : ''}" data-row="${esc(r.id)}">
      <div class="task-line">
        <span class="when">${esc(diffDays(r.day, model.today) <= 7 ? weekdayName(r.day).slice(0, 3) : shortDate(r.day))}</span>
        <div class="task-body">
          ${titleButton(r)}
          <p class="meta">${areaTag(r, model.mode)}${r.deep ? '<span>Deep work</span>' : ''}${metaBits(r)}${bundleTag(r)}${handedTag(r)}</p>
        </div>
      </div>
      ${ui.open.has(r.id) ? detail(r) : ''}
      ${mates(r, aheadRow)}
    </li>`;
}

function timeAgo(iso) {
  if (!iso) return 'never';
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 1440) return `${Math.round(mins / 60)} h ago`;
  return `${Math.round(mins / 1440)} days ago`;
}

// Tasks that Claude has not placed yet. Home never speaks of it, so this is where to see that it is stuck, and why.
function unplacedHtml() {
  const { count, problem, given } = sorter.unplaced;
  if (!count || store.isDemo) return '';
  const say = !assistant.hasKey
    ? 'Claude is not connected on this device, so it cannot give them a first step or put them in order. Until then the order is a guess.'
    : problem
    ? `The last try did not work. ${esc(problem)}`
    : given
    ? `Claude could not place ${given === count ? 'them' : `${given} of them`} after several tries.`
    : 'Claude works through them while the app is open.';
  const button = !assistant.hasKey ? '<button data-act="claude-connect">Connect Claude</button>' : problem || given ? '<button data-act="place-again">Try again now</button>' : '';
  return `<section id="unplaced"><h3>Not sorted by Claude yet</h3>
      <p>${plural(count, 'task')}. ${say}</p>
      ${button ? `<div class="choices">${button}</div>` : ''}</section>`;
}

function viewLedger() {
  const a = model.audit;
  const unclear = selectUnclear(model.rows);
  const carried = selectCarried(model.rows);
  const q = ui.search.trim().toLowerCase();
  const found = q
    ? [...model.rows.values()].filter((r) => `${r.content} ${r.description}`.toLowerCase().includes(q)).slice(0, 30)
    : [];
  const { lastSyncAt, saved } = store.meta;

  const statement = store.trouble && !lastSyncAt
    ? '<p class="statement">Your tasks have not been loaded yet.</p>'
    : a.ok
    ? `<p class="statement"><span class="big">${a.total}</span> open ${a.total === 1 ? 'task' : 'tasks'} ${store.trouble ? 'in the copy saved on this device' : store.isDemo ? 'in the samples' : 'in your sheet'}. ${a.total === 1 ? 'It has' : `All ${a.total} have`} a place here.</p>`
    : `<p class="statement warn"><span class="big">${a.homeless.length}</span> of ${a.total} tasks have no place on a screen. They are listed below so nothing is lost.</p>
       <ul class="plain">${a.homeless.map((r) => `<li>${inline(r.content)}</li>`).join('')}</ul>`;

  return `
    <header class="day"><h1>Ledger</h1><p class="tally">Proof that nothing is lost.</p></header>
    ${troubleHtml()}
    <section class="ledger-top">
      ${statement}
      <table class="sums">
        <tbody>
          <tr><th scope="row"><button data-act="view" data-view="now">Due now</button></th><td>${a.counts.now}</td></tr>
          <tr><th scope="row"><button data-act="view" data-view="waiting">Waiting on someone</button></th><td>${a.counts.waiting}</td></tr>
          <tr><th scope="row"><button data-act="view" data-view="ahead">Scheduled ahead</button></th><td>${a.counts.ahead}</td></tr>
          <tr><th scope="row">No date yet</th><td>${a.counts.unclear}</td></tr>
        </tbody>
        <tfoot><tr><th scope="row">Total</th><td>${a.total}</td></tr></tfoot>
      </table>
      <p class="fine">${a.perArea.work} work, ${a.perArea.personal} personal. Items inside a task are counted with it.</p>
      <p class="fine">${lastSyncAt ? `Sheet checked ${esc(timeAgo(lastSyncAt))}: ${saved} open there.` : 'Sheet not checked yet.'}
        <button class="link" data-act="recount">Check again now</button></p>
    </section>

    ${store.outboxCount ? `<section><h3>Waiting to send</h3><p>${plural(store.outboxCount, 'change')} saved on this device and not yet in the sheet. ${store.trouble && store.trouble.state === 'offline' ? 'They send when the connection returns.' : ''}</p></section>` : ''}

    ${store.inbox.problem ? `<section id="inbox"><h3>Thoughts from your phone</h3><p>${store.inbox.waiting ? `${plural(store.inbox.waiting, 'thought')} from the brain dump page ${store.inbox.waiting === 1 ? 'is' : 'are'} not on your list yet` : 'The app could not look for new ones from the brain dump page'}. ${esc(store.inbox.problem.replace(/\.$/, ''))}. Nothing is lost: they stay in the folder ${esc(INBOX)} of your repository, and the app tries again once a minute.</p></section>` : ''}

    ${unplacedHtml()}

    ${carried.length ? `<section><h3>Carried over</h3>
      <p>${plural(carried.length, 'task')} passed ${carried.length === 1 ? 'its' : 'their'} date and moved forward. The longest has waited ${plural(carried[0].rolled, 'day')}.</p>
      <div class="choices"><button data-act="sweep" data-kind="carried">Sort them one by one</button></div></section>` : ''}

    ${unclear.length ? `<section><h3>No date yet</h3>
      <ul class="plain">${unclear.map((r) => taskRow(r, { reason: false })).join('')}</ul>
      <div class="choices"><button data-act="sweep" data-kind="unclear">Give each a day</button></div></section>` : ''}

    ${a.guessedArea ? `<section><h3>Sorted by guess</h3>
      <p>${plural(a.guessedArea, 'task')} had no work or personal tag, so the app guessed.</p>
      <div class="choices"><button data-act="sweep" data-kind="area">Confirm them one by one</button></div></section>` : ''}

    ${a.oldest.length ? `<section><h3>Longest untouched</h3>
      <ul class="plain">${a.oldest.map((r) => `<li class="task" data-row="${esc(r.id)}"><div class="task-line"><span class="when">${esc(shortDate(dayString(new Date(r.updatedAt))))}</span><div class="task-body">${titleButton(r)}<p class="meta"><span>${esc(dayMeaning(r, model.today))}</span></p></div></div>${ui.open.has(r.id) ? detail(r) : ''}</li>`).join('')}</ul></section>` : ''}

    <section><h3>Find anything</h3>
      <div class="with-say"><input class="field" type="search" id="search" data-hold placeholder="Search every open task" value="${esc(ui.search)}" autocomplete="off">${talkButton('search', 'search')}</div>
      ${q ? `<ul class="plain">${found.length ? found.map((r) => taskRow(r, { reason: false, showDay: true })).join('') : '<li class="fine">No open task matches.</li>'}</ul>` : ''}
    </section>

    <section><h3>Recent activity</h3>
      <ul class="plain log">${store.log.slice(0, 8).map((l) => `<li><span class="when">${esc(timeAgo(l.at))}</span><span>${esc(l.text)}</span></li>`).join('') || '<li class="fine">Nothing yet.</li>'}</ul>
    </section>

    ${askingHtml()}

    <section><h3>Settings</h3>
      <form id="settings-form" class="settings">
        <label>Work hours start<input class="field" type="time" name="workStart" value="${esc(settings.workStart)}"></label>
        <label>Work hours end<input class="field" type="time" name="workEnd" value="${esc(settings.workEnd)}"></label>
        <div class="wide"><label for="personal-words">Extra words that mean personal, separated by commas</label><div class="with-say"><input class="field" id="personal-words" data-hold data-add type="text" name="personalWords" value="${esc(settings.personalWords)}" placeholder="a bank name, a family name">${talkButton('personal-words', 'personal words')}</div></div>
        <button class="primary" type="submit">Save settings</button>
      </form>
      ${savedHtml()}
      ${claudeBoxHtml()}
      ${pickupBoxHtml()}
      ${peopleBoxHtml()}
      ${memoryHtml()}
      ${todoistHtml()}
      <div class="choices quiet">
        <button data-act="welcome-preview">Show the welcome-back screen</button>
        <button data-act="signout">${store.isDemo ? 'Leave sample tasks' : 'Disconnect this device'}</button>
      </div>
    </section>`;
}

// Shown at the top of the Ledger when the link to the sheet is broken: what happened, what is safe,
// and the one thing to do about it.
function troubleHtml() {
  const t = store.trouble;
  if (!t || t.state === 'offline') return '';
  const n = store.outboxCount;
  const kept = n ? `${plural(n, 'change')} made here ${n === 1 ? 'is' : 'are'} saved on this device and will be sent.` : 'Nothing on this device is removed.';
  const since = store.meta.lastSyncAt ? `so this screen shows the copy saved ${esc(timeAgo(store.meta.lastSyncAt))}` : 'so nothing has been loaded on this device yet';
  const off = ui.rekeyBusy ? ' disabled' : '';
  const detail = t.message ? `<p class="fine" id="trouble-detail">${esc(t.message.replace(/\.$/, ''))}.</p>` : '';
  if (t.state === 'auth') {
    return `
    <section class="trouble">
      <h3>GitHub token stopped working</h3>
      <p>The token on this device no longer opens your sheet, ${since}. Paste a new one to carry on. ${kept}</p>
      ${detail}
      <form id="rekey-form" class="settings">
        <label class="wide">New GitHub access token<input class="field" type="password" name="token" autocomplete="off" spellcheck="false" placeholder="github_pat_…" required${ui.rekeyError ? ' aria-invalid="true" aria-describedby="rekey-error"' : ''}${off}></label>
        <button class="primary" type="submit"${off}>${ui.rekeyBusy ? 'Checking…' : 'Use this token'}</button>
      </form>
      ${ui.rekeyError ? `<p class="fine warn-text" id="rekey-error">${esc(ui.rekeyError)}</p>` : ''}
      ${tokenHelp()}
    </section>`;
  }
  if (store.todoist && store.todoist.problem && !store.meta.lastSyncAt) {
    return `
    <section class="trouble">
      <h3>Your tasks are not copied yet</h3>
      <p>They are safe in Todoist, but this device could not read them there. ${n ? kept : ''}</p>
      ${detail}
      <div class="choices"><button data-act="recount">Try again</button><button data-act="todoist-off">Go on without them</button></div>
      ${todoistForm('Todoist API token, if the old one stopped working')}
    </section>`;
  }
  return `
    <section class="trouble">
      <h3>Sync problem</h3>
      <p>The last sync did not finish, ${since}. ${kept}</p>
      ${detail}
      <div class="choices"><button data-act="sync-retry">Try again</button></div>
    </section>`;
}

const tokenHelp = () => `<p class="fine"><a class="link" href="${esc(TOKEN_URL)}" target="_blank" rel="noopener">Create a token on GitHub</a>. Under Repository access choose “Only select repositories” and pick <span class="nb">${esc(DEFAULT_REPO)}</span>.</p>`;

// Where everything is kept, and whether the settings are in step.
function savedHtml() {
  if (store.isDemo) return '';
  const st = sync.status;
  const line =
    st.state === 'syncing' ? 'Settings are syncing…'
    : st.message ? st.message
    : `Settings are saved there too${st.last ? `, checked ${timeAgo(new Date(st.last).toISOString())}` : ''}.`;
  return `
    <div class="syncbox">
      <h4>Where it is all saved</h4>
      <p class="fine">In your private GitHub repository ${esc(store.repo)}, as a table with one row for each task. Every change is kept there, so an older version can always be brought back.</p>
      <p class="fine${st.state === 'error' || st.state === 'auth' ? ' warn-text' : ''}" id="sync-line">${esc(line)}${st.pending && st.state !== 'syncing' ? ' One change is waiting to upload.' : ''}</p>
      <div class="choices quiet">
        <a href="${esc(store.sheetUrl)}" target="_blank" rel="noopener">Open the sheet</a>
        <button data-act="sync-now">Sync now</button>
      </div>
    </div>`;
}

const todoistForm = (label) => `
      <form id="todoist-form" class="settings">
        <label class="wide">${label}<input class="field" type="password" name="key" autocomplete="off" spellcheck="false" placeholder="Paste the token here" required></label>
        <button type="submit">Copy my tasks</button>
      </form>
      ${ui.todoistError ? `<p class="fine warn-text" id="todoist-error">${esc(ui.todoistError)}</p>` : ''}
      <p class="fine">In Todoist open Settings, then Integrations, then Developer, and copy the API token.</p>`;

// The way out of Todoist: tasks are copied from there, and nothing is ever written to it.
function todoistHtml() {
  if (store.isDemo) return '';
  const td = store.todoist;
  if (!td) {
    return `
    <details class="syncbox" id="todoist-box"${ui.todoistError ? ' open' : ''}>
      <summary>Copy tasks from Todoist</summary>
      <p class="fine">Open tasks that are not here yet are copied over. Nothing in Todoist changes.</p>
      ${todoistForm('Todoist API token')}
    </details>`;
  }
  return `
    <div class="syncbox" id="todoist-box">
      <h4>Todoist</h4>
      <p class="fine">Your tasks live here now. A new task that still lands in Todoist is copied over within a few minutes. Nothing is ever written to Todoist.</p>
      ${td.problem ? `<p class="fine warn-text">The last look did not work: ${esc(td.problem)}.</p>` : ''}
      <div class="choices quiet"><button data-act="todoist-off">Stop checking Todoist</button></div>
    </div>`;
}

// ---------- Tell Claude: type or say a change, approve it, done ----------

const Speech = window.SpeechRecognition || window.webkitSpeechRecognition || null;
let hearing = null; // the speech recogniser while it listens
let talk = { done: false, base: '' }; // one stretch of talking
const LIST = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/></svg>';
const MIC = '<svg class="mic" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
// Points the way the finger goes, not to where something lies. Turned round for the other way.
const SWIPE = '<svg viewBox="0 0 20 10" width="20" height="10" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1 5h18M15.5 1.5 19 5l-3.5 3.5"/></svg>';

function timeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

const taskNow = (id) => store.item(id);

function openClaude(text = '', { setup = false, from = null } = {}) {
  if (!store.signedIn || ui.burst || ui.sweep || ui.welcome || ui.claude) return;
  stopHearing();
  ui.sheet = null;
  ui.ask = null;
  ui.fix = null;
  // From Home it opens only to take a key. Once that is in, sorting starts and the sheet closes.
  // `from` is the thought on Home that asked for a change. It stays on the list until the change is approved.
  ui.claude = { from, forSorting: setup, phase: assistant.hasKey && !setup ? 'ask' : 'setup', draft: String(text || '').trim(), said: '', say: '', steps: [], off: new Set(), error: '', listening: false, chat: null, stop: null };
  render();
  if (ui.claude.draft && assistant.hasKey) askClaude(ui.claude.draft);
  else focusClaude();
}

function closeClaude() {
  const c = ui.claude;
  if (!c) return;
  ui.claude = null;
  if (c.stop) c.stop.abort();
  stopHearing();
  render();
}

// Put the cursor where the next step is. On a touch screen the text box is left alone, so the
// keyboard does not cover the Talk button.
function focusClaude() {
  const c = ui.claude;
  if (!c) return;
  const touch = coarse();
  const el = c.phase === 'setup' ? $('#claude-key') : c.phase === 'plan' ? $('#claude-apply') : c.phase === 'ask' && !touch ? $('#claude-text') : null;
  if (el && !(touch && c.phase === 'setup')) el.focus();
}

function askClaude(words) {
  const c = ui.claude;
  const said = String(words || '').trim();
  if (!c || !said || c.phase === 'busy') return;
  stopHearing();
  if (!c.chat) {
    compute();
    const leftover = c.from && sorter.leftover(c.from.entry);
    const rows = leftover ? new Map([...model.rows].filter(([id]) => id !== leftover.id)) : model.rows;
    c.chat = assistant.start({ rows, item: taskNow, today: model.today, now: new Date(), settings, zone: timeZone() });
  }
  Object.assign(c, { phase: 'busy', said, draft: '', error: '', steps: [], off: new Set(), stop: new AbortController() });
  render();
  c.chat.send(said, { signal: c.stop.signal })
    .then((res) => {
      if (ui.claude !== c) return;
      c.say = res.say;
      c.steps = res.kind === 'plan' ? res.steps : [];
      c.phase = res.kind === 'plan' ? 'plan' : 'ask';
    })
    .catch((err) => {
      if (ui.claude !== c) return;
      // The words go back in the box, so one tap sends them again.
      c.draft = said;
      c.phase = err.code === 'auth' || err.code === 'nokey' ? 'setup' : 'ask';
      c.error = err.code === 'stopped' ? '' : err.message;
    })
    .finally(() => {
      if (ui.claude !== c) return;
      c.stop = null;
      render();
      focusClaude();
    });
}

// Make the approved changes. Each goes through the same outbox as a change made by hand.
function applyClaude() {
  const c = ui.claude;
  if (!c || c.phase !== 'plan') return;
  const undo = [];
  c.steps.forEach((s, i) => {
    if (!s.ok || c.off.has(i)) return;
    if (s.kind === 'add') {
      const id = store.add(s.add);
      undo.push(() => {
        // Nothing is ever deleted: an added task that is undone is dropped, and stays in the history.
        const added = taskNow(id);
        if (!added) return;
        store.update(added.id, { labels: [...new Set([...(added.labels || []), LABEL.dropped])] }, `Undo adding "${added.content}"`);
        store.close(added.id, `Undo adding "${added.content}"`);
      });
      return;
    }
    const item = taskNow(s.id);
    if (!item) return;
    const id = item.id;
    if (s.kind === 'edit') {
      const { args, before } = resolveEdit(item, s);
      const waits = (labels) => (labels || []).includes(LABEL.waiting);
      const anew = waits(args.labels) && !waits(item.labels);
      store.update(id, args, `Change "${item.content}" with Claude`);
      undo.push(() => store.update(id, before, `Undo the change to "${item.content}"`));
      if (anew) undo.push(noName(id));
    } else if (s.kind === 'finish') {
      const snap = store.close(id);
      if (!snap) return;
      bump('done');
      undo.push(() => store.restore(snap));
    } else if (s.kind === 'drop') {
      const snap = store.snapshot(id);
      if (!(item.due && item.due.is_recurring)) store.update(id, { labels: [...new Set([...(item.labels || []), LABEL.dropped])] }, `Drop "${item.content}"`);
      if (!store.close(id, `Drop "${item.content}"`)) return;
      undo.push(() => store.restore(snap));
    }
  });
  ui.claude = null;
  const made = undo.length;
  if (made && c.from) {
    const back = sorter.settle(c.from.entry, c.from.line);
    if (back) undo.push(back);
  }
  render();
  if (made) toast(`${plural(made, 'change')} made.`, () => undo.reverse().forEach((fn) => fn()));
  else toast('Nothing was changed.');
}

function stopHearing() {
  const rec = hearing;
  hearing = null;
  ui.talking = false;
  ui.talkIn = '';
  if (ui.claude) ui.claude.listening = false;
  if (!rec) return;
  try {
    rec.abort();
  } catch {
    /* already stopped */
  }
}

const MIC_PROBLEMS = {
  'not-allowed': 'The microphone is blocked for this site. Allow it in the browser’s site settings, or use the microphone on your keyboard.',
  'service-not-allowed': 'Voice is not available in this browser. Use the microphone on your keyboard.',
  'audio-capture': 'No microphone was found. You can still type.',
  network: 'Voice needs a connection. You can still type.',
  'no-speech': 'Nothing was heard. Tap and try again.',
};

// Listen once. What was heard goes into the box and is sent as soon as the person stops talking.
function hear() {
  const c = ui.claude;
  if (!c || !Speech || c.phase !== 'ask') return;
  if (hearing) {
    hearing.stop(); // a second tap ends the listening and sends what was heard
    return;
  }
  const rec = new Speech();
  const base = c.draft.trim();
  let heard = '';
  let problem = '';
  rec.lang = navigator.language || 'en-US';
  rec.interimResults = true;
  rec.continuous = false;
  rec.onresult = (e) => {
    let text = '';
    for (let i = 0; i < e.results.length; i += 1) text += e.results[i][0].transcript;
    heard = text.trim();
    c.draft = [base, heard].filter(Boolean).join(' ');
    const box = $('#claude-text');
    if (box) box.value = c.draft;
  };
  rec.onerror = (e) => {
    if (e.error !== 'aborted') problem = MIC_PROBLEMS[e.error] || 'Voice did not work this time. You can still type.';
  };
  rec.onend = () => {
    if (hearing !== rec) return; // stopped by closing the sheet or by sending
    hearing = null;
    if (ui.claude !== c) return;
    c.listening = false;
    if (heard && !problem) {
      askClaude(c.draft);
      return;
    }
    c.error = problem || MIC_PROBLEMS['no-speech'];
    render();
  };
  hearing = rec;
  c.listening = true;
  c.error = '';
  try {
    rec.start();
  } catch {
    hearing = null;
    c.listening = false;
    c.error = MIC_PROBLEMS['service-not-allowed'];
  }
  render();
}

const applyLabel = (n) => (n === 0 ? 'Nothing to do' : n === 1 ? 'Do it' : `Make ${n} changes`);

function claudeHtml() {
  const c = ui.claude;
  if (!c) return '';
  const error = c.error ? `<p class="fine warn-text" id="claude-error" role="alert">${esc(c.error)}</p>` : '';
  const said = c.said ? `<p class="claude-said">${esc(c.said)}</p>` : '';
  let body = '';
  if (c.phase === 'setup') {
    body = `
      <p class="sheet-title">${c.forSorting ? 'Claude reads each thought against your whole list and files it where it belongs. You can undo or correct anything it does.' : 'Type or say what to change. Claude turns it into task edits, and nothing changes until you say yes.'}</p>
      <form id="claude-key-form" class="stack">
        <label>Claude API key<input class="field" id="claude-key" type="password" name="key" autocomplete="off" spellcheck="false" placeholder="sk-ant-…" required></label>
        ${error}
        <button class="primary" type="submit">Save the key</button>
      </form>
      <p class="fine"><a class="link" href="${esc(KEY_URL)}" target="_blank" rel="noopener">Create an API key in the Claude Console</a>. It runs on Claude Sonnet and is billed to your Anthropic account, ${c.forSorting ? 'a few cents for each thought' : 'about a cent or two for each request'}.</p>
      <p class="fine">The key is stored on this device only. Each request sends your open tasks and what you typed or said to Anthropic, and nowhere else.</p>`;
  } else if (c.phase === 'busy') {
    body = `
      ${said}
      <p class="claude-wait" role="status"><span class="claude-mark"></span>Claude is reading your tasks…</p>
      <div class="claude-row"><button data-act="claude-stop">Stop</button></div>`;
  } else if (c.phase === 'plan') {
    const n = c.steps.filter((s, i) => s.ok && !c.off.has(i)).length;
    body = `
      ${said}
      ${c.say ? `<p class="claude-say">${block(c.say)}</p>` : ''}
      <ul class="plain claude-steps">
        ${c.steps.map((s, i) => (s.ok
          ? `<li><label class="claude-step"><input type="checkbox" data-step="${i}" ${c.off.has(i) ? '' : 'checked'}><span class="step-body"><span class="step-title">${s.kind === 'add' ? '<span class="step-new">New</span> ' : ''}${inline(s.title)}</span>${s.lines.map((l) => `<span class="step-line">${esc(l)}</span>`).join('')}</span></label></li>`
          : `<li class="claude-step is-skipped"><span class="step-body"><span class="step-title">${s.title ? inline(s.title) : 'One change'}</span><span class="step-line">Left out. ${esc(s.problem)}</span></span></li>`)).join('')}
      </ul>
      <div class="claude-row">
        <button data-act="claude-again">Rephrase</button>
        <button class="primary" id="claude-apply" data-act="claude-apply" ${n ? '' : 'disabled'}>${applyLabel(n)}</button>
      </div>`;
  } else {
    body = `
      ${c.say ? `${said}<p class="claude-say">${block(c.say)}</p>` : '<p class="sheet-title">Say what to change. You approve it before anything happens.</p>'}
      <form id="claude-form">
        <textarea class="field" id="claude-text" name="text" rows="3" placeholder="${c.say ? 'Type your answer' : 'For example: move the dentist call to Friday. I finished the budget.'}" aria-label="${c.say ? 'Your answer' : 'What should change'}" enterkeyhint="send" autocapitalize="sentences">${esc(c.draft)}</textarea>
        ${error}
        <div class="claude-row">
          ${Speech ? `<button type="button" class="talk${c.listening ? ' is-on' : ''}" data-act="claude-talk" aria-pressed="${c.listening}">${MIC}<span>${c.listening ? 'Listening. Tap to send.' : 'Talk'}</span></button>` : ''}
          <button class="primary" type="submit">Send</button>
        </div>
      </form>`;
  }
  return `<div class="scrim" data-act="claude-close"></div>
    <div class="sheet claude-sheet" role="dialog" aria-modal="true" aria-labelledby="claude-h">
      <div class="sheet-head"><h2 id="claude-h"><span class="claude-mark"></span>${c.forSorting ? 'Connect Claude' : 'Tell Claude'}</h2><button class="sheet-x" data-act="claude-close">Close</button></div>
      ${body}
    </div>`;
}

function claudeBoxHtml() {
  return assistant.hasKey
    ? `<div class="syncbox" id="claude-box">
        <h4>Tell Claude</h4>
        <p class="fine">On for this device. It sorts what you put down on Home. To change tasks, tap the diamond next to Add, then type or talk. It runs on Claude Sonnet through your Anthropic API key.</p>
        <div class="choices quiet"><button data-act="claude-open">Open it</button><a href="check.html">Check it with made-up sentences</a><button data-act="claude-forget">Remove the key from this device</button></div>
      </div>`
    : `<div class="syncbox" id="claude-box">
        <h4>Tell Claude</h4>
        <p class="fine">It sorts what you put down on Home, and changes tasks when you tell it to. It needs an Anthropic API key, which stays on this device.</p>
        <div class="choices"><button data-act="claude-open">Set it up</button></div>
      </div>`;
}

// ---------- Home: put it down, and it gets sorted ----------

// The pages, in the one order they have everywhere: in the tab row, and under a finger that swipes.
const PAGES = [['home', 'Home'], ['one', 'One step'], ['now', 'Now'], ['waiting', 'Waiting'], ['deep', 'Deep'], ['ahead', 'Ahead'], ['ledger', 'Ledger']];
const VIEWS = PAGES.map(([view]) => view);
// The screen is kept in the address, so Back goes back and a reload stays where it was.
const viewInAddress = () => (VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'home');
function go(view, { push = true } = {}) {
  if (view === ui.view) return;
  // Leaving Home: what it said about the last thought has been read.
  if (ui.view === 'home') {
    sorter.seen();
    stopHearing();
  }
  if (ui.view === 'one') {
    ui.sheet = null; // it is about the one thing, and goes with it. What it asked about rests already
    dropFive();
  }
  ui.card = null;
  dropTiny();
  if (view === 'home') ui.allOpen = false;
  if (ui.view === 'one' && view === 'home') freshHome(); // back from it, the page is as empty as when the app opens
  ui.view = view;
  ui.open.clear();
  if (push) history[history.state && history.state.spare ? 'replaceState' : 'pushState'](null, '', view === 'home' ? location.pathname : `#${view}`);
}

// "Get it moving" and the sheets behind it: "More ways", "Not today", the day sheet that "It's for another day" opens,
// and the two that take words. The task they are about, or null.
// It comes up in two ways. By a second "Not now" to the same step: that "Not now" took effect before the sheet came up
// (see actions.rest), so left by the phone's Back button, by putting the phone away or by a reload there is nothing
// more to do. The step rests, without another word about it. Or by "I'm stuck", which changes nothing until something
// is chosen.
// "Pass it to someone" has two more of these sheets, 'pass' and 'person'. They come up over a list as well, from the
// options of a task (list: true) or from the people in the Ledger (edit: the one being changed), with the same rules.
const MOVE_SHEETS = ['move', 'ways', 'nottoday', 'first', 'talk', 'pass', 'person'];
const moving = (sheet) => (sheet && (MOVE_SHEETS.includes(sheet.type) || sheet.why) ? sheet.id : null);
// A double tap is two taps within about half a second: phones and computers set that limit at 300 to 500 ms unless
// someone changes it. Each of these sheets comes up under the finger that has just tapped, so all of it takes no tap
// for twice the longest of those. Reading it takes longer than that.
const WHY_QUIET = 1000;
const justOpened = (sheet) => Boolean(sheet) && Date.now() - (sheet.at || 0) < (moving(sheet) ? WHY_QUIET : 400);
// What was chosen takes the place of "nothing chosen", which stood for it from the moment the sheet came up.
// Over a list there was no such question, and nothing is counted.
const answered = (how, sheet = ui.sheet) => sheet.fall && count({ [sheet.fall]: -1, [how]: 1 });
// Where a button or a row is on the screen. The next sheet comes up under the finger that tapped it: see coverSpot().
const spotOf = (el) => {
  const b = el.getBoundingClientRect();
  return { left: b.left, right: b.right, top: b.top, bottom: b.bottom };
};
// One of these sheets leads to the next: the same task, the same "Not now" behind it, and a quiet second of its own.
const nextSheet = (type, el, more = {}) => ({ ...ui.sheet, type, at: Date.now(), spot: spotOf(el), ...more });

// A choice that gets the step moving takes back the "Not now" that brought the sheet up: it does not rest after all.
// What was counted for the step stays, so the next "Not now" to it does not bring the sheet up again.
function unrest(sheet) {
  if (!sheet.rested) return;
  saveMemory({ ...sheet.before, skips: cardMemory().skips });
  count({ rested: -1 });
}
// The step the sheet is about is still the one on the page. It can have been rewritten or finished on another device
// while the sheet was open: what is chosen now was about the one before.
function stillThat(sheet) {
  compute(); // while words are being typed the page is not drawn, and what came in meanwhile is not read yet
  const row = model.rows.get(sheet.id);
  if (sheet.list) return Boolean(row) && row.content === sheet.step;
  return Boolean(row && ui.card && ui.card.id === row.id && stepOf(shownFace(row, model.rows, cardMemory())) === sheet.step);
}

// It is not, so what was chosen is taken as no choice. words: they had typed or said something, and that must not go
// without a word about it.
const GONE = 'That was finished on another device.';
function notThat(sheet, words = '') {
  closeMoving();
  if (!model.rows.has(sheet.id)) toast(GONE);
  else if (words) toast('That step has changed meanwhile. Your words were not used.');
}
// Handed over or taken back here, and when that is saved the list says that a session has written there before: what this
// tap asked for was not done, and the message must not say that it was. Once it is saved as asked for, the message is
// true, whatever a session writes there after that.
function hadAlready() {
  const { handed, back, saved } = ui.toast || {};
  const item = (handed || back) && !saved && store.item(handed || back);
  if (!item || item._pending) return;
  if (item.handed === (handed ? 'asked' : '')) {
    ui.toast.saved = true;
    return;
  }
  if (!item.handed || item.handed === 'asked') return;
  count(handed ? { handed: -1 } : { tookBack: -1 });
  toast(handed ? 'Claude had this already.' : 'Claude had started on this. It was not taken back.');
}

// Closed without a choice: Escape, a tap beside it, or "Just not now" after a "Not now". After "I'm stuck" nothing
// has changed, and the step is still on the page. After a "Not now" the step rests already, so the page is empty
// and says so, with the Undo of that "Not now", as after any other.
function closeMoving() {
  const { rested, said, back } = ui.sheet;
  ui.sheet = null;
  if (!rested) {
    render();
    return;
  }
  ui.card = null;
  ui.last = null;
  blank();
  render();
  toast(said, back);
}

// A button has just been tapped, and the sheet comes up under the same finger. A second tap on that spot must change
// nothing. What changes something is marked in the sheet (data-change, and the button that starts the microphone);
// the rest only leads on or closes. The sheets are laid out so that what lies on the spot leads on. Where the screen
// is such that something marked would still lie there, all of it moves up until nothing marked does.
function coverSpot(sheet) {
  const { spot } = ui.sheet;
  if (!spot || !MOVE_SHEETS.includes(ui.sheet.type)) return;
  const rows = [...sheet.querySelectorAll('[data-change], .say')].reverse();
  // How far the lowest of them that a tap on the spot would reach goes into it. Under "Just not now", which stays at
  // the foot of a low screen, a row cannot be tapped.
  const into = () => {
    for (const el of rows) {
      const b = el.getBoundingClientRect();
      const [left, right, top, bottom] = [Math.max(b.left, spot.left), Math.min(b.right, spot.right), Math.max(b.top, spot.top), Math.min(b.bottom, spot.bottom)];
      if (left < right && top < bottom && [left + 1, (left + right) / 2, right - 1].some((x) => [top + 0.5, bottom - 0.5].some((y) => el.contains(document.elementFromPoint(x, y))))) return Math.ceil(b.bottom - spot.top) + 1;
    }
    return 0;
  };
  const need = into();
  if (!need) return;
  sheet.style.setProperty('--lift', `${need}px`); // room under the rows, or the sheet itself higher on a wide screen
  sheet.scrollTop += into(); // a sheet as high as it may get does not grow: there the rows are scrolled up
  if (!into() && sheet.getBoundingClientRect().top >= 0) return;
  sheet.style.removeProperty('--lift'); // no room for that on this screen: the sheet stays where it is
  sheet.scrollTop = 0;
  // A wide and low screen, where the sheet is in the middle and cannot go higher: it stays as high as it is, and
  // its rows are scrolled up inside it.
  sheet.style.maxHeight = `${sheet.getBoundingClientRect().height}px`;
  sheet.style.setProperty('--room', `${need}px`);
  sheet.scrollTop += into();
  if (!into()) return;
  sheet.style.removeProperty('--room');
  sheet.style.maxHeight = '';
  sheet.scrollTop = 0;
}

// While one of these sheets is open nothing behind it can be done: the page takes no key and no tap, and the keyboard
// is in the sheet. When it closes and the step is still there, the keyboard is back on the button that opened it.
let asking = '';
function settleQuestion() {
  const sheet = moving(ui.sheet) ? $('#overlay .sheet') : null;
  $('#app').inert = Boolean(sheet);
  if (sheet) {
    coverSpot(sheet);
    if (!sheet.contains(document.activeElement)) (sheet.querySelector('input.field, textarea.field') || sheet).focus({ preventScroll: true });
  } else if (asking && !$('#overlay').innerHTML && $(asking)) $(asking).focus({ preventScroll: true });
  asking = sheet ? ui.sheet.by || `.one-do [data-act="${ui.sheet.from || 'card-rest'}"]` : '';
}

// ---------- pass it to someone ----------
// The rules for people, numbers and links are in people.js, and the line in the notes that says who has it in core.js.

const people = () => readPeople(local.get(PEOPLE, []));
function keepPeople(list) {
  try {
    local.set(PEOPLE, list);
    return true;
  } catch {
    return false; // the storage of this device is full or closed. The message opens all the same
  }
}

// A task is set to waiting without a name, and its notes still say who it was passed to at an earlier time: a line says
// that this is over, or that name would stand for it again. Gives back what takes the line out.
function noName(id) {
  const item = store.item(id);
  const last = item && passedTo(item.description);
  const line = last && last.name ? passedLine(item.description, '') : '';
  return line && store.note(id, line) ? () => store.unnote(id, line) : () => {};
}

// What is passed, and what waits then: the step inside a bigger task when that is what the page shows, or the task.
// The message holds its title. The small first step that Claude found for a task is a way in for the person
// themselves: "open the folder" is not what somebody else is asked to do.
function passes(sheet) {
  const row = model.rows.get(sheet.id);
  if (!row) return null;
  const it = sheet.list ? row : model.rows.get(shownFace(row, model.rows, cardMemory()).id) || row;
  return { id: it.id, words: it.content, inside: it !== row };
}

const newPerson = () => ({ name: '', how: (people()[0] || { how: WAYS[0][0] }).how, to: '' });
// With nobody saved yet it is the form at once. it: what is passed, as it was when the sheet came up. The sheet shows
// those words, and no others go out.
const passSheet = (about) => ({ ...about, it: passes(about), ...(people().length ? { type: 'pass' } : { type: 'person', draft: newPerson() }) });

// Somebody was chosen, in the list or by filling in the form, and their link is being opened. The browser takes it
// first: a link that is gone from the page may not be followed. false: there is nothing to open.
function passOn(el, person) {
  const sheet = ui.sheet;
  const all = withPerson(people(), person, { at: Date.now(), fresh: crypto.randomUUID() });
  keepPeople(all); // the one used last comes first
  const { it } = sheet;
  const now = stillThat(sheet) ? passes(sheet) : null;
  if (!now || now.id !== it.id || now.words !== it.words || !canPass(model.rows.get(it.id), model.rows)) {
    notThat(sheet);
    if (model.rows.has(sheet.id)) toast('That has changed meanwhile. It was not passed on.');
    return false;
  }
  el.href = messageTo(person, it.words);
  setTimeout(() => {
    if (ui.sheet !== sheet) return;
    answered('mvPass', sheet);
    if (it.inside) unrest(sheet); // only that step waits, and the rest of the task can go on
    ui.sheet = null;
    offOne(sheet.id);
    actions.pass(it.id, person);
    render(); // the cursor can still be in a box of the form, and then a draw in the background is left out
  }, 0);
  return true;
}

// The form keeps what is in it in the sheet, so that a redraw gives it back. See keepWords().
function readDraft() {
  const form = $('#person-form');
  if (!form || !ui.sheet || !ui.sheet.draft) return;
  const { name, how, to } = form.elements;
  Object.assign(ui.sheet.draft, { name: name.value, how: how.value, to: to.value });
}
const toWords = (how) => (how === 'email' ? 'Email address' : how === 'whatsapp' ? 'Number, like +1 555 0100' : 'Phone number');
function personProblem({ box, problem }) {
  $('#person-error').textContent = problem;
  const at = box === 'how' ? $('#person-form [name="how"]') : $(`#person-${box}`);
  if (at) at.focus();
}

// The people on this device, in the Ledger. Nothing is there until something was passed to somebody.
function peopleBoxHtml() {
  const all = people();
  if (!all.length) return '';
  return `<div class="syncbox" id="people-box">
        <h4>People you pass things to</h4>
        <p class="fine">Numbers and addresses are kept on this device only. The name is also in the notes of what you passed on.</p>
        <ul class="plain lessons">${all.map((p) => `<li><span>${esc(p.name)}<small>${esc(wayWords(p))}</small></span><button class="link" data-act="person-edit" data-near data-id="${esc(p.id)}" aria-label="Change ${esc(p.name)}">Change</button><button class="link" data-act="person-remove" data-near data-id="${esc(p.id)}" aria-label="Remove ${esc(p.name)}">Remove</button></li>`).join('')}</ul>
      </div>`;
}

// When they are back from the message: what was passed, once more, with its Undo. The one that was there when the
// other app opened has not been read. left: the app was left within a minute of that tap, so it was for the message.
function leftToPass() {
  if (!ui.passed) return;
  if (Date.now() - ui.passed.at < 60000) ui.passed.left = true;
  else if (!ui.passed.left) ui.passed = null;
}
function sayPassed() {
  const p = ui.passed;
  if (!p || !p.left || leftAt) return; // leftAt: look() comes first, and clears what was said before
  ui.passed = null;
  const item = store.item(p.id);
  if (!item || !(item.labels || []).includes(LABEL.waiting) || Date.now() - p.at > VISIT) return;
  toast(p.text, p.undo, null, { near: true });
}

// Whether a step has the button "Claude, do this". Kept on this device, and off until it is turned on in the Ledger:
// a task that is handed over only waits unless a Claude session is set up to pick such tasks up.
const pickupOn = () => local.get('keel.pickup', false) === true;

// How asking for the one thing goes, and the switch for the line that offers it. Only here, never on Home.
function askingHtml() {
  const u = use();
  const on = mayOffer(u);
  return `<section><h3>The one thing</h3>
      <p>${u.asked ? `Asked for ${plural(u.asked, 'time')} on this device: ${u.done} finished, ${u.rested} put aside, ${u.smaller} made smaller.` : 'Type or say “What now?” on Home, swipe left there, or tap One step under a list, and one step comes up on a page of its own.'}${u.offered ? ` The line under a saved thought was there ${plural(u.offered, 'time')} and used ${plural(u.taken, 'time')}.` : ''}</p>
      ${u.why ? `<p id="move-line">${esc(moveLine(u))}</p>` : ''}
      ${u.handed ? `<p id="hand-line">${esc(handLine(u))}</p>` : ''}
      <div class="choices"><button data-act="line-switch">${on ? 'Take the line “Show me one step” off Home' : 'Put the line “Show me one step” back on Home'}</button></div>
    </section>`;
}

// The switch for "Claude, do this". Only here, never on Home.
function pickupBoxHtml() {
  const on = pickupOn();
  return `<div class="syncbox" id="pickup-box">
        <h4 id="pickup-h">Claude picks up what I hand over</h4>
        <p class="fine">With this on, tasks have the button “Claude, do this”: under the step, on the first card on Now, and in the options of a task in the lists. It only works once the hourly pickup is running in your Claude account.</p>
        <div class="choices"><button class="switch" role="switch" aria-checked="${on}" aria-labelledby="pickup-h" data-act="pickup-switch">${on ? 'On' : 'Off'}</button></div>
      </div>`;
}

// Back to the empty page, without leaving the one thing behind the phone's Back button. The place it had there is
// spare: the next page takes it, so that asking often does not fill the way back with empty pages.
function blank() {
  if (ui.view === 'home') return;
  go('home', { push: false });
  history.replaceState({ spare: true }, '', location.pathname);
  ui.flipAt = Date.now(); // the second half of a double tap would land on the round button
}

// A task was sent away: to another day, to Waiting, or off the list. The count of "Not now" said to it starts again.
// From the page of the one thing that is also the end of it for now, as after Done and Not now.
function offOne(id) {
  saveMemory(withoutSkips(cardMemory(), id)); // from a list too: something was done about it
  if (ui.view === 'one') blank();
}

// To another page, by a swipe or by its tab. The page of the one step comes by asking for it, and from it Home is
// as empty as when the app opens. swiped: a finger brought it. From Home that asks for the one step, as its tab does
// from anywhere. From Now it is only the page on the way back to Home, so it is shown and nothing is counted.
function turnTo(view, { swiped = false } = {}) {
  if (view === ui.view) return;
  if (view === 'one') {
    if (swiped && ui.view !== 'home') showOne();
    else askOne('swipe');
    return;
  }
  if (ui.view === 'one' && view === 'home') blank();
  else go(view);
  render();
  window.scrollTo(0, 0);
}

// The person asks what to do. how: 'line', 'words' or 'swipe' (the tab counts as the swipe does)
function askOne(how) {
  local.set('keel.use', afterAsk(use(), how));
  showOne();
}
function showOne() {
  if (ui.toast && ui.toast.handed) ui.toast = null; // its "Take it back" is about the one before, and this one can have its own
  go('one');
  compute();
  const pick = pickOne(ui.last);
  ui.card = pick && { id: pick.row.id, focus: pick.focus };
  render();
  window.scrollTo(0, 0);
  ui.flipAt = Date.now();
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const clipped = (s, most = 90) => (s.length > most ? `${s.slice(0, most - 1)}…` : s);

// Where a filed thing went, in a few words: Work · today · 3 steps.
function filedPlace(row) {
  const bits = [cap(row.area)];
  // "back Friday", or "to look at again" once its day has come: a thought is never late.
  if (row.thought) bits.push('A thought', row.day ? dayWords(row, model.today, { kind: true }) : 'no date');
  else {
    // "check today" for something they wait on, as in the Ledger: its day is the day to check, never a late one.
    bits.push(row.day ? `${dayWords(row, model.today, { kind: true })}${row.time ? ` ${row.time}` : ''}` : 'no date');
    if (row.children.length) bits.push(plural(row.children.length, 'step'));
    if (row.labels.includes(LABEL.deep)) bits.push(`Deep work${row.minutes ? `, ${formatMinutes(row.minutes)}` : ''}`);
    if (row.waiting && !row.waitingGuessed) bits.push('Waiting on someone');
    if (row.deadline) bits.push(`Deadline ${relativeDay(row.deadline, model.today)}`);
    if (row.bundle) bits.push(row.bundle.name);
  }
  return bits.map(esc).join(' <span aria-hidden="true">·</span> ');
}

function receiptHtml(entry) {
  const lines = entry.lines.map((l) => {
    if (l.type === 'change') return ''; // these have their own place, see changesHtml()
    const item = sorter.taskNow(l.id);
    const row = item && model.rows.get(item.id);
    if (!row) return '';
    if (l.type === 'already') return `<li class="filed"><p class="filed-title">${inline(row.content)}</p><p class="filed-place">Already on your list${l.added ? ', and your words are in its notes' : ''}. ${filedPlace(row)}</p></li>`;
    return `<li class="filed">
        <button data-act="fix" data-entry="${esc(entry.id)}" data-id="${esc(row.id)}">
          <span class="filed-title">${esc(row.content)}</span>
          <span class="filed-place">${filedPlace(row)}</span>
          ${l.why ? `<span class="filed-why">${esc(l.why)}</span>` : ''}
          <span class="filed-go">Change</span>
        </button>
      </li>`;
  }).filter(Boolean);
  if (!lines.length) return '';
  // Undoing the sorting is behind Change. A repeat has no Change, so there it is said here.
  const repeat = entry.lines.some((l) => l.type === 'already');
  return `<ul class="plain receipt">${lines.join('')}</ul>
    ${repeat ? `<div class="choices quiet"><button data-act="sort-undo" data-entry="${esc(entry.id)}">Undo the sorting</button></div>` : ''}`;
}

const questionLine = (asks) => (asks.length
  ? `<button class="line is-ask" data-act="ask" data-entry="${esc(asks[0].id)}"><strong>${plural(asks.length, 'quick question')}</strong><span>${esc(clipped(asks[0].said, 60))}</span></button>`
  : '');

// Changes Claude heard in the words. They wait on Now until they are looked at, one button each.
function changesHtml(list) {
  if (!list.length) return '';
  return `<ul class="plain receipt">${list.map(({ entry, line, index }) => `<li class="filed"><p class="filed-title">${esc(line.title)}</p><p class="filed-place">That changes something already on your list.</p>
    <div class="choices"><button data-act="sort-change" data-entry="${esc(entry.id)}" data-line="${index}">Show me the change</button><button data-act="sort-ignore" data-entry="${esc(entry.id)}" data-line="${index}">Never mind</button></div></li>`).join('')}</ul>`;
}

// One line, once a thought is saved and there is nothing left to say about it: a way to ask, in words that also work
// when they are typed or said. It names no task. The first letter typed takes it away (see app.css).
function offerHtml() {
  const mine = sorter.entries.filter(putDownHere);
  if (!(mine.some((e) => !e.seen) || ui.closed) || ui.dumpError) return '';
  const busy = mine.some((e) => e.state === 'new') && assistant.hasKey && !sorter.trouble;
  if (busy || mine.some((e) => e.state === 'asking') || sorter.changes.some((c) => putDownHere(c.entry))) return '';
  if (ui.offered !== ui.since) {
    if (!mayOffer(use()) || !pickCard(model.rows, { mode: model.mode, today: model.today, memory: cardMemory() })) return '';
    if (document.visibilityState === 'visible') { // what nobody saw does not count
      ui.offered = ui.since;
      local.set('keel.use', afterOffer(use(), model.today));
    }
  }
  return '<button class="what-now" data-act="what-now">Show me one step</button>';
}

// What Home says under the box: what is being sorted, what needs an answer, and where the last one went.
// A new visit starts clean: from an earlier one only what needs an answer is still there.
function homeAfter() {
  const parts = [];
  if (ui.closed) parts.push('<p class="home-note">It’s all kept.</p>');
  const now = putDownHere;
  const waiting = sorter.waiting.filter(now);
  const n = waiting.length;
  if (n && !assistant.hasKey) {
    parts.push('<p class="home-note">Saved to your list, in your words.</p>');
    parts.push(`<div class="choices"><button data-act="claude-connect">Connect Claude to sort ${n === 1 ? 'it' : 'them'} for you</button></div>`);
  } else if (n && sorter.trouble) {
    const t = sorter.trouble;
    const say = t.code === 'offline' ? `Saved. ${n === 1 ? 'It gets' : 'They get'} sorted when you are back online.` : `Saved, not sorted yet. ${t.message}`;
    parts.push(`<p class="home-note">${esc(say)}</p>`);
    if (['auth', 'nokey', 'permission'].includes(t.code)) parts.push('<div class="choices"><button data-act="claude-connect">Use another key</button></div>');
    else if (t.code !== 'offline') parts.push('<div class="choices"><button data-act="sort-retry">Try again</button></div>');
  } else if (n) {
    parts.push(`<p class="home-note"><span class="claude-mark is-busy"></span>Saved. Sorting ${n === 1 ? 'it' : `${n} thoughts`}…</p>`);
  }
  // Only what belongs to the thoughts just put down. What is left of earlier ones waits on Now, so this page opens empty.
  parts.push(questionLine(sorter.questions.filter(now)));
  const last = [...sorter.entries].reverse().find((e) => now(e) && ((e.state === 'filed' && !e.seen) || e.problem));
  parts.push(changesHtml(sorter.changes.filter((c) => now(c.entry))));
  if (last && last.state === 'filed') parts.push(receiptHtml(last));
  else if (last) parts.push(`<p class="home-note">Saved in your words. ${esc(last.problem)}</p><div class="choices"><button data-act="sort-again" data-entry="${esc(last.id)}">Try again</button></div>`);
  parts.push(offerHtml());
  if (ui.dumpError) parts.unshift(`<p class="fine warn-text" id="dump-error" role="alert">${esc(ui.dumpError)}</p>`);
  return parts.join('');
}

const homeTop = () => {
  // Quiet while all is well. It speaks up only when something needs the person.
  const pill = store.trouble || model.audit.homeless.length ? statusPill() : '';
  return `${pill}<button class="home-list" data-act="view" data-view="now" aria-label="What to do next, and my lists" title="What to do next, and my lists">${LIST}</button>`;
};

// The one button on Home does the next thing: talk while the page is empty, save once there are words.
// Where the browser cannot listen it is only there to save: the keyboard of a phone has a microphone of its own.
function homeGo() {
  if (!ui.talking && ui.dump.trim()) {
    sendDump();
    return;
  }
  if (!ui.talking && justNow(ui.sent.dump)) return;
  if (!ui.talking && coarse()) $('#dump').blur(); // the keyboard makes way for talking
  dumpTalk();
}
function goButton() {
  const el = $('#home-go');
  if (!el) return;
  const state = ui.talking ? 'listening' : ui.dump.trim() ? 'save' : 'talk';
  el.hidden = state === 'talk' && (!Speech || ui.noVoice);
  if (el.dataset.state === state) return;
  el.dataset.state = state;
  el.innerHTML = state === 'save' ? 'Save' : MIC;
  el.setAttribute('aria-label', { talk: 'Talk', listening: 'Stop and save', save: 'Save' }[state]);
  $('#dump').placeholder = ui.talking ? 'Listening' : 'Làm gì?';
}
// While the keyboard of a phone is up, the button sits above it. A tap on a button must not take the cursor away
// first: the keyboard would close, everything would move under the finger and the tap would miss.
document.addEventListener('mousedown', (e) => {
  if (e.target.closest('.home button') && document.activeElement && document.activeElement.id === 'dump') e.preventDefault();
  // The second half of a double tap that brought up a box to type in must not take the cursor out of it again.
  if (moving(ui.sheet) && justOpened(ui.sheet) && e.target.closest('#overlay')) e.preventDefault();
  // Nor put it into a box that has come up where a button was: a phone would bring up its keyboard for that.
  if (e.target.matches('input, textarea') && tapped && tapped.near && tapped.does && sameSpot(e)) e.preventDefault();
});

// Which one, when it is asked for. A thought that is still being sorted has no place yet, so it comes last.
function pickOne(held) {
  const memory = cardMemory();
  const at = { mode: model.mode, today: model.today, held };
  const sorting = assistant.hasKey && !sorter.trouble ? sorter.entries.filter((e) => e.state === 'new').map((e) => [(sorter.taskNow(e.taskId) || {}).id, '9']) : [];
  return pickCard(model.rows, { ...at, memory: { ...memory, rest: { ...memory.rest, ...Object.fromEntries(sorting) } } }) || pickCard(model.rows, { ...at, memory });
}
// The one thing to do: which task it is, and what to show of it.
function theOne() {
  const memory = cardMemory();
  // On its own page it stays what it was when it was asked for. Nothing that happens meanwhile puts another in its place.
  const stays = ui.view === 'one' && ui.card && model.rows.get(ui.card.id);
  const pick = stays ? { row: stays, focus: ui.card.focus } : ui.view === 'one' ? pickOne(null) : pickCard(model.rows, { mode: model.mode, today: model.today, memory, held: ui.card });
  ui.card = pick ? { id: pick.row.id, focus: pick.focus } : null;
  if (!pick) {
    if (ui.view === 'one') ui.cardWas = 'none'; // when something comes in now, a tap was not meant for it
    return null;
  }
  const { row } = pick;
  const face = shownFace(row, model.rows, memory);
  // When the card has just changed under the finger, a second tap was meant for the one before.
  const key = `${row.id} ${face.id} ${face.text}`;
  if (ui.cardWas && ui.cardWas !== key) ui.cardAt = Date.now();
  ui.cardWas = key;
  ui.card.face = face.id; // the step inside it that is shown
  return { row, face, focus: pick.focus };
}

// The card on Now: its first step in big letters.
function cardHtml() {
  const one = theOne();
  if (!one) return '';
  const { row, face } = one;
  const bits = [];
  if (row.bundle) bits.push(`${esc(row.bundle.name)}, 1 of ${row.bundle.size}`);
  // Only a day the app picked is ever offered early (see card.js), and such a day says from when, not by when.
  if (row.bucket === 'ahead') bits.push(`Comes up ${esc(relativeDay(row.day, model.today))}`);
  else if (row.time && row.day === model.today) bits.push(row.time);
  if (row.deadline) bits.push(`Deadline ${esc(relativeDay(row.deadline, model.today))}`);
  if (face.minutes) bits.push(formatMinutes(face.minutes));
  return `
    <div class="card" data-row="${esc(face.id)}">
      ${one.focus ? '<p class="card-why">A few quick ones done. This one needs focus.</p>' : ''}
      <button class="card-step" data-act="sheet-step" data-id="${esc(face.id)}" aria-label="${esc(face.text)}. Tap to change it.">${inline(face.text)}</button>
      ${face.of ? `<p class="card-of">${inline(face.of)}</p>` : ''}
      ${bits.length ? `<p class="card-bits">${bits.map((b) => `<span>${b}</span>`).join('')}</p>` : ''}
      ${claudeLine(row)}
      <div class="card-do">
        <button class="primary" data-act="card-done">Done</button>
        <button data-act="card-rest">Not now</button>
        ${pickupOn() && canHand(holds(row, model.rows.get(face.id)), model.rows) ? `<button data-act="card-hand" data-near data-id="${esc(row.id)}"><span class="claude-mark" aria-hidden="true"></span>Claude, do this</button>` : ''}
      </div>
    </div>`;
}

// The page with one thing on it and nothing else: no lists, no numbers, not even the name of the task it belongs to.
// That is one tap on the words away. It is only ever here because the person asked.
function viewOne() {
  // Where the box is on Home, so a thought that comes up now has a place to go: one tap, and it is the empty page.
  const toWrite = '<button class="one-write" data-act="one-back" aria-label="Làm gì? Write a thought">Làm gì?</button>';
  const one = theOne();
  if (!one) {
    return `<div class="one">${toWrite}
      <main id="main"><p class="one-none">Nothing needs you right now.</p></main>
    </div>${tabRow({}, ' one-tabs')}`;
  }
  const { row, face } = one;
  ui.last = ui.card;
  if (ui.five && ui.five.id === row.id) return fiveHtml();
  const busy = Boolean(ui.tiny && ui.tiny.id === face.id);
  const about = [];
  if (face.of) about.push(`<p>${inline(face.of)}</p>`);
  if (row.bundle) about.push(`<p>Part of ${esc(row.bundle.name)}</p>`);
  if (row.deadline) about.push(`<p>Deadline ${esc(relativeDay(row.deadline, model.today))}</p>`);
  if (row.why) about.push(`<p>${esc(row.why)}</p>`);
  return `<div class="one">${toWrite}
      <main id="main" aria-live="polite">
        <div class="one-thing${busy ? ' is-busy' : ''}" data-row="${esc(face.id)}">
          ${row.time && row.day === model.today ? `<p class="one-time">${esc(row.time)}</p>` : ''}
          <button class="one-step" data-act="one-about" aria-expanded="${ui.about}">${inline(face.text)}</button>
          ${ui.about ? `<div class="one-about">${about.join('')}<button class="link" data-act="sheet-step" data-id="${esc(face.id)}">Change it</button></div>` : ''}
          ${busy ? '' : oneWays(row, face)}
        </div>
      </main>
      <div class="one-do">
        <button class="primary" data-act="card-done">Done</button>
        <button data-act="card-rest">Not now</button>
        <button data-act="one-stuck" ${busy ? 'aria-disabled="true"' : ''}>${busy ? 'One moment' : 'I’m stuck'}</button>
      </div>
    </div>${tabRow({}, ' one-tabs')}`;
}

// Under the step: the place where it is done, when its words make that plain, and Claude. One of each at most.
function oneWays(row, face) {
  const shown = model.rows.get(face.id) || row;
  const place = placeFor({ step: face.text, title: row.content, notes: [shown.id === row.id ? '' : shown.description, row.description].filter(Boolean).join('\n') });
  const bits = [];
  // A web address opens beside the app. Mail, a call and a text open their own app, and this page stays as it is.
  if (place) bits.push(`<a class="door" data-act="one-place" data-kind="${place.kind}" href="${esc(place.href)}"${place.kind === 'link' ? ' target="_blank" rel="noopener"' : ''}>${place.say}</a>`);
  const held = holds(row, shown);
  const words = handedWords(held);
  if (words) {
    bits.push(`<span class="has"><span class="claude-mark" aria-hidden="true"></span>${words}</span>`);
    // One thing in the place of "Claude, do this". With a plan that is the plan, and taking it back is in the lists.
    const plan = held.handed === 'plan' ? planLink(held) : '';
    bits.push(plan ? `<a class="door" data-act="one-plan" href="${esc(plan)}" target="_blank" rel="noopener">Open the plan</a>` : '<button class="link" data-act="one-take">Take it back</button>');
  } else if (canHand(held, model.rows) && pickupOn()) {
    bits.push('<button class="door" data-act="one-hand"><span class="claude-mark" aria-hidden="true"></span>Claude, do this</button>');
  }
  return bits.length ? `<div class="one-ways">${bits.join('')}</div>` : '';
}

// What Claude holds of what is on the page: the step inside the task, when that was handed over by itself, or the task.
const holds = (row, shown) => (shown && shown.handed ? shown : row);

// ---------- five minutes with a clock ----------
// "Start with me, 5 minutes": only the step and the time left. It begins nothing on the task and ends nothing on it:
// it is a clock to start beside. The time is counted from when it began, so a phone that was put away, or a page that
// was not drawn for a while, shows the right time when it is looked at again.
function fiveHtml() {
  const f = ui.five;
  const left = leftOf(f.began);
  return `<div class="one five">
      <main id="main">
        <div class="one-thing">
          <p class="one-step">${inline(f.text)}</p>
          ${left ? `<p class="clock" id="five-clock" role="timer" aria-label="Time left">${clockWords(left)}</p>` : '<p class="clock is-over" id="five-clock" role="status">Five minutes are up.</p>'}
        </div>
      </main>
      <div class="one-do">
        ${left ? '<button data-act="five-stop">Stop</button>' : '<button class="primary" data-act="five-on">Keep going</button><button data-act="five-end">Stop here</button>'}
      </div>
    </div>`;
}
let fiveTick = 0;
let screenLock = null;
// Where the phone allows it, the screen stays on while the clock runs. Where it does not, the clock runs all the same.
async function holdScreen() {
  try {
    if (!('wakeLock' in navigator) || screenLock || document.visibilityState !== 'visible') return;
    const lock = await navigator.wakeLock.request('screen');
    if (!ui.five || ui.five.over || screenLock) {
      lock.release().catch(() => {});
      return;
    }
    screenLock = lock;
    lock.addEventListener('release', () => {
      if (screenLock === lock) screenLock = null;
    });
  } catch {
    /* not allowed here, or the battery is low */
  }
}
function letScreenGo() {
  if (screenLock) screenLock.release().catch(() => {});
  screenLock = null;
}
function tickFive() {
  if (!ui.five || ui.five.over) return;
  const left = leftOf(ui.five.began);
  const clock = $('#five-clock');
  if (left) {
    if (clock) clock.textContent = clockWords(left); // only the numbers change: nothing is drawn again
    return;
  }
  ui.five.over = true;
  clearInterval(fiveTick);
  letScreenGo();
  const on = document.activeElement && document.activeElement.dataset.act === 'five-stop';
  render();
  if (on && $('[data-act="five-on"]')) $('[data-act="five-on"]').focus({ preventScroll: true });
}
function startFive(row, face) {
  dropFive();
  ui.five = { id: row.id, text: face.text, began: Date.now(), over: false };
  ui.about = false;
  fiveTick = setInterval(tickFive, 250);
  holdScreen();
}
function dropFive() {
  clearInterval(fiveTick);
  fiveTick = 0;
  ui.five = null;
  letScreenGo();
}
// Back on the step, where Done is. Nothing about the task has changed.
function endFive() {
  dropFive();
  render();
  if ($('.one-step')) $('.one-step').focus({ preventScroll: true });
}
// Still running, or over for less than two minutes: then the page is not cleared when the app is looked at again.
const fiveOn = () => Boolean(ui.five) && Date.now() < ui.five.began + FIVE_MS + 2 * 60000;

const dropTiny = () => {
  if (ui.tiny) ui.tiny.stop();
  ui.tiny = null;
  ui.about = false;
};
// "Make it smaller": Claude finds a smaller way in. When it cannot, or takes too long, the act stays and the time gets smaller.
// said: "Talk it through". What they said is in the way goes along, and the step that comes back fits that. When
// Claude has nothing or was not reached, the step stays as it is and a line says which of the two it was.
async function smaller(said = '') {
  const one = theOne();
  if (!one || ui.tiny) return;
  const { row, face } = one;
  const asking = new AbortController();
  const mine = { id: face.id, stop: () => asking.abort() };
  ui.tiny = mine;
  ui.about = false;
  if (said) ui.said = { id: face.id, step: stepOf(face), words: said }; // in the box again until a step has come of it
  else count({ smaller: 1 });
  render();
  const late = setTimeout(() => asking.abort(), said ? 20000 : 12000);
  const tooLate = new Promise((_, no) => { asking.signal.addEventListener('abort', () => no(new Error('late')), { once: true }); });
  let text = '';
  let reached = false;
  if (assistant.hasKey) {
    const about = { task: face.of || row.content, notes: row.description, signal: asking.signal };
    try {
      text = await Promise.race([tooLate, said ? sorter.talk(face, { ...about, said }) : sorter.smaller(face, about)]);
      reached = true;
    } catch {
      /* the two minutes below are the answer then */
    }
  }
  clearTimeout(late);
  if (ui.tiny !== mine) return; // gone from the page meanwhile
  ui.tiny = null;
  if (said && !text) {
    render({ background: true });
    toast(reached ? 'Claude found no first step for that. The step is as it was.' : 'Claude could not be reached. Your words are kept.');
    return;
  }
  if (said) ui.said = null;
  saveMemory(withTiny(cardMemory(), face, text || twoMinutes(face.text), !text));
  render({ background: true }); // not over words being typed in Change it
}

function viewHome() {
  return `
    <div class="home">
      <header class="home-bar" id="home-top">${homeTop()}</header>
      <main id="main">
        <form id="dump-form" autocomplete="off">
          <textarea id="dump" rows="1" placeholder="Làm gì?" aria-label="Làm gì? What’s on your mind" enterkeyhint="send" autocapitalize="sentences"></textarea>
        </form>
        <section class="home-after" id="home-after" aria-live="polite">${homeAfter()}</section>
      </main>
      <div class="home-foot"><button type="button" id="home-go" data-act="home-go"></button><span class="swipe-hint" aria-hidden="true">${SWIPE}</span></div>
    </div>`;
}

// Home is redrawn around the box, never through it: replacing a box that is being typed in
// closes the keyboard on a phone and breaks accents typed with a dead key or an input method.
function patchHome() {
  const put = (id, html) => {
    const el = $(id);
    if (el && el.dataset.html !== html) {
      el.innerHTML = html;
      el.dataset.html = html;
    }
  };
  put('#home-top', homeTop());
  put('#home-after', homeAfter());
  goButton();
}

// The box grows with what is in it.
function fitDump() {
  const el = $('#dump');
  if (!el) return;
  const page = $('#main');
  const at = page.scrollTop;
  el.classList.toggle('is-long', el.value.length > 110); // a long thought is written smaller, so more of it stays in sight
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
  // Follow the words down the page, unless something in the middle is being changed.
  page.scrollTop = el.selectionEnd === el.value.length ? Math.max(at, el.offsetTop + el.offsetHeight - page.clientHeight) : at;
  goButton();
}
// The draft is kept on the device too, so closing the app halfway through a thought does not lose it.
const DRAFT = 'keel.dump';
function keepDraft(words) {
  ui.dump = words;
  try {
    if (words) localStorage.setItem(DRAFT, words);
    else localStorage.removeItem(DRAFT);
  } catch {
    /* no room on the device: the box still holds the words */
  }
}
function setDump(words) {
  keepDraft(words);
  const el = $('#dump');
  if (el && el.value !== words) el.value = words;
  fitDump();
}

function sendDump(via = 'typed') {
  const { asked, rest: words } = askedBack(ui.dump);
  if (!words && !asked) return;
  ui.dumpError = '';
  ui.sent.dump = Date.now();
  setDump('');
  ui.closed = !asked && closes(words);
  if (ui.closed) {
    sorter.seen();
    render();
    return;
  }
  if (asked) {
    if (words) sorter.capture(words, { via });
    askOne('words');
    return;
  }
  sorter.seen(); // the last receipt makes way for this one
  sorter.capture(words, { via });
  render();
}

// One stretch of talking. A pause to think does not end it: listening carries on until the person taps again
// or has been silent for a while.
//   words() what is in the box, write(words) puts more there, end(problem) comes once at the end
function listenFor({ words, write, end }) {
  talk = { done: false, base: words().trim() };
  const over = (problem) => {
    hearing = null;
    end(problem);
  };
  const listen = (again = false) => {
    const rec = new Speech();
    let heard = '';
    let code = '';
    rec.lang = navigator.language || 'en-US';
    rec.interimResults = true;
    rec.continuous = false; // one stretch at a time: phones repeat words in the other mode
    rec.onresult = (e) => {
      if (hearing !== rec) return; // the person took over by typing
      let text = '';
      for (let i = 0; i < e.results.length; i += 1) text += e.results[i][0].transcript;
      heard = text.trim();
      write([talk.base, heard].filter(Boolean).join(' '));
    };
    rec.onerror = (e) => {
      code = e.error;
    };
    rec.onend = () => {
      if (hearing !== rec) return; // stopped by leaving
      if (code && code !== 'no-speech' && code !== 'aborted') {
        // Some phones refuse to listen again without a new tap. What was said so far counts.
        if (again && words().trim()) {
          over('');
          return;
        }
        if (code === 'service-not-allowed') {
          ui.noVoice = true;
          localStorage.setItem(NO_VOICE, String(Date.now())); // asked again in a week
        }
        over(MIC_PROBLEMS[code] || 'Voice did not work this time. You can still type.');
        return;
      }
      if (talk.done || code || !heard) {
        over(words().trim() ? '' : MIC_PROBLEMS['no-speech']);
        return;
      }
      talk.base = words().trim();
      try {
        listen(true);
      } catch {
        over('');
      }
    };
    hearing = rec;
    rec.start();
  };
  try {
    listen();
  } catch {
    over(MIC_PROBLEMS['service-not-allowed']);
  }
}
function stopTalking() {
  talk.done = true;
  hearing.stop();
}

// Talk on Home: when it ends, the thought is saved.
function dumpTalk() {
  if (hearing) {
    stopTalking();
    return;
  }
  ui.dumpError = '';
  ui.talking = true;
  listenFor({
    words: () => ui.dump,
    write: setDump,
    end: (problem) => {
      ui.talking = false;
      if (problem) ui.dumpError = problem;
      else if (ui.dump.trim()) sendDump('voice');
      render();
    },
  });
  render();
}

// Talk in any other box. When it ends the box is sent, as if its button was pressed. A box marked data-hold only
// takes the words: it searches as they come, or stands in for words that were there and has a Save of its own.
const canTalk = () => Boolean(Speech) && !ui.noVoice;
function boxTalk(id) {
  if (hearing && ui.talkIn === id) {
    stopTalking();
    return;
  }
  if (justNow(ui.sent[id])) return; // the second half of a double tap on the button that has just sent
  stopHearing();
  const first = document.getElementById(id);
  if (!first || !canTalk()) return;
  const was = first.value;
  // Words for a list go behind what is there, with a comma. Anywhere else, new words take the place of the old ones.
  const start = 'add' in first.dataset && was.trim() ? `${was.trim().replace(/,$/, '')},` : '';
  ui.talkIn = id;
  ui.heard = start;
  if (coarse()) first.blur(); // the keyboard makes way for talking
  const show = (words) => {
    ui.heard = words;
    if (id === 'search') {
      ui.search = words;
      render();
    } else markTalk();
  };
  listenFor({
    words: () => ui.heard,
    write: show,
    end: (problem) => {
      const box = document.getElementById(id);
      const words = ui.heard.trim();
      const nothing = words === start;
      ui.talkIn = '';
      ui.sent[id] = Date.now();
      if (box && nothing) box.value = was; // what stood there is back
      if (problem || nothing) toast(problem || MIC_PROBLEMS['no-speech']);
      else if (box && !('hold' in box.dataset)) {
        ui.spoken = id;
        box.form.requestSubmit();
        ui.spoken = '';
      } else if (box && id !== 'search') keepWords(id);
      markTalk();
    },
  });
  markTalk();
}

// Words that were typed or said and not sent yet outlive a redraw, as long as the same sheet or screen is open.
const place = () => [ui.view, ui.sheet && ui.sheet.id, ui.ask, ui.fix && ui.fix.id].join(' ');
function keepWords(id) {
  const box = document.getElementById(id);
  if (box) ui.kept = { id, of: place(), words: box.value };
  readDraft(); // the form with two boxes keeps both
}

// The buttons beside the boxes. Where there is one button it does the next thing, as on Home: talk while the box is
// empty, send once there are words. A screen that was drawn again gets the words heard so far back.
function markTalk() {
  if (ui.talkIn) {
    const box = document.getElementById(ui.talkIn);
    // Its sheet was closed, or another one stands in front of it.
    if (!box || ($('#overlay').innerHTML && !box.closest('#overlay'))) stopHearing();
    else if (box.value !== ui.heard) box.value = ui.heard;
  }
  if (ui.kept) {
    const box = document.getElementById(ui.kept.id);
    if (!box || ui.kept.of !== place()) ui.kept = null;
    else if (ui.talkIn !== ui.kept.id && box.value !== ui.kept.words) box.value = ui.kept.words;
  }
  for (const b of document.querySelectorAll('[data-talk]')) {
    const box = document.getElementById(b.dataset.talk);
    const on = ui.talkIn === b.dataset.talk;
    const send = b.dataset.send; // the word on it once there is something to send. Without one it is only a microphone
    const state = on ? 'on' : send && (box.value.trim() || !canTalk()) ? 'send' : 'talk';
    b.hidden = !send && !canTalk();
    if (b.dataset.state === state) continue;
    if (on) b.dataset.hint = box.placeholder;
    else if (b.dataset.state === 'on') box.placeholder = b.dataset.hint;
    if (on) box.placeholder = 'Listening';
    b.dataset.state = state;
    b.type = state === 'send' ? 'submit' : 'button';
    if (state === 'send') delete b.dataset.act;
    else b.dataset.act = 'box-talk';
    b.innerHTML = state === 'send' ? esc(send) : MIC;
    if (state === 'send') b.removeAttribute('aria-label');
    else b.setAttribute('aria-label', `${on ? 'Stop listening' : 'Talk'}: ${b.dataset.name}`);
  }
}
const talkButton = (id, name, send = '') => `<button class="${send ? 'primary ' : ''}say" type="${send ? 'submit' : 'button'}" data-talk="${id}" data-name="${name}"${send ? ` data-send="${send}">${send}` : ' data-act="box-talk" aria-label="Talk">'}</button>`;

// A question pops up by itself only right after the thought it is about, and never over words being typed.
function popQuestion() {
  if (document.visibilityState === 'hidden' || ui.view === 'one') return; // there it would be a second thing. It waits on Now
  if (ui.ask || ui.claude || ui.sheet || ui.sweep || ui.burst || ui.welcome || hearing || ui.dump.trim()) return;
  if ($('#capture') && $('#capture').value.trim()) return;
  const entry = sorter.questions.find((e) => putDownHere(e) && !ui.asked.has(e.id));
  if (!entry) return;
  ui.asked.add(entry.id);
  ui.ask = entry.id;
  // On a touch screen the keyboard would cover the answers.
  if (coarse() && document.activeElement) document.activeElement.blur();
}

function askHtml() {
  const entry = ui.ask && sorter.find(ui.ask);
  if (!entry || entry.state !== 'asking') return '';
  return `<div class="scrim" data-act="ask-close"></div>
    <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="ask-h">
      <div class="sheet-head"><h2 id="ask-h">${esc(entry.question.ask)}</h2><button class="sheet-x" data-act="ask-close">Later</button></div>
      <p class="sheet-title">${esc(clipped(entry.said, 200))}</p>
      <div class="stack">
        ${entry.question.options.map((o) => `<button data-act="ask-answer" data-entry="${esc(entry.id)}" data-text="${esc(o.label)}">${esc(o.label)}</button>`).join('')}
        <button class="soft" data-act="ask-decide" data-entry="${esc(entry.id)}">You decide</button>
      </div>
      <form id="ask-form" class="ask-own" data-entry="${esc(entry.id)}">
        <input class="field" id="ask-text" name="text" type="text" placeholder="Or say it in your own words" aria-label="Your own answer" enterkeyhint="send" autocomplete="off">
        ${talkButton('ask-text', 'your answer', 'Send')}
      </form>
    </div>`;
}

// Put one filed thing right. Each tap changes it at once; closing the sheet is what teaches Claude.
function fixHtml() {
  const f = ui.fix;
  const item = f && sorter.taskNow(f.id);
  const row = item && model.rows.get(item.id);
  if (!row) return '';
  const pick = (name, legend, options) => `
    <fieldset class="lengths"><legend>${legend}</legend>
      ${options.map(([value, label, on]) => `<label><input type="radio" name="${name}" value="${value}" ${on ? 'checked' : ''}><span>${label}</span></label>`).join('')}
    </fieldset>`;
  const slide = (name, legend, value, from, to) => `
    <label class="slide"><span>${legend}</span><input type="range" name="${name}" min="0" max="100" value="${value}"><small>${from}</small><small>${to}</small></label>`;
  const t = model.today;
  const days = row.thought
    ? [[7, 'Next week'], [21, 'In 3 weeks'], [60, 'In 2 months']]
    : [[0, 'Today'], [1, 'Tomorrow'], [7, 'Next week'], [30, 'In a month']];
  return `<div class="scrim" data-act="fix-close"></div>
    <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="fix-h">
      <div class="sheet-head"><h2 id="fix-h">Put it right</h2><button class="sheet-x" data-act="fix-close">Done</button></div>
      <p class="sheet-title">${inline(row.content)}</p>
      <form id="fix-form" class="stack">
        ${pick('side', 'Side', [['work', 'Work', row.area === 'work'], ['personal', 'Personal', row.area === 'personal']])}
        ${pick('thought', 'What it is', [['no', 'To do', !row.thought], ['yes', 'A thought for later', row.thought]])}
        ${row.thought ? '' : `${slide('impact', 'How much it matters', row.point.impact, 'a little', 'a lot')}${slide('urgent', 'How soon', row.urgent, 'whenever', 'right now')}`}
        ${pick('day', row.thought ? 'Look at it again' : 'When', days.map(([n, label]) => [n, label, row.day === addDays(t, n)]))}
        <label class="pick">Another day<input type="date" name="date" min="${t}" value="${esc(row.day || '')}"></label>
      </form>
      ${assistant.hasKey ? `<form id="fix-words" class="ask-own" data-entry="${esc(f.entry)}">
        <input class="field" id="fix-text" name="text" type="text" placeholder="Or tell Claude what you meant" aria-label="Tell Claude what you meant" enterkeyhint="send" autocomplete="off">
        ${talkButton('fix-text', 'what you meant', 'Send')}
      </form>` : ''}
      <div class="choices quiet">${row.bundle ? `<button data-act="unbundle" data-id="${esc(row.id)}">Not part of ${esc(row.bundle.name)}</button>` : ''}<button data-act="sort-undo" data-entry="${esc(f.entry)}">Undo the sorting</button><button data-act="fix-drop" data-id="${esc(row.id)}">Drop it</button></div>
    </div>`;
}

function closeFix() {
  const f = ui.fix;
  if (!f) return;
  ui.fix = null;
  const lesson = sorter.learnFrom(f.entry, f.lineId);
  render();
  if (lesson) toast('Changed. Claude will remember that.');
}

function memoryHtml() {
  const lessons = sorter.lessons().reverse();
  const shown = ui.allLessons ? lessons : lessons.slice(0, 5);
  return `
    <div class="syncbox" id="memory-box">
      <h4>What Claude has learned about you</h4>
      <p class="fine">Your answers and corrections, read each time a thought is sorted. They are saved with your tasks, so they are on all your devices.</p>
      ${lessons.length ? `<ul class="plain lessons">${shown.map((l) => `<li><span>${esc(l.text)}</span><button class="link" data-act="forget" data-id="${esc(l.id)}" aria-label="Forget: ${esc(l.text)}">Forget</button></li>`).join('')}</ul>` : '<p class="fine">Nothing yet.</p>'}
      ${lessons.length > shown.length ? `<div class="choices quiet"><button data-act="all-lessons">Show all ${lessons.length}</button></div>` : ''}
      <form id="teach-form" class="ask-own">
        <input class="field" id="teach-text" name="text" type="text" placeholder="Teach it something" aria-label="Teach Claude something about you" autocomplete="off">
        ${talkButton('teach-text', 'teach Claude', 'Add')}
      </form>
    </div>`;
}

// ---------- overlays: sheets, sweep, burst, welcome back ----------

function sheetHtml() {
  const s = ui.sheet;
  if (!s) return '';
  const row = model.rows.get(s.id);
  if (!row && !s.edit) return '';
  let body = '';
  if (s.type === 'pass') {
    // Four names at most, the one used last first. The last row only leads on.
    const all = people();
    const inView = s.all ? all.slice(IN_VIEW) : all.slice(0, IN_VIEW);
    const same = (p) => all.filter((o) => o.name === p.name && o.how === p.how).length > 1;
    body = `
      <h2 id="sheet-h">Who takes it?</h2>
      <p class="sheet-title">${esc(plain(s.it.words))}</p>
      <div class="stack">
        ${inView.map((p) => `<a class="button to" data-act="pass-to" data-change data-id="${esc(p.id)}" href="${esc(messageTo(p, s.it.words))}"${p.how === 'whatsapp' ? ' target="_blank"' : ''} rel="noopener">${esc(p.name)}<small>${esc(same(p) ? wayWords(p) : wayName(p.how))}</small></a>`).join('')}
        <button data-act="pass-else">${s.all ? 'Someone new' : 'Someone else'}</button>
      </div>`;
  } else if (s.type === 'person') {
    const d = s.draft;
    body = `
      <h2 id="sheet-h">${s.edit ? 'Change this person' : 'Who takes it?'}</h2>
      ${s.edit ? '' : `<p class="sheet-title">${esc(plain(s.it.words))}</p>`}
      <form id="person-form" class="stack" novalidate>
        <div class="with-say"><input class="field" id="person-name" data-hold name="name" type="text" value="${esc(d.name)}" placeholder="Name" aria-label="Name" enterkeyhint="next" autocomplete="off" autocapitalize="words">${talkButton('person-name', 'the name')}</div>
        <fieldset class="lengths"><legend>How you reach them</legend>
          ${WAYS.map(([how, say]) => `<label><input type="radio" name="how" value="${how}" ${d.how === how ? 'checked' : ''}><span>${say}</span></label>`).join('')}
        </fieldset>
        <div class="with-say"><input class="field" id="person-to" data-hold name="to" type="text" inputmode="${d.how === 'email' ? 'email' : 'tel'}" value="${esc(d.to)}" placeholder="${toWords(d.how)}" aria-label="${toWords(d.how)}" aria-describedby="person-error" enterkeyhint="done" autocomplete="off" autocapitalize="off" spellcheck="false">${talkButton('person-to', 'the number or address')}</div>
        <p class="fine warn-text" id="person-error" role="alert"></p>
        ${s.edit ? '<button class="primary" type="submit" data-change>Save</button>' : '<a class="primary" id="person-go" data-act="person-go" data-change href="sms:" rel="noopener">Open the message</a>'}
        <p class="fine">${s.edit ? '' : 'You send it yourself. '}The number or address is kept on this device only.</p>
      </form>`;
  } else if (s.type === 'later') {
    body = `
      <h2 id="sheet-h">${s.why ? 'Which day?' : 'Not now'}</h2>
      <p class="sheet-title">${inline(row.content)}</p>
      <div class="stack">
        <button data-act="move" data-id="${esc(row.id)}" data-days="1">Tomorrow</button>
        <button data-act="move" data-id="${esc(row.id)}" data-days="3">In 3 days, ${esc(weekdayName(addDays(model.today, 3)))}</button>
        <button data-act="move" data-id="${esc(row.id)}" data-days="7">Next week</button>
        <label class="pick">Pick a day<input type="date" id="pick-day" min="${model.today}" data-id="${esc(row.id)}"></label>
        ${s.why ? '' : `<button data-act="waiting" data-id="${esc(row.id)}">I am waiting on someone for this</button>
        <button class="soft" data-act="drop" data-id="${esc(row.id)}">${row.recurring ? 'Skip this time' : 'Drop it. I will not do this.'}</button>`}
      </div>`;
  } else if (s.type === 'move') {
    // On the page of the one thing: after "I'm stuck", or when "Not now" is said to the same step again. Then the step
    // rests already, and closing this is "Not now" and nothing more. The last two only lead on, and are where the
    // button was (see coverSpot).
    const face = shownFace(row, model.rows, cardMemory());
    body = `
      <h2 id="sheet-h">Get it moving</h2>
      <p class="sheet-title">${inline(row.content)}</p>
      <div class="stack">
        ${pickupOn() && canHand(holds(row, model.rows.get(face.id)), model.rows) ? '<button data-act="move-hand" data-change><span class="claude-mark" aria-hidden="true"></span>Claude, do this</button>' : ''}
        ${canPass(model.rows.get(face.id) || row, model.rows) ? '<button data-act="move-pass">Pass it to someone</button>' : ''}
        ${(face.times || 0) < SMALLER_MOST ? '<button data-act="move-smaller" data-change>Make it smaller</button>' : ''}
        <button data-act="move-ways">More ways</button>
        <button data-act="move-nottoday">Not today</button>
      </div>`;
  } else if (s.type === 'ways') {
    // The second from the foot only leads on: that is where "More ways" was.
    body = `
      <h2 id="sheet-h">More ways</h2>
      <p class="sheet-title">${inline(row.content)}</p>
      <div class="stack">
        <button data-act="ways-five" data-change>Start with me, 5 minutes</button>
        ${assistant.hasKey ? '<button data-act="ways-talk">Talk it through<small>Uses your Claude key</small></button>' : ''}
        <button data-act="ways-first">Something comes first</button>
        <a class="button" data-act="ways-cal" data-change href="${esc(calendarEvent({ step: s.step, title: row.content }))}" target="_blank" rel="noopener">Put it on my calendar</a>
      </div>`;
  } else if (s.type === 'nottoday') {
    // After a "Not now" the step rests already, and "Just not now" only closes this. After "I'm stuck" it is what
    // puts the step aside, so there it counts as a row that changes something.
    body = `
      <h2 id="sheet-h">Not today</h2>
      <p class="sheet-title">${inline(row.content)}</p>
      <div class="stack">
        <button data-act="waiting" data-id="${esc(row.id)}" data-change>I am waiting on someone for this</button>
        <button data-act="drop" data-id="${esc(row.id)}" data-change>${row.recurring ? 'Skip this time' : 'Drop it. I will not do this.'}</button>
        <button data-act="why-day">It’s for another day</button>
        ${s.rested ? '<button class="soft" data-act="close-sheet">Just not now</button>' : '<button class="soft" data-act="move-notnow" data-change>Just not now</button>'}
      </div>`;
  } else if (s.type === 'first') {
    body = `
      <h2 id="sheet-h">What comes first?</h2>
      <p class="sheet-title">Before: ${inline(s.step)}</p>
      <form id="first-form" class="stack" data-id="${esc(row.id)}">
        <div class="with-say"><input class="field" id="first-text" data-hold name="first" type="text" placeholder="What has to happen first" aria-label="What has to happen first" enterkeyhint="done" autocomplete="off" autocapitalize="sentences">${talkButton('first-text', 'what comes first')}</div>
        <button class="primary" type="submit">Put it first</button>
      </form>`;
  } else if (s.type === 'talk') {
    // What they said before about the same step, when no first step came of it.
    const kept = ui.said && ui.said.step === s.step && ui.card && ui.said.id === ui.card.face ? ui.said.words : '';
    body = `
      <h2 id="sheet-h">Talk it through</h2>
      <p class="sheet-title">${inline(s.step)}</p>
      <form id="talk-form" class="stack" data-id="${esc(row.id)}">
        <div class="with-say"><textarea class="field" id="talk-text" data-hold name="said" rows="3" maxlength="1500" placeholder="What is in the way?" aria-label="What is in the way" autocapitalize="sentences">${esc(kept)}</textarea>${talkButton('talk-text', 'what is in the way')}</div>
        <p class="fine">Claude reads this and gives you one first step. It uses your Claude key.</p>
        <button class="primary" type="submit">Find a first step</button>
      </form>`;
  } else if (s.type === 'part') {
    body = `
      <h2>That step is done</h2>
      <p class="sheet-title">Is all of “${inline(row.content)}” done?</p>
      <div class="stack">
        <button data-act="part-more" data-id="${esc(row.id)}">More to do</button>
        <button data-act="part-all" data-id="${esc(row.id)}">All of it is done</button>
      </div>`;
  } else if (s.type === 'step') {
    const value = s.next ? '' : row.ridesWithParent ? row.content : row.step;
    body = `
      <h2>${s.next ? 'What comes next?' : row.ridesWithParent ? 'This step' : 'The first step'}</h2>
      ${row.ridesWithParent ? '' : `<p class="sheet-title">${inline(row.content)}</p>`}
      <form id="step-form" class="stack" data-id="${esc(row.id)}">
        <div class="with-say"><input class="field" id="step-text" data-hold name="step" type="text" value="${esc(value)}" placeholder="One small act to begin with" aria-label="${s.next ? 'The next step' : 'The first step'}" enterkeyhint="done" autocomplete="off" autocapitalize="sentences">${talkButton('step-text', 'the step')}</div>
        <button class="primary" type="submit">Save</button>
        ${s.next && assistant.hasKey ? `<button type="button" data-act="step-find" data-id="${esc(row.id)}">Let Claude find it</button>` : ''}
      </form>`;
  } else if (s.type === 'area') {
    body = `
      <h2>Work or personal</h2>
      <p class="sheet-title">${inline(row.content)}</p>
      <div class="stack">
        <button data-act="area" data-id="${esc(row.id)}" data-area="work">Work</button>
        <button data-act="area" data-id="${esc(row.id)}" data-area="personal">Personal</button>
      </div>`;
  } else if (s.type === 'block') {
    const now = new Date();
    const next = new Date(now.getTime() + 30 * 60000);
    next.setMinutes(next.getMinutes() < 30 ? 30 : 60, 0, 0);
    const startDefault = row.time || `${String(next.getHours()).padStart(2, '0')}:${String(next.getMinutes()).padStart(2, '0')}`;
    const len = row.minutes || 60;
    body = `
      <h2>Block time</h2>
      <p class="sheet-title">${inline(row.content)}</p>
      <form id="block-form" data-id="${esc(row.id)}" class="stack">
        <label>Day<input class="field" type="date" name="day" value="${row.day && row.day > model.today ? row.day : model.today}" min="${model.today}"></label>
        <label>Start<input class="field" type="time" name="time" value="${esc(startDefault)}"></label>
        <fieldset class="lengths"><legend>Length</legend>
          ${[30, 45, 60, 90, 120, 180].map((m) => `<label><input type="radio" name="minutes" value="${m}" ${m === len || (m === 60 && ![30, 45, 60, 90, 120, 180].includes(len)) ? 'checked' : ''}><span>${formatMinutes(m)}</span></label>`).join('')}
        </fieldset>
        <button class="primary" type="submit">Save the block</button>
      </form>`;
  } else if (s.type === 'blocked') {
    body = `
      <h2>Blocked</h2>
      <p class="sheet-title">${inline(row.content)}</p>
      <p>${esc(relativeDay(s.day, model.today))} at ${esc(s.time)} for ${formatMinutes(s.minutes)}. Saved.</p>
      <div class="stack">
        <a class="button" href="${esc(calendarLink(row, s))}" target="_blank" rel="noopener">Add it to Google Calendar</a>
        <button data-act="close-sheet">Close</button>
      </div>`;
  }
  // "Get it moving" and the sheets behind it take the keyboard: see settleQuestion().
  return `<div class="scrim" data-act="close-sheet"></div><div class="sheet${MOVE_SHEETS.includes(s.type) ? ' moving' : ''}" role="dialog" aria-modal="true"${moving(s) ? ' aria-labelledby="sheet-h" tabindex="-1"' : ''}>${body}</div>`;
}

function calendarLink(row, s) {
  const start = new Date(`${s.day}T${s.time}:00`);
  const end = new Date(start.getTime() + s.minutes * 60000);
  const f = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}T${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}00`;
  const text = row.content.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(text)}&dates=${f(start)}/${f(end)}`;
}

function sweepHtml() {
  const s = ui.sweep;
  if (!s) return '';
  const id = s.queue[s.i];
  const row = id ? model.rows.get(id) : null;
  const titles = { carried: 'Carried over', unclear: 'No date yet', area: 'Work or personal', thoughts: 'Thoughts to look at again' };
  if (!row) {
    return `<div class="overlay"><div class="overlay-inner">
      <p class="over-kicker">${titles[s.kind]}</p>
      <h2 class="over-title">All sorted.</h2>
      <p>${plural(s.handled, s.kind === 'thoughts' ? 'thought' : 'task')} decided. Each one has a day and a place.</p>
      <div class="stack"><button class="primary" data-act="sweep-close">Back to ${ui.view === 'ledger' ? 'the Ledger' : 'Now'}</button></div>
    </div></div>`;
  }
  let buttons;
  if (s.kind === 'area') {
    buttons = `<button data-act="sweep-do" data-do="work">Work</button><button data-act="sweep-do" data-do="personal">Personal</button>`;
  } else if (s.kind === 'thoughts') {
    buttons = `
      <button data-act="sweep-do" data-do="task">Make it a task for today</button>
      <button data-act="sweep-do" data-do="month">Keep it for another month</button>
      <button class="soft" data-act="sweep-do" data-do="drop">Let it go</button>`;
  } else {
    buttons = `
      <button data-act="sweep-do" data-do="today">Today</button>
      <button data-act="sweep-do" data-do="tomorrow">Tomorrow</button>
      <button data-act="sweep-do" data-do="week">Next week</button>
      ${s.kind === 'carried' ? '<button data-act="sweep-do" data-do="waiting">Waiting on someone</button>' : ''}
      <button class="soft" data-act="sweep-do" data-do="drop">${row.recurring ? 'Skip this time' : 'Drop it'}</button>`;
  }
  return `<div class="overlay"><div class="overlay-inner">
    <p class="over-kicker">${titles[s.kind]}, ${s.i + 1} of ${s.queue.length}</p>
    <h2 class="over-title">${inline(row.content)}</h2>
    ${s.kind === 'carried' ? `<p>Was set for ${esc(relativeDay(row.day, model.today))}. ${row.deadline ? `Hard deadline ${esc(relativeDay(row.deadline, model.today))}.` : ''}</p>` : ''}
    ${s.kind === 'area' ? `<p>The app guessed ${row.area}.</p>` : ''}
    ${row.description ? `<p class="desc clamp">${block(row.description)}</p>` : ''}
    <div class="stack">${buttons}</div>
    <div class="choices quiet"><button data-act="sweep-do" data-do="skip">Decide later</button><button data-act="sweep-close">Stop</button></div>
  </div></div>`;
}

function startSweep(kind) {
  let queue = [];
  if (kind === 'carried') queue = selectCarried(model.rows, ui.view === 'ledger' ? 'all' : model.mode).map((r) => r.id);
  if (kind === 'unclear') queue = selectUnclear(model.rows).map((r) => r.id);
  if (kind === 'thoughts') queue = selectThoughts(model.rows, model.mode, model.today).due.map((r) => r.id);
  if (kind === 'area') queue = [...model.rows.values()].filter((r) => r.areaGuessed && !r.ridesWithParent).map((r) => r.id);
  ui.sweep = { kind, queue, i: 0, handled: 0, at: Date.now() };
  ui.welcome = null;
  render();
}

// One tap, one task. A second tap that lands on the next task's buttons before they can be read is ignored.
// The clock starts when the sweep or burst opens, so a double tap on the button that opens it does nothing more.
// Something appeared under the finger this very moment, so the tap was meant for what was there before.
const justNow = (at) => Date.now() - (at || 0) < 400;

function tooSoon(step) {
  const now = Date.now();
  if (now - (step.at || 0) < 350) return true;
  step.at = now;
  return false;
}

function sweepDo(what) {
  const s = ui.sweep;
  if (tooSoon(s)) return;
  const id = s.queue[s.i];
  const item = store.item(id);
  const row = model.rows.get(id);
  if (item && row) {
    const setDay = (days) => store.update(id, { due: dueFor(item, addDays(model.today, days)), fixed: days >= 0 }, `Move "${item.content}"`);
    if (what === 'today') setDay(0);
    else if (what === 'tomorrow') setDay(1);
    else if (what === 'week') setDay(7);
    else if (what === 'month') setDay(30);
    else if (what === 'task') store.update(id, { labels: (item.labels || []).filter((l) => l !== LABEL.thought), due: dueFor(item, model.today), fixed: true }, `Make "${item.content}" a task`);
    else if (what === 'waiting') {
      store.update(id, { labels: [...new Set([...(item.labels || []), LABEL.waiting])], due: dueFor(item, addDays(model.today, 3)), fixed: false }, `Waiting: "${item.content}"`);
      noName(id);
    } else if (what === 'drop') {
      if (!row.recurring) store.update(id, { labels: [...new Set([...(item.labels || []), LABEL.dropped])] }, `Drop "${item.content}"`);
      store.close(id, `Drop "${item.content}"`);
    } else if (what === 'work' || what === 'personal') {
      actions.area(id, what);
    }
    if (what !== 'skip') s.handled += 1;
  }
  s.i += 1;
  render();
}

function burstHtml() {
  const b = ui.burst;
  if (!b) return '';
  const id = b.queue[b.i];
  const row = id ? model.rows.get(id) : null;
  if (!row) {
    const mins = Math.max(1, Math.round((Date.now() - b.startedAt) / 60000));
    return `<div class="overlay burst"><div class="overlay-inner">
      <p class="over-kicker">Burst finished</p>
      <h2 class="over-title">${plural(b.done, 'task')} done in ${formatMinutes(mins)}.</h2>
      <p>${b.skipped ? `${plural(b.skipped, 'task')} left for later. They are still on your list.` : 'Nothing was skipped.'}</p>
      <div class="stack"><button class="primary" data-act="burst-close">Back to Now</button></div>
    </div></div>`;
  }
  const left = Math.max(0, Math.round((b.endsAt - Date.now()) / 1000));
  const mm = Math.floor(left / 60);
  const ss = String(left % 60).padStart(2, '0');
  const over = left === 0;
  return `<div class="overlay burst"><div class="overlay-inner">
    <p class="over-kicker">Burst, task ${b.i + 1} of ${b.queue.length}${b.done ? `. ${plural(b.done, 'task')} done.` : ''}</p>
    <h2 class="over-title">${inline(row.content)}</h2>
    <p class="reason">${esc(row.reason)}</p>
    ${row.description ? `<p class="desc clamp">${block(row.description)}</p>` : ''}
    ${claudeLine(row)}
    <p class="clock${over ? ' is-over' : ''}" id="burst-clock" aria-live="off">${over ? 'Time is up. Done, or a bit longer?' : `${mm}:${ss}`}</p>
    <div class="stack">
      <button class="primary" data-act="burst-do" data-do="done">Done, next</button>
      ${over ? '<button data-act="burst-do" data-do="more">5 more minutes</button>' : ''}
      <button data-act="burst-do" data-do="skip">Skip for now</button>
      <button data-act="burst-do" data-do="tomorrow">Not today, move to tomorrow</button>
    </div>
    <div class="choices quiet"><button data-act="burst-close">Stop the burst</button></div>
  </div></div>`;
}

let burstTimer = null;
function startBurst() {
  const now = selectNow(model.rows, model.mode);
  const queue = unfold([...now.top, ...now.rest]).filter((r) => !r.deep).map((r) => r.id);
  if (!queue.length) return;
  ui.burst = { queue, i: 0, done: 0, skipped: 0, startedAt: Date.now(), endsAt: 0, at: Date.now() };
  armBurst();
  clearInterval(burstTimer);
  burstTimer = setInterval(() => {
    if (!ui.burst) return clearInterval(burstTimer);
    const clock = $('#burst-clock');
    const left = Math.max(0, Math.round((ui.burst.endsAt - Date.now()) / 1000));
    if (left === 0 && clock && !clock.classList.contains('is-over')) return render();
    if (clock && left > 0) clock.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    return null;
  }, 1000);
  render();
}
function armBurst() {
  const b = ui.burst;
  const row = model.rows.get(b.queue[b.i]);
  const minutes = row && row.minutes ? row.minutes : settings.burstMinutes;
  b.endsAt = Date.now() + minutes * 60000;
}
function burstDo(what) {
  const b = ui.burst;
  if (tooSoon(b)) return;
  const id = b.queue[b.i];
  const item = store.item(id);
  if (what === 'more') {
    b.endsAt = Date.now() + 5 * 60000;
    return render();
  }
  if (what === 'done' && item) {
    store.close(id);
    bump('done');
    b.done += 1;
  } else if (what === 'tomorrow' && item) {
    store.update(id, { due: dueFor(item, addDays(model.today, 1)), fixed: true }, `Move "${item.content}"`);
    b.skipped += 1;
  } else {
    b.skipped += 1;
  }
  b.i += 1;
  compute();
  if (b.i < b.queue.length) armBurst();
  return render();
}

function welcomeHtml() {
  const w = ui.welcome;
  if (!w) return '';
  const facts = [];
  if (w.added.length) facts.push(`<li><strong>${plural(w.added.length, 'new task')}</strong> arrived while you were away.</li>`);
  if (w.carried.length) facts.push(`<li><strong>${plural(w.carried.length, 'task')}</strong> passed ${w.carried.length === 1 ? 'its' : 'their'} date and moved forward. Nothing was removed.</li>`);
  if (w.deadlines.length) facts.push(`<li><strong>${plural(w.deadlines.length, 'hard deadline')}</strong> in the next 7 days. The first is ${esc(relativeDay(w.deadlines[0].deadline, model.today))}: ${inline(w.deadlines[0].content)}</li>`);
  if (w.nudges.length) facts.push(`<li><strong>${plural(w.nudges.length, 'reply', 'replies')}</strong> to check on.</li>`);
  if (!facts.length) facts.push('<li>Nothing changed while you were away.</li>');
  return `<div class="overlay"><div class="overlay-inner">
    <p class="over-kicker">Away ${plural(w.daysAway, 'day')}</p>
    <h2 class="over-title">Welcome back. Nothing was lost.</h2>
    <p>All ${model.audit.total} open tasks are accounted for. Here is what moved.</p>
    <ul class="facts">${facts.join('')}</ul>
    <div class="stack">
      ${w.carried.length ? `<button class="primary" data-act="sweep" data-kind="carried">Sort the ${plural(w.carried.length, 'carried task')}, about ${Math.max(1, Math.round(w.carried.length / 4))} min</button>` : ''}
      <button class="${w.carried.length ? '' : 'primary'}" data-act="welcome-close">Go to Now</button>
    </div>
  </div></div>`;
}

// ---------- frame ----------

function statusPill() {
  const a = model.audit;
  const p = pillFor({
    state: store.trouble ? store.trouble.state : 'ok',
    outbox: store.outboxCount,
    homeless: a.homeless.length,
    total: a.total,
    counting: store.status.state === 'syncing' && !store.meta.lastSyncAt,
    loaded: Boolean(store.meta.lastSyncAt),
  });
  if (p.still) return `<span class="pill">${esc(p.text)}</span>`;
  const tone = p.tone === 'plain' ? '' : ` ${p.tone}`;
  return `<button class="pill${tone}" data-act="view" data-view="ledger">${p.tone === 'ok' ? '<span class="tick" aria-hidden="true"></span>' : ''}${esc(p.text)}</button>`;
}

// The row of pages, in their order. counts: how many wait behind a tab. The page of the one step shows none.
function tabRow(counts = {}, more = '') {
  const tab = ([view, label]) =>
    `<button class="tab${ui.view === view ? ' is-on' : ''}" data-act="view" data-view="${view}" ${ui.view === view ? 'aria-current="page"' : ''}>${label}${counts[view] ? `<span class="count">${counts[view]}</span>` : ''}</button>`;
  return `<nav class="tabs${more}" aria-label="Screens">
        ${PAGES.map(tab).join('')}
      </nav>`;
}

function frame(content) {
  const { mode, rows, today } = model;
  const waitingDue = selectWaiting(rows, mode, today).filter((w) => w.nudgeDue).length;
  const deepNeeds = selectDeep(rows, mode, today).needsBlock.length;
  const area = ui.captureArea || (mode === 'all' ? autoMode(new Date(), settings) : mode);
  return `
    <div class="shell">
      <header class="bar">
        <div class="modes" role="group" aria-label="Show">
          ${['work', 'personal', 'all'].map((m) => `<button class="mode${mode === m ? ' is-on' : ''}" data-act="mode" data-mode="${m}" aria-pressed="${mode === m}">${m === 'work' ? 'Work' : m === 'personal' ? 'Personal' : 'Both'}</button>`).join('')}
        </div>
        ${statusPill()}
      </header>
      ${tabRow({ waiting: waitingDue, deep: deepNeeds })}
      <main id="main" class="view view-${ui.view}">${content}</main>
      <form class="capture" id="capture-form" autocomplete="off">
        <button type="button" class="cap-area" data-act="cap-area" aria-label="Add as ${area}. Tap to switch.">${area === 'work' ? 'Work' : 'Personal'}</button>
        <input id="capture" type="text" placeholder="${window.matchMedia('(min-width: 30rem)').matches ? 'Add anything. It goes to today.' : 'Add anything'}" aria-label="Add a task. It goes to today." enterkeyhint="done">
        ${talkButton('capture', 'add a task', 'Add')}
        <button type="button" class="cap-claude" data-act="claude-open" aria-label="Tell Claude what to change" title="Tell Claude what to change"><span class="claude-mark"></span><span class="cap-claude-word">Claude</span></button>
      </form>
    </div>`;
}

function signedOut() {
  const old = store.leftover;
  return `
    <div class="gate">
      <h1 class="gate-name">Làm Gì</h1>
      <p class="gate-lede">${old
    ? `Your tasks are moving out of Todoist into your own private sheet. Connect this device once and every open task is copied over.${old.waiting ? ` ${plural(old.waiting, 'change')} still waiting on this device ${old.waiting === 1 ? 'comes' : 'come'} along.` : ''}`
    : 'Get it out of your head. It knows where things go.'}</p>
      <form id="signin-form" class="stack">
        <label>GitHub access token
          <input class="field" id="token" name="token" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_…" required>
        </label>
        ${ui.signInError ? `<p class="fine warn-text" id="signin-error" role="alert">${esc(ui.signInError)}</p>` : ''}
        <button class="primary" type="submit">Connect</button>
        ${tokenHelp()}
        <p class="fine">The token stays on this device and is sent to GitHub and nowhere else.${old ? ' Nothing in Todoist is changed.' : ''}</p>
        <details><summary>My repository has another name</summary>
          <label>Private data repository<input class="field" type="text" name="repo" value="${esc(DEFAULT_REPO)}" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
        </details>
        <button type="button" data-act="demo">Look around with sample tasks</button>
      </form>
    </div>`;
}

function renderToast() {
  const root = $('#toast');
  if (!root) return;
  root.innerHTML = ui.toast
    ? `<div class="toast"><span>${esc(ui.toast.text)}</span>${ui.toast.more ? `<button data-act="toast-more">${esc(ui.toast.more.say)}</button>` : ''}${ui.toast.undo ? `<button data-act="undo"${ui.toast.near ? ' data-near' : ''}>${esc(ui.toast.undoSay || 'Undo')}</button>` : ''}</div>`
    : '';
}

// A background refresh must not wipe a form the user is filling in.
function filling() {
  const active = document.activeElement;
  if (!active || !active.closest) return false;
  // The question has the keyboard so that the page behind it does not. Nothing is being filled in there, but for a day.
  const inSheet = ui.sheet && active.closest('.sheet') && !(moving(ui.sheet) && !/^(INPUT|TEXTAREA)$/.test(active.tagName));
  return Boolean(inSheet || active.closest('#settings-form, #signin-form, #todoist-form, #rekey-form'));
}

function render({ background = false } = {}) {
  const app = $('#app');
  const active = document.activeElement;
  if (background && filling()) return;
  // While Tell Claude is open the list behind it can wait. It is drawn again when the sheet closes.
  if (background && ui.claude) return;
  // The same for words being typed into a question or a correction.
  if (background && active && active.closest && active.closest('.sheet') && active.value) return;
  if (!store.signedIn) {
    stopHearing();
    drawn = null;
    document.body.dataset.mode = 'all';
    document.body.dataset.view = 'gate';
    app.innerHTML = signedOut();
    app.inert = false;
    $('#overlay').innerHTML = '';
    return;
  }
  compute();
  // Finished on another device, or it turned out to be on the list already: the page is empty then, not on to the next.
  // With a sheet open or the five minutes running that would come without a word, so then a line says why.
  if (ui.view === 'one' && ui.card && ![ui.card.id, ui.card.face || ui.card.id].every((id) => model.rows.has(id))) {
    const busy = Boolean(ui.five || moving(ui.sheet));
    blank();
    if (busy) toast(GONE);
  }
  if (ui.sheet && ui.sheet.list && !model.rows.has(ui.sheet.id)) {
    ui.sheet = null;
    toast(GONE);
  }
  hadAlready();
  if (!moving(ui.sheet)) app.inert = false; // before the page is drawn, so that its box can take the keyboard
  document.body.dataset.mode = model.mode;
  document.body.dataset.view = ui.view;
  $('meta[name="theme-color"]').content = ['home', 'one'].includes(ui.view) ? '#FFFFFF' : '#E6ECF2';
  const focused = document.activeElement;
  const keep = focused && (focused.id === 'capture' || focused.id === 'search') ? { id: focused.id, value: focused.value, start: focused.selectionStart } : null;
  const talkOn = focused && focused.dataset ? focused.dataset.talk : '';
  // Under the one thing the keyboard stays on the button it was on, also while a smaller step is being found.
  const oneOn = focused && focused.closest && focused.closest('.one-do') ? focused.dataset.act : '';
  // And in the question over it, on the answer it was on.
  const answerOn = moving(ui.sheet) && focused && focused.closest && focused.closest('#overlay .stack') && focused.dataset.act
    ? `#overlay .stack [data-act="${focused.dataset.act}"]${focused.dataset.days ? `[data-days="${focused.dataset.days}"]` : ''}` : '';
  if ($('#capture')) ui.addDraft = $('#capture').value;
  const meant = $('#fix-words [name="text"]') ? $('#fix-words [name="text"]').value : '';
  const scrollY = window.scrollY;
  const views = { now: viewNow, waiting: viewWaiting, deep: viewDeep, ahead: viewAhead, ledger: viewLedger };
  const html = ui.view === 'home' ? 'home' : ui.view === 'one' ? viewOne() : frame(views[ui.view]());
  const over = burstHtml() || sweepHtml() || welcomeHtml() || claudeHtml() || askHtml() || fixHtml() || sheetHtml();
  if (ui.view === 'home') {
    if (!$('#dump')) {
      app.innerHTML = viewHome();
      setDump(ui.dump);
      if (!over) $('#dump').focus({ preventScroll: true }); // ready to type. A phone may hold its keyboard back until the first touch
    }
    patchHome();
  }
  // A sync that changed nothing on screen leaves the page alone, so it cannot
  // swallow a tap, move the scroll or close something that was open.
  if (background && drawn && drawn.html === html && drawn.over === over) return;
  drawn = { html, over };
  app.style.paddingBottom = ''; // see toggleRow
  if (ui.view !== 'home') app.innerHTML = html;
  if ($('#capture')) $('#capture').value = ui.addDraft;
  if (keep) {
    const el = document.getElementById(keep.id);
    if (el) {
      el.focus();
      try {
        el.setSelectionRange(keep.start, keep.start);
      } catch {
        /* search inputs may not support ranges */
      }
    }
  }
  $('#overlay').innerHTML = over;
  if (answerOn && $(answerOn)) $(answerOn).focus({ preventScroll: true });
  settleQuestion();
  if (oneOn && !over && $(`.one-do [data-act="${oneOn}"]`)) $(`.one-do [data-act="${oneOn}"]`).focus({ preventScroll: true });
  if (meant && $('#fix-words')) $('#fix-words [name="text"]').value = meant;
  markTalk();
  // Someone on a keyboard is still on the button that stops the listening.
  const talkNow = talkOn && document.querySelector(`[data-talk="${talkOn}"]`);
  if (talkNow && (!over || talkNow.closest('#overlay'))) talkNow.focus({ preventScroll: true });
  document.body.classList.toggle('has-overlay', Boolean(over));
  window.scrollTo(0, scrollY);
  renderToast();
}

// ---------- events ----------

// Home is the page on the far left, and the others lie to its right in the order of the tab row: the one step first,
// then the lists. A finger that moves left brings the next page, as in a photo album, and one that moves right the
// one before. That is fixed: which way was once learned from the first swipes (keel.onward) is not read any more.
let swipe = null;
const shown = () => $('.home') || $('.one') || $('#main');

// While the five minutes run there is no page to either side: the clock is only left by its own buttons.
const swipeTo = (dx) => (ui.view === 'one' && ui.five ? undefined : VIEWS[VIEWS.indexOf(ui.view) + (dx < 0 ? 1 : -1)]);

function dropSwipe() {
  const el = shown();
  if (swipe && swipe.on && el) {
    el.style.transition = reducedMotion() ? '' : 'transform 0.18s ease-out';
    el.style.transform = '';
  }
  swipe = null;
}

document.addEventListener('touchstart', (e) => {
  dropSwipe();
  const t = e.touches[0];
  // Not with two fingers, over a sheet, while it listens, in a form being filled in, or with words selected.
  if (e.touches.length > 1 || !store.signedIn || !shown() || $('#overlay').innerHTML || hearing || filling()) return;
  if (e.target.selectionStart !== undefined && e.target.selectionStart !== e.target.selectionEnd) return;
  // On the lists the edge of the screen belongs to the phone's own way back.
  if (ui.view !== 'home' && (t.clientX < 20 || t.clientX > window.innerWidth - 20)) return;
  swipe = { x: t.clientX, y: t.clientY, at: e.timeStamp, on: false, dx: 0, last: [] };
}, { passive: true });

document.addEventListener('touchmove', (e) => {
  if (!swipe) return;
  const t = e.touches[0];
  const dx = t.clientX - swipe.x;
  const dy = t.clientY - swipe.y;
  if (!swipe.on) {
    if (Math.hypot(dx, dy) < 10) return;
    // Up, down or slanting is scrolling, and a finger that rested first is moving the cursor.
    if (Math.abs(dx) < Math.abs(dy) * 1.5 || e.timeStamp - swipe.at > 400) {
      swipe = null;
      return;
    }
    swipe.on = true;
  }
  if (e.cancelable) e.preventDefault();
  swipe.dx = dx;
  swipe.last = [...swipe.last.filter((p) => e.timeStamp - p.at < 100), { x: t.clientX, at: e.timeStamp }];
  const el = shown();
  el.style.transition = 'none';
  el.style.transform = `translateX(${Math.round(swipeTo(dx) ? dx : dx / 5)}px)`;
}, { passive: false });

document.addEventListener('touchend', (e) => {
  if (!swipe || !swipe.on) {
    swipe = null;
    return;
  }
  if (e.cancelable) e.preventDefault(); // a swipe that began on a button does not press it
  const { dx, last } = swipe;
  const speed = last.length > 1 ? (last.at(-1).x - last[0].x) / Math.max(1, last.at(-1).at - last[0].at) : 0;
  const to = swipeTo(dx);
  const meant = Math.abs(dx) > window.innerWidth * 0.3 || (Math.abs(dx) > 30 && speed * Math.sign(dx) > 0.3);
  if (!to || !meant) {
    dropSwipe();
    return;
  }
  swipe = null;
  const before = shown();
  before.style.transform = '';
  turnTo(to, { swiped: true });
  ui.flipAt = Date.now();
  shown().style.setProperty('--from', `${-Math.sign(dx) * 3}rem`);
  shown().classList.add('comes-in');
}, { passive: false });
document.addEventListener('touchcancel', dropSwipe);

// A second tap on the same spot. A tap on the page of the one thing, or in a sheet over it, can change what lies under
// the finger: a sheet closes, the clock stops, another step comes. The second half of a double tap would then be for
// something nobody has read. So for one second from that first tap, a tap close to its spot does nothing when what lies
// there now is something else than what was tapped. A tap anywhere else counts at once, and so does the same button
// again. This is the one place for it, for whatever changed the page and however: nothing has to report that it did.
// On the lists it is the same for the sheets that ask who takes it, and for the buttons that are marked data-near:
// handing a task over or passing it on takes its row away, and the next row comes up under the finger. So does Done, and
// opening a row brings its options up close to the words.
// Done in those options is marked data-own as well: it takes a tap of its own. Whatever button was tapped before, close
// by and within that second, and brought it there (the last step ticked above it, Undo in a message that lay on it),
// the second half of that tap does not finish the task.
// A key is not a tap (it has no count in detail).
const TAP_AGAIN = 1000;
const TAP_NEAR = 40; // px. A finger does not come down twice on the same point, and the next button is further off than this
let tapped = null;
// Where the finger came down. A phone moves the click onto the button next to the finger, so the click itself can say
// it was further off than the finger was.
// A click that no finger or mouse made has only its own place, and not that of the touch before it.
let finger = null;
document.addEventListener('pointerdown', (e) => { finger = { x: e.clientX, y: e.clientY }; }, true);
const touchedAt = (e) => finger || { x: e.clientX, y: e.clientY };
const sameSpot = (e) => Date.now() - tapped.at < TAP_AGAIN && Math.hypot(touchedAt(e).x - tapped.x, touchedAt(e).y - tapped.y) < TAP_NEAR;
document.addEventListener('click', (e) => {
  if (!e.detail) return;
  const el = e.target.closest('[data-act], a[href], button, label');
  const does = el ? [el.dataset.act || (el.form && el.form.id) || el.tagName, el.dataset.id, el.dataset.days, el.getAttribute('href')].join(' ') : '';
  const again = tapped && sameSpot(e);
  const at = touchedAt(e);
  finger = null;
  if (again && does && does !== tapped.does && (tapped.near || ui.view === 'one' || (tapped.does && 'own' in el.dataset))) {
    e.preventDefault(); // a link is not followed and a form is not sent
    e.stopImmediatePropagation();
    return;
  }
  tapped = { ...at, at: Date.now(), does, near: Boolean(el) && el.tagName !== 'LABEL' && (ui.view === 'one' || Boolean(moving(ui.sheet)) || 'near' in el.dataset) };
}, true);

// A phone does not let a page bring up the keyboard by itself, so the first touch anywhere on Home does it.
// Where the box already has the cursor but no keyboard came, the cursor is taken off and put back within the touch.
let held = false;
document.addEventListener('pointerdown', () => {
  held = coarse() && Boolean(document.activeElement) && document.activeElement.id === 'dump' && !document.documentElement.classList.contains('kb-up');
});
document.addEventListener('click', (e) => {
  if (!$('#dump') || !e.target.closest('.home') || e.target.closest('button, a') || ui.talking || String(window.getSelection())) return;
  if (held) $('#dump').blur();
  $('#dump').focus();
});

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  if (justNow(ui.flipAt)) { // the page has just changed under the finger
    if (el.tagName === 'A') e.preventDefault();
    return;
  }
  const act = el.dataset.act;
  const id = el.dataset.id;
  const closeSheet = () => {
    ui.sheet = null;
  };
  switch (act) {
    case 'view': {
      // By keyboard on a tab of the row: the row is drawn again, and the keyboard stays on that tab in the new one.
      const onTab = !e.detail && el.classList.contains('tab') && document.activeElement === el;
      turnTo(el.dataset.view);
      const tab = onTab && $(`.tabs .tab[data-view="${ui.view}"]`);
      if (tab) tab.focus({ preventScroll: true });
      break;
    }
    case 'home-go':
      homeGo();
      break;
    case 'what-now':
      askOne('line');
      break;
    case 'line-switch': {
      const u = use();
      local.set('keel.use', { ...u, ignored: mayOffer(u) ? IGNORED_MOST : 0 });
      render();
      break;
    }
    case 'one-back':
      blank();
      render();
      break;
    case 'one-about':
      ui.about = !ui.about;
      render();
      break;
    case 'one-stuck': {
      // "I'm stuck": nothing changes until something is chosen in the sheet.
      const row = ui.view === 'one' && ui.card && model.rows.get(ui.card.id);
      if (!row || ui.tiny || ui.sheet || justNow(ui.cardAt) || ui.leaving.size) break;
      const step = stepOf(shownFace(row, model.rows, cardMemory()));
      count({ why: 1, mvNone: 1 });
      ui.sheet = { type: 'move', id: row.id, at: Date.now(), step, spot: spotOf(el), rested: false, fall: 'mvNone', from: 'one-stuck' };
      ui.toast = null; // Undo for the one before would bring that one back under this sheet
      renderToast();
      render();
      break;
    }
    case 'one-place':
    case 'one-plan':
      // A link: the browser opens it. The card has just changed under the finger: then the tap was for the one before.
      if (justNow(ui.cardAt)) e.preventDefault();
      break;
    case 'one-hand': {
      const row = ui.view === 'one' && ui.card && model.rows.get(ui.card.id);
      if (!row || ui.tiny || justNow(ui.cardAt) || ui.leaving.size) break;
      const face = shownFace(row, model.rows, cardMemory());
      // Changed since it was drawn: the tap was for what was on the screen.
      if (`${row.id} ${face.id} ${face.text}` !== ui.cardWas) {
        render();
        break;
      }
      if (!actions.hand(row.id)) render(); // the switch was turned off in another window: the button goes
      break;
    }
    case 'one-take':
      if (ui.card && !justNow(ui.cardAt) && model.rows.has(ui.card.id)) actions.takeBack(holds(model.rows.get(ui.card.id), model.rows.get(ui.card.face)).id);
      break;
    case 'hand': // in the options of a task in the lists, where they stay
      if (!actions.hand(id)) render(); // it changed on another device, or the switch was turned off in another window
      break;
    case 'card-hand': {
      const row = ui.card && model.rows.get(ui.card.id);
      if (!row || justNow(ui.cardAt) || ui.leaving.size) break;
      const face = shownFace(row, model.rows, cardMemory());
      if (`${row.id} ${face.id} ${face.text}` !== ui.cardWas || !actions.hand(row.id)) render();
      break;
    }
    case 'pass': { // there too
      const row = model.rows.get(id);
      if (!row || !canPass(row, model.rows)) {
        render();
        break;
      }
      ui.sheet = passSheet({ id, list: true, step: row.content, at: Date.now(), spot: spotOf(el), by: `[data-act="pass"][data-id="${CSS.escape(id)}"]` });
      ui.toast = null; // Undo for the one before would change the list under this sheet
      renderToast();
      render();
      break;
    }
    case 'move-pass':
      if (!ui.sheet || justOpened(ui.sheet)) break;
      ui.sheet = passSheet(nextSheet('pass', el));
      render();
      break;
    case 'pass-else':
      if (!ui.sheet || justOpened(ui.sheet)) break;
      ui.sheet = !ui.sheet.all && people().length > IN_VIEW ? nextSheet('pass', el, { all: true }) : nextSheet('person', el, { draft: newPerson() });
      render();
      break;
    case 'pass-to': {
      const person = !ui.sheet || justOpened(ui.sheet) ? null : people().find((p) => p.id === id);
      if (!person || !passOn(el, person)) e.preventDefault();
      break;
    }
    case 'person-go': {
      readDraft();
      const { person, ...wrong } = !ui.sheet || justOpened(ui.sheet) ? {} : readPerson(ui.sheet.draft);
      if (person) el.target = person.how === 'whatsapp' ? '_blank' : '';
      if (wrong.problem) personProblem(wrong);
      if (!person || !passOn(el, person)) e.preventDefault();
      break;
    }
    case 'person-edit': {
      const was = people().find((p) => p.id === id);
      if (was) ui.sheet = { type: 'person', id, edit: id, draft: { name: was.name, how: was.how, to: was.to }, at: Date.now(), spot: spotOf(el), by: `[data-act="person-edit"][data-id="${CSS.escape(id)}"]` };
      render();
      break;
    }
    case 'person-remove': {
      const was = people().find((p) => p.id === id);
      if (was) {
        keepPeople(people().filter((p) => p.id !== id));
        toast(`${was.name} was removed.`, () => {
          keepPeople(readPeople([was, ...people()]));
          render();
        }, null, { near: true });
      }
      render();
      break;
    }
    case 'take-back':
      actions.takeBack(id);
      break;
    case 'pickup-switch':
      local.set('keel.pickup', !pickupOn());
      render();
      $('[data-act="pickup-switch"]').focus({ preventScroll: true });
      break;
    case 'move-hand': {
      if (!ui.sheet || justOpened(ui.sheet)) break;
      const sheet = ui.sheet;
      if (!stillThat(sheet)) {
        notThat(sheet);
        break;
      }
      unrest(sheet); // with Claude it is not offered anyway, and when it is back it is their turn at once
      answered('mvClaude');
      closeSheet();
      if (!actions.hand(sheet.id)) render();
      break;
    }
    case 'move-smaller': {
      if (!ui.sheet || justOpened(ui.sheet)) break;
      if (!stillThat(ui.sheet)) {
        notThat(ui.sheet);
        break;
      }
      // It stays on the page and gets smaller, so it does not rest after all.
      unrest(ui.sheet);
      answered('whyBig');
      closeSheet();
      render();
      smaller();
      break;
    }
    case 'move-ways':
    case 'move-nottoday':
      if (!ui.sheet || justOpened(ui.sheet)) break;
      ui.sheet = nextSheet(act === 'move-ways' ? 'ways' : 'nottoday', el);
      render();
      break;
    case 'move-notnow': {
      // After "I'm stuck": this is the "Not now", said here.
      if (!ui.sheet || justOpened(ui.sheet)) break;
      const sheet = ui.sheet;
      answered('whyNotNow');
      closeSheet();
      if (ui.card && ui.card.id === sheet.id) actions.rest(sheet.id);
      else render();
      break;
    }
    case 'ways-five': {
      if (!ui.sheet || justOpened(ui.sheet)) break;
      const sheet = ui.sheet;
      if (!stillThat(sheet)) {
        notThat(sheet);
        break;
      }
      const row = model.rows.get(sheet.id);
      unrest(sheet);
      answered('mvFive');
      closeSheet();
      startFive(row, shownFace(row, model.rows, cardMemory()));
      render();
      $('[data-act="five-stop"]').focus({ preventScroll: true });
      break;
    }
    case 'ways-first':
    case 'ways-talk':
      if (!ui.sheet || justOpened(ui.sheet)) break;
      ui.sheet = nextSheet(act === 'ways-first' ? 'first' : 'talk', el);
      render();
      break;
    case 'ways-cal': {
      // A link to a new event in Google Calendar, filled in. The app sends nothing and the task does not change.
      if (!ui.sheet || justOpened(ui.sheet)) {
        e.preventDefault();
        break;
      }
      const sheet = ui.sheet;
      answered('mvCal');
      // After the browser has taken the link: a link that is gone from the page may not be followed.
      setTimeout(() => {
        if (ui.sheet === sheet) closeMoving();
      }, 0);
      break;
    }
    case 'five-stop':
    case 'five-on':
      endFive();
      break;
    case 'five-end':
      ui.last = null;
      blank();
      render();
      break;
    case 'sort-undo':
      ui.fix = null;
      sorter.undo(el.dataset.entry);
      render();
      toast('Put back the way you typed it.');
      break;
    case 'sort-retry':
      sorter.resume();
      break;
    case 'sort-change':
      {
        const line = Number(el.dataset.line);
        const entry = sorter.find(el.dataset.entry);
        if (entry && entry.lines[line]) openClaude(entry.lines[line].title, { from: { entry: entry.id, line } });
      }
      break;
    case 'sort-ignore': {
      const back = sorter.settle(el.dataset.entry, Number(el.dataset.line));
      render();
      if (back) toast('Left as it was.', back);
      break;
    }
    case 'sort-again':
      sorter.again(el.dataset.entry);
      render();
      break;
    case 'claude-connect':
      openClaude('', { setup: true });
      break;
    case 'ask':
      ui.ask = el.dataset.entry;
      ui.asked.add(ui.ask);
      render();
      break;
    case 'ask-close':
      ui.ask = null;
      render();
      break;
    case 'ask-answer':
      ui.ask = null;
      sorter.answer(el.dataset.entry, el.dataset.text);
      render();
      break;
    case 'ask-decide':
      ui.ask = null;
      sorter.decide(el.dataset.entry);
      render();
      break;
    case 'fix': {
      const entry = sorter.find(el.dataset.entry);
      const line = entry && entry.lines.find((l) => l.id && sorter.taskNow(l.id) && sorter.taskNow(l.id).id === id);
      if (!line) break;
      ui.fix = { entry: entry.id, id, lineId: line.id };
      render();
      break;
    }
    case 'fix-close':
      closeFix();
      break;
    case 'fix-drop':
      ui.fix = null;
      actions.drop(id);
      render();
      break;
    case 'make-task':
      actions.makeTask(id);
      break;
    case 'forget':
      store.forget(id);
      toast('Forgotten.');
      break;
    case 'all-lessons':
      ui.allLessons = true;
      render();
      break;
    case 'mode':
      setMode(el.dataset.mode);
      break;
    case 'toggle':
      toggleRow(el, id, !e.detail);
      break;
    case 'all':
      ui.allOpen = !ui.allOpen;
      ui.flipAt = Date.now();
      render();
      break;
    case 'rest':
      ui.restOpen = !ui.restOpen;
      render();
      break;
    case 'done':
      actions.done(id);
      break;
    case 'move':
      if (justOpened(ui.sheet)) break;
      if (moving(ui.sheet) === id) answered('whyDay');
      closeSheet();
      offOne(id);
      render();
      actions.move(id, addDays(model.today, Number(el.dataset.days)));
      break;
    case 'waiting':
      if (justOpened(ui.sheet)) break;
      if (moving(ui.sheet) === id) answered('whyWaiting');
      closeSheet();
      offOne(id);
      actions.waiting(id);
      break;
    case 'not-waiting':
      actions.notWaiting(id);
      break;
    case 'confirm-waiting':
      actions.confirmWaiting(id);
      break;
    case 'nudged':
      actions.nudged(id);
      break;
    case 'deep':
      actions.deep(id, el.dataset.on === '1');
      break;
    case 'drop':
      if (justOpened(ui.sheet)) break;
      // A repeating task is not dropped: this time is skipped, and the Ledger says so.
      if (moving(ui.sheet) === id) answered(model.rows.get(id) && model.rows.get(id).recurring ? 'whySkipped' : 'whyDropped');
      closeSheet();
      offOne(id);
      render();
      actions.drop(id);
      break;
    case 'area':
      closeSheet();
      actions.area(id, el.dataset.area);
      break;
    case 'sheet-later':
      ui.sheet = { type: 'later', id };
      render();
      break;
    case 'sheet-area':
      ui.sheet = { type: 'area', id };
      render();
      break;
    case 'sheet-block':
      ui.sheet = { type: 'block', id };
      render();
      break;
    case 'close-sheet': {
      if (justOpened(ui.sheet)) break; // the second half of a double tap
      if (moving(ui.sheet)) {
        closeMoving(); // no answer is an answer: just not now
        break;
      }
      // Closed without a word after a step was done: Claude finds the next one.
      const next = ui.sheet && ui.sheet.type === 'step' && ui.sheet.next ? ui.sheet.id : null;
      closeSheet();
      render();
      if (next) sorter.findStep(next);
      break;
    }
    case 'place-again':
      sorter.placeAgain();
      render();
      toast('Claude is looking at them again.');
      break;
    case 'step-find':
      if (ui.sheet && justNow(ui.sheet.at)) break;
      closeSheet();
      render();
      sorter.findStep(id);
      toast('Claude is finding the next step.');
      break;
    case 'sheet-step':
      ui.sheet = { type: 'step', id, at: Date.now() };
      render();
      if ($('#step-form')) $('#step-form [name="step"]').focus();
      break;
    case 'card-done': {
      const row = ui.card && model.rows.get(ui.card.id);
      if (!row || justNow(ui.cardAt)) break;
      const face = shownFace(row, model.rows, cardMemory());
      // The night or another window has changed it since it was drawn. Done is only for what was on the screen.
      if (`${row.id} ${face.id} ${face.text}` !== ui.cardWas) {
        render();
        break;
      }
      // Alone on its page the step is what gets done, in one tap. Whether that was all of it is said in passing.
      if (face.part && ui.view === 'one') actions.stepDone(face.id, Boolean(face.whole));
      else if (face.part) {
        ui.sheet = { type: 'part', id: face.id, tiny: Boolean(face.whole), at: Date.now() };
        render();
      } else actions.done(face.id, face.of && face.id === row.id ? { say: `Done: ${clipped(row.content, 60)}` } : {}); // the big words were only its first step
      break;
    }
    case 'card-rest': {
      if (!ui.card || justNow(ui.cardAt) || ui.leaving.size) break;
      const row = model.rows.get(ui.card.id);
      // This step was turned down before: on the page it was asked for on, the question what is in the way comes with it.
      const ask = Boolean(row) && ui.view === 'one' && asksWhy(cardMemory(), row.id, stepOf(shownFace(row, model.rows, cardMemory())));
      const at = el.getBoundingClientRect();
      actions.rest(ui.card.id, { ask, spot: ask ? { left: at.left, right: at.right, top: at.top, bottom: at.bottom } : null });
      break;
    }
    case 'why-day':
      if (!ui.sheet || justOpened(ui.sheet)) break;
      ui.sheet = { ...ui.sheet, type: 'later', at: Date.now(), why: true }; // closed without a day, nothing more happens
      render();
      break;
    case 'part-all':
      if (ui.sheet && justNow(ui.sheet.at)) break;
      closeSheet();
      render();
      actions.done(id);
      break;
    case 'part-more':
      if (ui.sheet && justNow(ui.sheet.at)) break;
      {
        const { tiny } = ui.sheet || {};
        closeSheet();
        actions.stepDone(id, tiny);
      }
      if ($('#step-form')) $('#step-form [name="step"]').focus();
      break;
    case 'bundle':
      if (ui.bundles.has(el.dataset.key)) ui.bundles.delete(el.dataset.key);
      else ui.bundles.add(el.dataset.key);
      render();
      break;
    case 'unbundle':
      actions.unbundle(id);
      break;
    case 'claude': {
      const row = model.rows.get(id);
      if (!row || !row.claude) break;
      const c = row.claude;
      if (c.phrase && navigator.clipboard) navigator.clipboard.writeText(c.phrase).catch(() => {});
      toast(c.phrase ? `Copied “${c.phrase}”. Paste it${c.project ? ` in ${c.project}` : ''}.` : 'Opening Claude.');
      window.open(c.url || 'https://claude.ai/', '_blank', 'noopener');
      break;
    }
    case 'sweep':
      startSweep(el.dataset.kind);
      break;
    case 'sweep-do':
      sweepDo(el.dataset.do);
      break;
    case 'sweep-close':
      ui.sweep = null;
      render();
      break;
    case 'burst':
      startBurst();
      break;
    case 'burst-do':
      burstDo(el.dataset.do);
      break;
    case 'burst-close':
      ui.burst = null;
      clearInterval(burstTimer);
      render();
      break;
    case 'away':
      ui.welcome = awayFacts();
      local.set(AWAY, null);
      render();
      break;
    case 'welcome-close':
      ui.welcome = null;
      go('now');
      render();
      break;
    case 'welcome-preview': {
      const all = [...model.rows.values()].filter((r) => !r.ridesWithParent);
      ui.welcome = {
        daysAway: 4,
        added: all.filter((r) => r.addedAt && Date.now() - new Date(r.addedAt).getTime() < 4 * 86400000),
        carried: selectCarried(model.rows),
        deadlines: all.filter((r) => r.deadline && diffDays(r.deadline, model.today) >= 0 && diffDays(r.deadline, model.today) <= 7).sort((a, b) => a.deadline.localeCompare(b.deadline)),
        nudges: selectWaiting(model.rows, 'all', model.today).filter((w) => w.nudgeDue),
      };
      render();
      break;
    }
    case 'cap-area': {
      const mode = model.mode;
      const cur = ui.captureArea || (mode === 'all' ? autoMode(new Date(), settings) : mode);
      ui.captureArea = cur === 'work' ? 'personal' : 'work';
      render();
      $('#capture').focus();
      break;
    }
    case 'undo': {
      const said = ui.toast;
      if (said && said.undo) said.undo();
      if (ui.toast === said) ui.toast = null; // an Undo that could not be done says so in its place
      renderToast();
      break;
    }
    case 'toast-more': {
      const more = ui.toast && ui.toast.more;
      ui.flipAt = Date.now(); // Undo comes up in the same place, under the second half of a double tap
      ui.toast = null;
      renderToast();
      if (more) more.act();
      break;
    }
    case 'recount':
      store.refresh({ full: true }).then(() => toast(store.trouble ? 'The sheet could not be checked.' : 'Checked. This is what the sheet holds.'));
      break;
    case 'sync-retry':
      store.refresh().then(() => {
        toast(store.trouble ? 'Still not syncing. Nothing here is lost.' : 'Back in sync.');
        if (welcomeHeld) checkWelcome();
      });
      break;
    case 'todoist-off':
      if (window.confirm(store.meta.lastSyncAt ? 'Stop checking Todoist? Tasks added there from now on will not show up here. The Todoist key is taken off this device.' : 'Go on without the tasks in Todoist? They stay there, and you can copy them later from Settings.')) store.stopCopying();
      break;
    case 'signout':
      if (window.confirm(store.isDemo ? 'Leave the sample tasks?' : 'Disconnect this device? Your tasks stay in your sheet on GitHub. Changes not yet sent from this device would be lost.')) {
        store.signOut();
        sync.disconnect();
        sorter.clear();
        setDump('');
        ui.addDraft = '';
        ui.ask = null;
        ui.fix = null;
        go('home');
        render();
      }
      break;
    case 'demo':
      store.startDemo().then(() => render());
      break;
    case 'sync-now':
      sync.sync().then((st) => {
        if (st.state === 'idle') toast('Settings are in sync.');
        render();
      });
      break;
    case 'claude-open': {
      // Words already typed in the Add box go straight to Claude.
      const box = $('#capture');
      const typed = box ? box.value.trim() : '';
      if (box) box.value = '';
      openClaude(typed);
      break;
    }
    case 'claude-close':
      closeClaude();
      break;
    case 'claude-stop':
      if (ui.claude && ui.claude.stop) ui.claude.stop.abort();
      break;
    case 'box-talk':
      if (moving(ui.sheet) && justOpened(ui.sheet)) break; // the sheet has just come up under the finger
      boxTalk(el.dataset.talk);
      break;
    case 'claude-talk':
      hear();
      break;
    case 'claude-apply':
      applyClaude();
      break;
    case 'claude-again':
      if (ui.claude) {
        ui.claude.phase = 'ask';
        render();
        if ($('#claude-text')) $('#claude-text').focus();
      }
      break;
    case 'claude-forget':
      if (window.confirm('Remove the Claude API key from this device?')) {
        assistant.forgetKey();
        render();
      }
      break;
    default:
      break;
  }
});

document.addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.target;
  if (ui.talkIn) stopHearing(); // sent by hand while it was listening
  if (form.querySelector('[data-talk]')) {
    ui.sent[form.querySelector('[data-talk]').dataset.talk] = Date.now();
    ui.kept = null;
  }
  if (form.id === 'dump-form') {
    stopHearing();
    sendDump();
  } else if (form.id === 'ask-form') {
    const words = String(new FormData(form).get('text') || '').trim();
    if (!words) return;
    ui.ask = null;
    sorter.answer(form.dataset.entry, words);
    render();
  } else if (form.id === 'fix-words') {
    const words = String(new FormData(form).get('text') || '').trim();
    if (!words) return;
    ui.fix = null;
    sorter.correct(form.dataset.entry, words);
    render();
  } else if (form.id === 'step-form') {
    const { next, at } = ui.sheet || {};
    const words = String(new FormData(form).get('step') || '').trim();
    if (justNow(at) && words === form.step.defaultValue.trim()) return; // nothing typed yet: the second half of a double tap
    ui.sheet = null;
    if (words) actions.step(form.dataset.id, words, next);
    else if (next) sorter.findStep(form.dataset.id);
    render();
  } else if (form.id === 'first-form' || form.id === 'talk-form') {
    const sheet = ui.sheet;
    const words = String(new FormData(form).get(form.id === 'first-form' ? 'first' : 'said') || '').replace(/\s+/g, ' ').trim();
    if (!sheet || justOpened(sheet) || !words) return; // nothing to go on, or the second half of a double tap
    if (!stillThat(sheet)) {
      notThat(sheet, words);
      return;
    }
    unrest(sheet);
    answered(form.id === 'first-form' ? 'mvFirst' : 'mvTalk');
    ui.sheet = null;
    if (form.id === 'first-form') actions.first(sheet.id, ui.card.face || sheet.id, words);
    else {
      render();
      smaller(words);
    }
  } else if (form.id === 'person-form') {
    // Only one that is being changed is sent like this. For the others the button is a link: see person-go.
    const sheet = ui.sheet;
    if (!sheet || !sheet.edit || justOpened(sheet)) return;
    readDraft();
    const { person, ...wrong } = readPerson(sheet.draft);
    if (!person) {
      personProblem(wrong);
      return;
    }
    const kept = keepPeople(withPerson(people(), person, { id: sheet.edit }));
    ui.sheet = null;
    render();
    toast(kept ? 'Saved.' : 'This device could not keep that.');
  } else if (form.id === 'teach-form') {
    const words = String(new FormData(form).get('text') || '').trim();
    if (!words) return;
    store.learn(words);
    render();
    toast('Claude will remember that.');
  } else if (form.id === 'capture-form') {
    const input = $('#capture');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    actions.capture(text, ui.spoken === 'capture' ? 'voice' : 'typed');
    markTalk();
    if (!ui.spoken) $('#capture').focus();
  } else if (form.id === 'signin-form') {
    const data = new FormData(form);
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    button.textContent = 'Connecting…';
    drawn = null;
    store.signIn(data.get('token'), String(data.get('repo') || '')).then((res) => {
      ui.signInError = res.ok ? '' : res.message;
      if (res.ok) sync.connect(res.cfg);
      render();
      if (!res.ok && $('#token')) $('#token').focus();
      if (res.ok) sorter.run(); // the tasks that are there already want a place too, not only from the next visit on
    });
  } else if (form.id === 'todoist-form') {
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    button.textContent = 'Copying…';
    drawn = null;
    ui.todoistError = '';
    store.copyWith(new FormData(form).get('key')).then((res) => {
      ui.todoistError = res.ok ? '' : `${res.message}. Nothing was copied.`;
      if (res.ok) toast('Copied. Your open tasks are all here.');
      render();
      if (res.ok) sorter.run();
    });
  } else if (form.id === 'rekey-form') {
    if (ui.rekeyBusy) return;
    const value = String(new FormData(form).get('token') || '');
    // Kept in ui, not only on the button, so a redraw in the middle still shows that a check is running.
    ui.rekeyBusy = true;
    ui.rekeyError = '';
    render();
    const shown = (res) => {
      // Disconnected while the check was running: this device has no token now, so say nothing about one.
      if (res.state === 'signedout') return;
      if (res.swapped) sync.rekey(res.cfg);
      if (res.ok) toast('New token accepted.');
      else if (res.swapped && res.state === 'auth') ui.rekeyError = `${res.message}. Nothing here is lost.`;
      else if (res.swapped) toast('New token accepted. The sync has not finished yet.');
      else ui.rekeyError = `${res.message.replace(/\.$/, '')}. The token was not changed.`;
    };
    store.replaceToken(value)
      .then(shown)
      .finally(() => {
        ui.rekeyBusy = false;
        render();
        if (welcomeHeld) checkWelcome();
        // Put the cursor back in the field, so the reason is read out and another key can be pasted at once.
        const again = $('#rekey-form input[name="token"]');
        if (again && ui.rekeyError) again.focus();
        else if (ui.rekeyError) {
          // The box is not on screen any more (the connection dropped, or another tab is open):
          // say it once here, and do not keep the reason for the next time the box shows.
          toast(ui.rekeyError);
          ui.rekeyError = '';
        }
      });
  } else if (form.id === 'block-form') {
    const data = new FormData(form);
    const id = form.dataset.id;
    const day = data.get('day');
    const time = data.get('time');
    const minutes = Number(data.get('minutes'));
    if (!day || !time) return;
    actions.block(id, day, time, minutes);
    ui.sheet = { type: 'blocked', id, day, time, minutes };
    render();
  } else if (form.id === 'settings-form') {
    const data = new FormData(form);
    settings.workStart = data.get('workStart') || settings.workStart;
    settings.workEnd = data.get('workEnd') || settings.workEnd;
    settings.personalWords = data.get('personalWords') || '';
    saveSettings();
    sync.changed();
    toast(sync.connected ? 'Settings saved. They sync to your other devices.' : 'Settings saved.');
    render();
  } else if (form.id === 'claude-form') {
    askClaude($('#claude-text').value);
  } else if (form.id === 'claude-key-form') {
    const c = ui.claude;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    button.textContent = 'Checking the key…';
    drawn = null;
    assistant.saveKey($('#claude-key').value)
      .then((res) => {
        toast(res.checked ? 'Claude is ready on this device.' : 'Key saved. It will be checked on the first request.');
        sorter.resume();
        if (ui.claude !== c) return;
        if (c.forSorting) {
          closeClaude();
          return;
        }
        c.phase = 'ask';
        c.error = '';
        render();
        if (c.draft) askClaude(c.draft);
        else focusClaude();
      })
      .catch((err) => {
        if (ui.claude !== c) return;
        c.error = err.message;
        render();
        focusClaude();
      });
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'dump') {
    keepDraft(e.target.value);
    fitDump();
    // Typing takes over from talking. Otherwise the next word heard would write over what was typed.
    if (ui.talking) {
      stopHearing();
      render();
    }
  } else if (e.target.id === 'search') {
    if (ui.talkIn === 'search') stopHearing();
    ui.search = e.target.value;
    render();
  } else if (e.target.id === 'claude-text' && ui.claude) {
    ui.claude.draft = e.target.value;
  } else {
    if (ui.talkIn && ui.talkIn === e.target.id) stopHearing(); // here too, typing takes over from talking
    if (e.target.id !== 'capture' && document.querySelector(`[data-talk="${e.target.id}"]`)) keepWords(e.target.id);
    markTalk();
  }
});

document.addEventListener('change', (e) => {
  if (e.target.form && e.target.form.id === 'fix-form' && ui.fix) {
    const { name, value } = e.target;
    const patch = {
      side: { side: value },
      thought: { thought: value === 'yes' },
      impact: { impact: Number(value) },
      urgent: { urgent: Number(value) },
      day: { day: addDays(model.today, Number(value)) },
      date: value ? { day: value } : {},
    }[name] || {};
    sorter.fix(ui.fix.entry, ui.fix.id, patch);
    render();
    const again = document.querySelector(['date', 'impact', 'urgent'].includes(name) ? `#fix-form [name="${name}"]` : `#fix-form [name="${name}"]:checked`);
    if (again) again.focus();
  } else if (e.target.form && e.target.form.id === 'person-form' && e.target.name === 'how') {
    readDraft();
    const box = $('#person-to');
    const how = e.target.value;
    box.placeholder = toWords(how);
    box.setAttribute('aria-label', toWords(how));
    box.inputMode = how === 'email' ? 'email' : 'tel';
    $('#person-error').textContent = '';
  } else if (e.target.id === 'pick-day' && e.target.value) {
    const id = e.target.dataset.id;
    if (moving(ui.sheet) === id) answered('whyDay');
    ui.sheet = null;
    offOne(id);
    render();
    actions.move(id, e.target.value);
  } else if (e.target.dataset.step && ui.claude) {
    // Leave a proposed change out, or put it back in.
    const c = ui.claude;
    const i = Number(e.target.dataset.step);
    if (e.target.checked) c.off.delete(i);
    else c.off.add(i);
    const n = c.steps.filter((s, j) => s.ok && !c.off.has(j)).length;
    const go = $('#claude-apply');
    go.textContent = applyLabel(n);
    go.disabled = n === 0;
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (ui.claude) {
      closeClaude();
    } else if (ui.ask) {
      ui.ask = null;
      render();
    } else if (ui.fix) {
      closeFix();
    } else if (moving(ui.sheet)) {
      closeMoving();
    } else if (ui.sheet) {
      const next = ui.sheet.type === 'step' && ui.sheet.next ? ui.sheet.id : null;
      ui.sheet = null;
      render();
      if (next) sorter.findStep(next);
    } else if (ui.five) {
      endFive();
    } else if (ui.view === 'one') {
      blank();
      render();
    }
    return;
  }
  // The same on Home: Enter saves the thought.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.target.id === 'dump') {
    e.preventDefault();
    stopHearing();
    sendDump();
    return;
  }
  // Enter sends what was typed to Claude. Shift and Enter starts a new line.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.target.id === 'claude-text') {
    e.preventDefault();
    askClaude(e.target.value);
    return;
  }
  // In the form for somebody new Enter goes from the name to the number, and from there it is the button, which is a link.
  if (e.key === 'Enter' && !e.isComposing && $('#person-go') && /^person-(name|to)$/.test(e.target.id)) {
    e.preventDefault();
    if (e.target.id === 'person-name' && !$('#person-to').value.trim()) $('#person-to').focus();
    else $('#person-go').click();
    return;
  }
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
  // A thought that comes while the one thing is open goes on the empty page, from its first letter.
  if (ui.view === 'one' && !typing && !$('#overlay').innerHTML && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.length === 1 && e.key !== ' ') {
    blank();
    render();
    return;
  }
  // On Home whatever is typed lands in the box, wherever the cursor was.
  if (!typing && $('#dump') && !$('#overlay').innerHTML && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.length === 1 && e.key !== ' ') {
    $('#dump').focus();
    return;
  }
  // Not while the question is open: the keys for a new thought and for Tell Claude belong to the page behind it.
  if (typing || e.metaKey || e.ctrlKey || e.altKey || !store.signedIn || ui.burst || ui.sweep || ui.claude || ui.ask || ui.fix || moving(ui.sheet)) return;
  if (e.key === 'n' || e.key === '/') {
    e.preventDefault();
    ($('#dump') || $('#capture')).focus();
  } else if (e.key === 'c') {
    e.preventDefault();
    openClaude();
  }
});

// ---------- start ----------

const VISIT = 20 * 60000; // away longer than this, the app opens on Home again

// Set while a welcome is owed but no sync has worked yet.
let welcomeHeld = false;
function checkWelcome() {
  if (!store.signedIn || ui.welcome || !model) return;
  // "Nothing was lost" is only said after a sync that worked. Until then the time
  // of the last visit is left alone, so the welcome comes after the next sync that does work.
  welcomeHeld = Boolean(store.trouble);
  if (welcomeHeld) return;
  const last = localStorage.getItem('keel.lastOpen');
  const back = new Date().toISOString();
  localStorage.setItem('keel.lastOpen', back);
  if (!reentry(model.rows, last, model.today)) return;
  local.set(AWAY, { from: last, to: back }); // a line on Now. It never stands in front of what someone opened the app to put down
  render();
}

async function start() {
  started = true;
  ui.view = viewInAddress();
  // A phone that dropped the app from its memory starts it at the last address. After a while that is a new visit too.
  const last = localStorage.getItem('keel.lastOpen');
  if (ui.view === 'one' || (store.signedIn && ui.view !== 'home' && last && Date.now() - new Date(last) > VISIT)) { // the one thing is never what the app opens with
    ui.view = 'home';
    history.replaceState(null, '', location.pathname + location.search);
  }
  if (store.signedIn) ui.dump = localStorage.getItem(DRAFT) || '';
  render();
  // On a computer the box is ready to type in. On a phone that would throw the keyboard up at once.
  if ($('#dump') && window.matchMedia('(pointer: fine)').matches) $('#dump').focus();
  sync.sync();
  if (store.signedIn) {
    await store.refresh();
    checkWelcome();
    sorter.run();
  }
  // Text shared to the app from another app, or the "Add a task" shortcut.
  const params = new URLSearchParams(location.search);
  const shared = [params.get('title'), params.get('text'), params.get('url')].filter(Boolean).join(' ').trim();
  if (shared && store.signedIn) {
    actions.capture(shared);
    history.replaceState(null, '', location.pathname);
  } else if (params.has('capture') && store.signedIn) {
    if (ui.view === 'home') openHome();
    else $('#capture').focus();
  } else if (params.has('claude') && store.signedIn) {
    // The "Tell Claude" shortcut on the app icon.
    history.replaceState(null, '', location.pathname);
    openClaude();
  }
}

// Keeping in step with the sheet needs nothing from the person:
//   a change is sent the moment it is made, and again by itself if that fails (see retryDelays);
//   a change still waiting when the app is put away is sent at once, in a way that outlives the page;
//   the sheet is checked whenever the app comes back, when the connection returns, and once a minute
//   while the app is on screen.
let lastLook = 0;
let leftAt = 0; // when the app was last put away

// How much of the screen the keyboard covers, so Home ends right above it. Some phones make the page
// shorter by themselves, others lay the keyboard over it.
let tallest = 0;
let wide = 0;
function fitScreen() {
  const seen = window.visualViewport;
  const root = document.documentElement;
  if (!seen || seen.scale > 1.01) return; // zoomed in: leave everything where it is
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

// Home opens empty: nothing that was said, asked or refused before is on it. A question nobody answered waits on Now.
function freshHome() {
  ui.closed = false;
  sorter.seen();
  ui.since = Date.now();
  ui.dumpError = '';
  if (ui.ask && !($('#ask-text') && $('#ask-text').value.trim())) ui.ask = null;
}

function look() {
  if (!store.signedIn) return;
  const gone = leftAt ? Date.now() - leftAt : 0;
  // The one thing was asked for then, not now. After a short look elsewhere, to copy a number, it is still there.
  // Only words typed in its sheet keep it open longer.
  // And the five minutes: a phone put away while they run shows them when it is looked at again.
  if (ui.five) {
    tickFive();
    if (!ui.five.over) holdScreen(); // the phone let go of it when the app went out of sight
  }
  if (ui.view === 'one' && gone > 2 * 60000 && !fiveOn() && !(ui.sheet && ui.sheet.draft && (ui.sheet.draft.name || ui.sheet.draft.to)) && ![...document.querySelectorAll('#overlay input, #overlay textarea')].some((i) => i.value !== i.defaultValue)) {
    blank();
    render();
  }
  document.body.classList.remove('is-away');
  if (gone > 2 * 60000) { // also when a thought was still being sorted
    freshHome();
    ui.toast = null;
    renderToast();
  }
  // Back after a while: a new visit, also when the lists were open. Something half done in a sheet or a form is left alone.
  if (gone > VISIT) {
    if (ui.view !== 'one') ui.card = null; // there only a sheet with words in it is still open, and they are about this one
    ui.allOpen = false;
    if (ui.fix && ui.view === 'home') closeFix();
    if (ui.view !== 'home' && !$('#overlay').innerHTML && !filling()) {
      go('home', { push: false });
      history.replaceState(null, '', location.pathname);
      render();
    }
  }
  if (gone > 2 * 60000) render({ background: true });
  leftAt = 0;
  sayPassed();
  if ($('#dump') && !$('#overlay').innerHTML && !ui.talking) $('#dump').focus({ preventScroll: true });
  lastLook = Date.now();
  store.refresh().then(() => {
    checkWelcome();
    sorter.run();
  });
}
// The app is closed or put in the background. The next time it opens, Home is empty again. Only a thought that is
// being sorted right now is waited for.
function putAway() {
  leftAt = Date.now();
  leftToPass();
  // Out of sight at once, so that it is not the first thing seen when the app is opened with a new thought.
  if (ui.view === 'one') document.body.classList.add('is-away');
  finishLeaving();
  if (!hearing && !sorter.working) {
    freshHome();
    if (ui.view === 'home') {
      ui.toast = null;
      renderToast();
      render({ background: true });
    }
  }
  store.sendNow();
}
window.addEventListener('popstate', () => {
  if (!store.signedIn) return;
  // Back and Forward never bring up the one thing. It comes when it is asked for.
  if (viewInAddress() === 'one' && ui.view !== 'one') history.replaceState({ spare: true }, '', location.pathname);
  go(viewInAddress(), { push: false });
  render();
});
document.addEventListener('visibilitychange', () => {
  const seen = document.visibilityState === 'visible';
  if (seen && store.signedIn) look(); // first, so that a new visit has begun before a sync draws the page
  if (seen) sync.sync();
  else if (document.visibilityState === 'hidden' && store.signedIn) {
    putAway();
    if (!welcomeHeld) localStorage.setItem('keel.lastOpen', new Date().toISOString());
  }
});
// Some phones close or freeze an app with a pagehide and no visibility change.
window.addEventListener('pagehide', () => {
  if (store.signedIn) putAway();
});
// And some bring it back with a pageshow or a focus and no visibility change. Seconds after a look, another adds nothing.
const lookAgain = () => {
  if (document.visibilityState === 'visible' && (leftAt || Date.now() - lastLook > 10000)) look();
};
window.addEventListener('pageshow', (e) => {
  if (e.persisted) lookAgain();
});
window.addEventListener('focus', lookAgain);
// On a computer another window comes in front, and this one was never out of sight.
window.addEventListener('blur', leftToPass);
window.addEventListener('focus', sayPassed);
// Another window of the app connected or disconnected this device, or gave it a new token: do the same here.
window.addEventListener('storage', (e) => {
  if (e.key !== config.key) return;
  const next = config.load();
  if (Boolean(next) !== sync.connected) window.location.reload();
  else if (next) sync.rekey(next);
});
window.addEventListener('online', () => {
  if (document.visibilityState === 'visible') look();
  sorter.resume();
  sync.sync();
});
let minutes = 0;
setInterval(() => {
  minutes += 1;
  if (document.visibilityState !== 'visible' || !store.signedIn || ui.burst) return;
  lastLook = Date.now();
  store.refresh().then(() => welcomeHeld && checkWelcome());
  // Settings change rarely: every five minutes is plenty.
  if (minutes % 5 === 0) sync.sync();
}, 60000);

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

start();
