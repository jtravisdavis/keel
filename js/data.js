// Data layer. The task sheet (tasks.csv in the private data repository) is the source of truth: one row for
// every task. This file keeps a copy of it for instant and offline display, and an outbox so that nothing typed
// here is ever lost: every change waits in the outbox until it is in the sheet.
//
// What is on screen is always the last sheet read, with the waiting changes laid over it (see applyOp). A sync
// writes that back as one new version of the file. When another device was first, the newer sheet is read and the
// same changes are laid over it again, so neither device undoes the other.
//
// Two things make that safe. A save whose answer never came back is looked up before anything is sent again (see
// findLost). And all windows of the app on one device share one outbox (see saveOutbox).

import { FIND, dayString } from './core.js';
import { fromCsv, toCsv, project, inside, shelvable, SheetError } from './sheet.js';
import { checkToken, config, createFiles } from './github.js';
import { readTodoist, rowsFromTodoist, opsFromWaiting, finishedInTodoist } from './todoist.js';
import { createDemoFiles } from './demo.js';
import { INBOX, inboxId, readThought } from './inbox.js';

export const SHEET = 'tasks.csv';
const COPIED = 'copied-from-todoist.json'; // when the tasks were copied, so that no device copies them again
const shelfFor = (year) => `finished-${year}.csv`;

const K = { demo: 'keel.demo', sheet: 'keel.sheet.v2', outbox: 'keel.outbox.v2', log: 'keel.log.v2', todoist: 'keel.todoist.v2' };
// What the version that kept its tasks in Todoist left on this device.
const OLD = { token: 'keel.token', cache: 'keel.cache.v1', outbox: 'keel.outbox.v1', failed: 'keel.failed.v1', idmap: 'keel.idmap.v1', log: 'keel.log.v1' };

const SHELVE_AFTER_DAYS = 14; // finished tasks stay in the sheet this long
const SHELVE_AT_LEAST = 25; // and move out in batches, not one at a time
const COPY_EVERY_MS = 10 * 60000;
const DAY_MS = 86400000;

export const uuid = () =>
  crypto.randomUUID
    ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
      });

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// The device was connected or disconnected while an answer was on its way: that answer is not for it any more.
class Stale extends Error {}

const TROUBLE = ['auth', 'offline', 'error'];
const NO_SHEET = { text: null, sha: null, etag: null, lastSyncAt: null, lastEnd: null, gone: [] };

// retryDelays: how long to wait before each try after a sync that failed for a passing reason
// (no signal, GitHub busy, no answer). The last one repeats. Empty means never try unasked.
// timeoutMs: how long one request may take before it is given up on and counted as no connection.
// settleMs: the pause after a change, so that quick taps go out together as one new version of the sheet.
// away: says whether the app is out of sight right now (put away, or behind another app).
// intake: what to do with a thought from the brain dump page: task(thought) makes a plain task of it,
//   arrived(thought) hears of it once it is in the sheet and this device is the one to sort it.
const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
export function createStore({ onChange, retryDelays = [], timeoutMs = 25000, settleMs = 300, away = hidden, intake = null, now = () => new Date(), fetch, storage = globalThis.localStorage }) {
  const read = (key, fallback) => {
    try {
      const raw = storage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  };
  /** Save on this device. False when it has no room left: then it stays in memory until it is sent. */
  const write = (key, value) => {
    if (demo && key !== K.demo) return true; // the samples are never saved
    try {
      storage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  };
  if (storage.getItem(OLD.token) === 'demo') {
    // The older version left this device looking at the samples.
    Object.values(OLD).forEach((key) => storage.removeItem(key));
    if (!config.load(storage)) storage.setItem(K.demo, 'true');
  }
  let demo = Boolean(read(K.demo, false));
  let cfg = demo ? null : config.load(storage);
  const filesFor = () => (demo ? createDemoFiles() : cfg ? createFiles(cfg, { fetch, timeoutMs }) : null);
  let files = filesFor();

  let sheet = { ...NO_SHEET };
  let base = new Map(); // the sheet as last read or written
  let view = new Map(); // the same with the waiting changes laid over it
  let outbox = [];
  let log = [];
  const seen = new Set(); // every change that is, or once was, in the outbox saved on this device
  function open() {
    if (demo) return;
    sheet = { ...NO_SHEET, ...read(K.sheet, {}) };
    try {
      base = fromCsv(sheet.text || '');
    } catch {
      sheet = { ...NO_SHEET };
    }
    outbox = read(K.outbox, []);
    outbox.forEach((op) => seen.add(op.uuid));
    log = read(K.log, []);
  }
  open();

  // How the last sync on this device ended is kept with the saved copy, so a reload does not
  // show "all in place" over a copy that a failed sync left behind.
  const ended = files && sheet.lastEnd && TROUBLE.includes(sheet.lastEnd.state) ? sheet.lastEnd : null;
  let status = { state: files ? 'idle' : 'signedout', message: '', was: ended };
  let busy = null;
  // Set while a sync is running and something asked for another: the running sync makes one more pass.
  let again = false;
  let wantFull = false;
  // Goes up when the device is connected or disconnected, so an answer that was still on its way is thrown away.
  let epoch = 0;
  // Set while the page is going away. A reload cuts off the request on its way, which looks like a
  // lost connection; that is not a verdict worth keeping for the next visit.
  let leaving = false;
  if (typeof addEventListener === 'function') {
    const stay = () => {
      leaving = false;
    };
    addEventListener('pagehide', () => {
      leaving = true;
    });
    addEventListener('pageshow', stay);
    // A phone can hide a page and bring it back without a pageshow.
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && stay());
    // Another window of the app on this device has saved something.
    addEventListener('storage', () => {
      if (follow() || !files) return;
      const before = outbox.length;
      const gone = saveOutbox();
      if (gone) flushSoon(); // sent from there, so there is a newer sheet to read
      else if (outbox.length !== before) {
        lay();
        onChange();
      }
    });
  }

  // A timer that must not keep a finished run alive. Only Node has such a thing; a browser does not.
  const forget = (timer) => {
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  };

  function saveSheet() {
    // Another window of the app may have saved a newer copy. Keep that one for the next start.
    const other = read(K.sheet, null);
    const newer = other && other.text !== sheet.text && String(other.lastSyncAt || '') > String(sheet.lastSyncAt || '');
    write(K.sheet, newer ? { ...other, lastEnd: sheet.lastEnd } : sheet);
  }
  /**
   * Save the outbox, without the changes in `sent`. All windows of the app on this device share it: a change made in
   * another window is taken in here, so it is sent even when that window is closed, and one that another window has
   * sent already is let go, so it is not sent again over something newer. Returns true when any was let go.
   */
  function saveOutbox(sent = new Set()) {
    const stays = (op) => !sent.has(op.uuid);
    if (demo) {
      outbox = outbox.filter(stays);
      return false;
    }
    const saved = read(K.outbox, []);
    const list = saved.filter(stays);
    const there = new Set(list.map((op) => op.uuid));
    const mineOnly = outbox.filter((op) => stays(op) && !there.has(op.uuid));
    const unsaved = mineOnly.filter((op) => !seen.has(op.uuid));
    outbox = [...list, ...unsaved];
    if ((!unsaved.length && list.length === saved.length) || write(K.outbox, outbox)) outbox.forEach((op) => seen.add(op.uuid));
    return mineOnly.length > unsaved.length;
  }
  /** Note on changes in which saves they went out, or that such a save was refused. */
  function noteTry(ops, mark, refused = false) {
    const ids = new Set(ops.map((op) => op.uuid));
    const note = (op) => {
      if (!ids.has(op.uuid)) return op;
      const tried = (op.tried || []).filter((m) => m !== mark);
      return { ...op, tried: refused ? tried : [...tried, mark] };
    };
    outbox = outbox.map(note);
    if (!demo) write(K.outbox, read(K.outbox, []).map(note));
  }
  const addLog = (texts) => {
    const at = now().toISOString();
    log = [...[texts].flat().reverse().map((text) => ({ at, text })), ...log].slice(0, 40);
    write(K.log, log);
  };
  const lay = () => {
    view = project(base, outbox);
  };
  lay();

  const setStatus = (state, message = '') => {
    // While a sync runs, keep hold of how the last one ended, so the screen does not
    // flash "all in place" between two tries that both fail.
    const waiting = (s) => s.state === 'syncing' || s.state === 'idle';
    const was = state === 'syncing' ? (waiting(status) ? status.was : status) : null;
    status = { state, message, was: was ? { state: was.state, message: was.message } : null };
    if (!leaving && (state === 'ok' || TROUBLE.includes(state)) && !(sheet.lastEnd && sheet.lastEnd.state === state && sheet.lastEnd.message === message)) {
      sheet.lastEnd = { state, message };
      saveSheet();
    }
    onChange();
  };

  const nameOf = (c) => (c ? `${c.owner}/${c.repo}` : '');
  /**
   * Another window of the app may have connected this device, disconnected it, or changed a key since. What is saved
   * on the device decides, so this window never puts back what was taken off there. True when the list is another one.
   */
  function follow() {
    const samples = Boolean(read(K.demo, false));
    const next = samples ? null : config.load(storage);
    if (samples !== demo || nameOf(next) !== nameOf(cfg)) {
      forgetAll();
      demo = samples;
      cfg = next;
      files = filesFor();
      open();
      todoist = read(K.todoist, null);
      lay();
      status = { state: files ? 'idle' : 'signedout', message: '', was: null };
      onChange();
      if (files) flushSoon();
      return true;
    }
    if (next && next.token !== cfg.token) {
      cfg = next;
      files = filesFor();
    }
    if (todoist && !storage.getItem(OLD.token)) todoist = read(K.todoist, null);
    return false;
  }

  /** Wait for an answer, and throw it away when the device was disconnected in the meantime. */
  async function mine(promise) {
    const asked = epoch;
    const check = () => {
      follow();
      if (asked !== epoch) throw new Stale();
    };
    try {
      const answer = await promise;
      check();
      return answer;
    } catch (err) {
      check();
      throw err;
    }
  }

  // ----- the sheet -----

  function take(text, sha, etag, { wrote = false } = {}) {
    // Throws before anything is touched when the sheet cannot be read, so nothing is ever written over it.
    base = fromCsv(text);
    const at = now().getTime();
    // Only what this device replaced itself is known to be old.
    const gone = [...sheet.gone, ...(wrote && sheet.sha ? [{ sha: sheet.sha, at }] : [])].filter((g) => at - g.at < 120000 && g.sha !== sha);
    sheet = { ...sheet, text, sha, etag: etag || null, gone, lastSyncAt: now().toISOString() };
    lay();
    saveSheet();
  }

  /** Read the sheet. Returns false when GitHub answered with a version this device has already replaced. */
  async function pull({ full = false } = {}) {
    const file = await mine(files.read(SHEET, { etag: full ? null : sheet.etag }));
    if (file && file.same) {
      sheet.lastSyncAt = now().toISOString();
      saveSheet();
      return true;
    }
    if (!file) {
      // There is no sheet yet, or it was deleted by hand. What this device has goes back up with the next write.
      if (base.size) addLog('The task sheet was missing on GitHub, so this device put its copy back.');
      // While the tasks still have to come over from Todoist, an empty list is not the list yet.
      const lastSyncAt = base.size || !todoist || demo ? now().toISOString() : null;
      sheet = { ...sheet, sha: null, etag: null, lastSyncAt };
      saveSheet();
      return true;
    }
    // For a moment after a write GitHub can still answer with the version before it.
    if (file.sha !== sheet.sha && sheet.gone.some((g) => g.sha === file.sha && now().getTime() - g.at < 120000)) return false;
    take(file.text, file.sha, file.etag);
    return true;
  }

  const wait = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

  /** These changes are in the sheet: they leave the outbox and go into the log. */
  function done(ops) {
    saveOutbox(new Set(ops.map((op) => op.uuid)));
    lay();
    const said = ops.filter((op) => op.label).map((op) => op.label);
    if (said.length) addLog(said);
  }

  /**
   * A save can arrive while its answer gets lost, for one when a phone is put away. Sending the same changes again
   * could undo what another device did since. Every save carries a mark, so look for it in the history of the sheet.
   */
  async function findLost() {
    const doubt = outbox.filter((op) => op.tried && op.tried.length);
    if (!doubt.length) return;
    const since = new Date(Math.min(...doubt.map((op) => new Date(op.createdAt).getTime() || 0)) - DAY_MS).toISOString();
    const { found, newest } = await mine(files.saves(SHEET, [...new Set(doubt.flatMap((op) => op.tried))], since));
    const there = doubt.filter((op) => op.tried.some((m) => found.has(m)));
    if (!there.length) return;
    // Read the sheet as it is after that save. An ordinary read could still answer with the version before it.
    const file = await mine(files.read(SHEET, { ref: newest }));
    if (!file) return;
    take(file.text, file.sha, null);
    done(there);
  }

  /** Put every waiting change in the sheet, as one new version. */
  async function push() {
    if (!sheet.lastSyncAt) await pull();
    for (let tries = 0; ; tries += 1) {
      await findLost();
      const ops = [...outbox];
      if (!ops.length && sheet.sha) return;
      const text = toCsv(project(base, ops));
      if (text !== sheet.text || !sheet.sha) {
        const mark = uuid().slice(0, 8);
        noteTry(ops, mark);
        try {
          const message = `app: ${plural(ops.length, 'change')} (${mark})`;
          const sha = await mine(files.write(SHEET, text, sheet.sha, { message, keepalive: leaving || away() }));
          take(text, sha, null, { wrote: true });
        } catch (err) {
          // GitHub answered, and the answer was no. Without an answer nobody knows.
          if (err.status >= 400 && err.status < 500) noteTry(ops, mark, true);
          if (err.kind !== 'conflict' || tries >= 5) throw err;
          // Another device was first. Read what it wrote and lay the same changes over that.
          const had = sheet.sha;
          await pull({ full: true });
          // GitHub can take a moment before it hands out the newer version.
          if (sheet.sha === had) await wait(400 * (tries + 1));
          // Another window on this device may have sent them.
          saveOutbox();
          continue;
        }
      }
      done(ops);
      return;
    }
  }

  /** Finished tasks move to the file of their year, so the sheet stays small and quick. */
  async function shelve() {
    const old = shelvable(base, new Date(now().getTime() - SHELVE_AFTER_DAYS * DAY_MS).toISOString());
    if (old.length < SHELVE_AT_LEAST) return;
    for (const year of new Set(old.map((t) => t.finished_at.slice(0, 4)))) {
      const path = shelfFor(year);
      const file = await mine(files.read(path));
      let rows;
      try {
        rows = file ? fromCsv(file.text) : new Map();
      } catch (err) {
        // That file was broken by hand. The tasks themselves are fine, so they just stay where they are.
        const text = `Finished tasks stay in the task sheet for now, because ${path} on GitHub cannot be read: ${err.message}.`;
        if (!log.some((l) => l.text === text)) addLog(text);
        return;
      }
      const more = old.filter((t) => t.finished_at.startsWith(year) && !rows.has(t.id));
      for (const t of more) rows.set(t.id, t);
      if (more.length) await mine(files.write(path, toCsv(rows), file ? file.sha : null));
    }
    // Only now that they are written there do they leave the sheet.
    queue({ kind: 'shelve', ids: old.map((t) => t.id) });
  }

  // ----- the copy from Todoist -----

  // key: the Todoist key on this device. since: Todoist's own marker of what it has already sent.
  // at: the last look. problem: why the last look did not work.
  let todoist = read(K.todoist, null);
  const oldKey = storage.getItem(OLD.token);
  if (!todoist && oldKey && !demo) todoist = { key: oldKey, since: '*', at: 0, problem: '' };
  const saveTodoist = () => (todoist ? write(K.todoist, todoist) : storage.removeItem(K.todoist));
  let copied = null; // what COPIED says, once read: { upTo, ids, sha }
  async function readCopied() {
    const file = await mine(files.read(COPIED));
    try {
      const said = file ? JSON.parse(file.text) : {};
      return { upTo: said.upTo || null, ids: said.ids || [], sha: file ? file.sha : null };
    } catch {
      throw new SheetError('it is not in the form the app wrote', COPIED);
    }
  }

  /** Changes the older version was still waiting to send move into this outbox. `rows` are the tasks they may be about. */
  function adoptWaiting(rows) {
    const waiting = [...read(OLD.failed, []), ...read(OLD.outbox, [])].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    for (const op of opsFromWaiting(waiting, read(OLD.idmap, {}), rows)) if (!seen.has(op.uuid)) queue(op);
    // They are saved in this outbox now, and the key under its new name, so nothing the older version left is needed.
    saveTodoist();
    Object.values(OLD).forEach((key) => storage.removeItem(key));
  }

  async function copyFromTodoist({ force = false } = {}) {
    if (!todoist || demo) return;
    if (!copied) copied = await readCopied();
    if (!todoist) return;
    // Until the first copy has worked every sync tries again: a list without those tasks must not pass for the list.
    if (!force && copied.upTo && now().getTime() - todoist.at < COPY_EVERY_MS) return;
    let data;
    try {
      data = await mine(readTodoist(todoist.key, { since: todoist.since, fetch, timeoutMs }));
    } catch (err) {
      if (err instanceof Stale) throw err;
      if (!todoist) return;
      todoist = { ...todoist, at: now().getTime(), problem: err.message };
      saveTodoist();
      // The first copy has not been made: an empty list here would look like everything was lost.
      if (!copied.upTo) throw err;
      // The key is dead but the tasks are in the sheet already, so what was waiting can go there now.
      if (err.auth) adoptWaiting([...base.values()]);
      return;
    }
    if (!todoist) return;
    const all = rowsFromTodoist(data);
    // After the first copy only tasks added since then come over. Todoist's own clock decides, with a day to spare,
    // and the ids of what was copied are kept, so a task that was finished here long ago does not come back.
    const isNew = (r) => !view.has(r.id) && !copied.ids.includes(r.id) && (!copied.upTo || String(r.added_at) > new Date(new Date(copied.upTo).getTime() - DAY_MS).toISOString());
    if (copied.upTo && all.some(isNew)) copied = await readCopied(); // another device may have copied them by now
    const fresh = all.filter(isNew);
    const newest = data.items.map((t) => t.added_at || '').sort().pop() || '';

    const first = !copied.upTo;
    if (fresh.length) queue({ kind: 'bring', rows: fresh, label: first ? `Copied ${plural(fresh.length, 'task')} from Todoist` : `Copied ${plural(fresh.length, 'new task')} from Todoist` });
    adoptWaiting([...all, ...base.values()]);
    // Finished in Todoist after it was copied, for one on a phone that still had the older version open.
    for (const { id, at } of finishedInTodoist(data)) {
      const t = item(id);
      if (t && at > String(t.updated_at || '')) queue({ kind: 'close', id, today: dayString(now()), label: `Finished in Todoist: "${t.content}"` });
    }
    if (outbox.length) await push();
    if (first || fresh.length) {
      for (let tries = 0; ; tries += 1) {
        const upTo = [newest, copied.upTo || ''].sort().pop() || now().toISOString();
        const ids = [...new Set([...copied.ids, ...fresh.map((r) => r.id)])];
        const next = { note: 'Tasks added to Todoist after this moment are still copied into tasks.csv. Everything before it already was. The ids are the tasks that were copied.', upTo, ids };
        try {
          const sha = await mine(files.write(COPIED, `${JSON.stringify(next, null, 1)}\n`, copied.sha));
          copied = { upTo, ids, sha };
          break;
        } catch (err) {
          // Another device wrote it at the same moment. Add to what it says.
          if (err.kind !== 'conflict' || tries >= 5) throw err;
          copied = await readCopied();
        }
      }
    }
    if (!sheet.lastSyncAt) {
      sheet.lastSyncAt = now().toISOString();
      saveSheet();
    }
    if (!todoist) return;
    todoist = { ...todoist, since: data.sync_token, at: now().getTime(), problem: '' };
    saveTodoist();
  }

  // ----- thoughts from the brain dump page -----

  // Each one is a small file of its own in a folder of the repository, see inbox.js. It is put on the list first, and
  // its file is taken away only when it is in the sheet: cut off in between, the same is done again with the same
  // result, because the task has the name of the file. Taking the file away also says who sorts the thought. Two
  // devices can both put it on the list, which is one task, but only one of them can take its file away.
  let inbox = { etag: null, files: [] };
  let inboxProblem = ''; // why thoughts could not be brought in the last time. Shown in the Ledger
  const thoughts = new Map(); // what was read of them, until they are in

  async function readOne(file) {
    const got = await mine(files.read(file.path));
    if (got) thoughts.set(file.id, readThought(got.text, now()));
    return thoughts.get(file.id) || null;
  }

  async function takeAway(file) {
    for (let tries = 0; ; tries += 1) {
      try {
        return await mine(files.remove(file.path, file.sha, { message: 'dump: taken in' }));
      } catch (err) {
        // Something else was saved in the repository at that very moment.
        if (err.kind !== 'conflict' || tries >= 2) throw err;
        await wait(400 * (tries + 1));
      }
    }
  }

  async function takeIn() {
    if (!intake || demo) return;
    try {
      const got = await mine(files.list(INBOX, { etag: inbox.etag }));
      if (!got.same) inbox = { etag: got.etag, files: got.files.map((f) => ({ ...f, id: inboxId(f) })).filter((f) => f.id) };
      for (const file of [...inbox.files]) {
        const thought = thoughts.get(file.id) || (await readOne(file));
        if (base.has(file.id)) {
          const first = await takeAway(file);
          inbox.files = inbox.files.filter((f) => f !== file);
          thoughts.delete(file.id);
          if (first && thought) intake.arrived({ ...thought, id: file.id });
        } else if (thought && !view.has(file.id)) {
          const task = intake.task(thought);
          // Sent by the sync that is running, which then comes back here for the file.
          if (task) queue({ kind: 'add', id: file.id, createdAt: thought.at, today: dayString(now()), label: `From your phone: "${task.content}"`, args: argsOf(task) });
        }
      }
      inboxProblem = '';
    } catch (err) {
      if (err instanceof Stale) throw err;
      // The list itself is fine. What did not come in is still in its file, and the next sync looks again.
      if (!err.passing && err.kind !== 'conflict') inboxProblem = err.message || 'Something went wrong';
    }
  }

  // ----- waiting changes -----

  function queue(op) {
    const full = { uuid: uuid(), createdAt: now().toISOString(), ...op };
    outbox.push(full);
    saveOutbox();
    lay();
    return full;
  }

  // The steps this device has given each task since it was opened, by hand or from Claude. See stepDone().
  const stepsHere = new Map();
  function noteSteps(op) {
    const given = op.kind === 'place' ? Object.entries(op.points) : op.kind === 'update' ? [[op.id, op.args]] : [];
    for (const [id, a] of given) if (a.step) stepsHere.set(id, [...(stepsHere.get(id) || []), a.step]);
  }

  function enqueue(op) {
    // Disconnected in another window: there is no list to change here any more.
    if (follow() && !files) return null;
    noteSteps(op);
    const full = queue({ ...op, today: dayString(now()) });
    onChange();
    flushSoon();
    return full;
  }

  let flushTimer = null;
  function flushSoon(delay = settleMs) {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      refresh();
    }, delay);
  }

  // After a sync that failed for a passing reason, try again without being asked: soon at first,
  // then less often. A change never has to wait for the next tap or the next visit to be sent.
  let retryTimer = null;
  let retryStep = 0;
  function retryLater(err) {
    if (!retryDelays.length || retryTimer || !files) return;
    // GitHub asked for fewer requests: go straight to the longest wait.
    const step = err && err.kind === 'busy' && err.status !== 0 && err.status < 500 ? retryDelays.length - 1 : Math.min(retryStep, retryDelays.length - 1);
    retryStep += 1;
    retryTimer = forget(
      setTimeout(() => {
        retryTimer = null;
        refresh();
      }, retryDelays[step]),
    );
  }
  function retryOff({ reset = true } = {}) {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (reset) retryStep = 0;
  }

  async function refresh({ full = false } = {}) {
    if (follow() || !files) return undefined;
    if (busy) {
      // A sync is already running. Have it make one more pass, so a change made in the
      // meantime is sent now and not at the next visit.
      again = true;
      wantFull = wantFull || full;
      return busy;
    }
    wantFull = full;
    // This is a try, whoever asked for it. The wait for the next one starts again if it fails.
    retryOff({ reset: false });
    busy = (async () => {
      setStatus('syncing');
      try {
        do {
          const fullPass = wantFull;
          again = false;
          wantFull = false;
          saveOutbox();
          if (outbox.length) await push();
          else await pull({ full: fullPass });
          if (!sheet.sha && base.size) await push();
          if (!leaving && !away()) {
            await copyFromTodoist({ force: fullPass });
            await shelve();
            await takeIn();
          }
        } while (again || outbox.length);
        retryOff();
        setStatus('ok');
      } catch (err) {
        // Disconnected while a request was on its way: its answer is not for this list. Say nothing.
        if (err instanceof Stale || !files) return;
        if (err.kind === 'auth') setStatus('auth', err.message);
        else if (err.passing || err.kind === 'conflict') {
          setStatus('offline', err.message);
          // The page is going away: there is nobody left to try again for.
          if (!leaving) retryLater(err);
        } else if (err instanceof SheetError) {
          setStatus('error', `${err.file === SHEET ? 'The task sheet' : err.file} on GitHub cannot be read: ${err.message}. Nothing is written over it. Undo the last hand edit to ${err.file} on GitHub and it works again.`);
        } else {
          setStatus('error', err.message || 'Something went wrong while syncing');
        }
      } finally {
        busy = null;
        again = false;
        wantFull = false;
      }
    })();
    return busy;
  }

  /** Let go of the list in memory. */
  function forgetAll() {
    epoch += 1;
    inbox = { etag: null, files: [] };
    inboxProblem = '';
    thoughts.clear();
    retryOff();
    clearTimeout(flushTimer);
    flushTimer = null;
    sheet = { ...NO_SHEET, gone: [] };
    base = new Map();
    outbox = [];
    log = [];
    copied = null;
    lay();
  }
  /** Let go of it, and take it off this device. */
  function empty() {
    forgetAll();
    [K.sheet, K.outbox, K.log, K.demo].forEach((key) => storage.removeItem(key));
  }

  // ----- public actions -----

  /** A new task, as the change that adds it carries it. */
  function argsOf({ content, description = '', labels = [], day, time = null, repeat = '', minutes = 0, deadline = null, at = null, why = '', fixed = false, step = '', stepMinutes = 0, bundle = '', parentId = null, order = 0 }) {
    const args = { content, description, labels, at, why, due: day ? { date: time ? `${day}T${time}:00` : day, string: repeat || '', is_recurring: Boolean(repeat) } : null };
    if (minutes) args.duration = { amount: minutes, unit: 'minute' };
    if (deadline) args.deadline = { date: deadline };
    if (step) Object.assign(args, { step, step_minutes: stepMinutes });
    if (bundle) args.bundle = bundle;
    if (fixed) args.fixed = true;
    if (parentId) args.parent_id = parentId;
    if (order) args.child_order = order;
    return args;
  }

  const isOpen = (t) => t && t.status === 'open';
  const item = (id) => (isOpen(view.get(id)) ? view.get(id) : null);
  const copyOf = (t) => {
    const { _pending, ...rest } = JSON.parse(JSON.stringify(t));
    return rest;
  };
  /** A task as it is now, with its steps, to put back later. */
  const snapshot = (id) => (item(id) ? { ...copyOf(item(id)), inside: inside(view, id).map(copyOf) } : null);

  return {
    /** Every open task. */
    get items() {
      return [...view.values()].filter(isOpen);
    },
    /** What the app has learned about the person, oldest first. */
    get lessons() {
      return [...view.values()].filter((t) => t.status === 'learned').sort((a, b) => String(a.added_at).localeCompare(String(b.added_at))).map((t) => ({ id: t.id, text: t.content }));
    },
    get status() {
      return status;
    },
    // What is wrong with the link to the sheet right now, or null when the last sync worked.
    // It stays set while the next try is running.
    get trouble() {
      const s = status.state === 'syncing' || status.state === 'idle' ? status.was : status;
      return s && TROUBLE.includes(s.state) ? { state: s.state, message: s.message } : null;
    },
    get outboxCount() {
      return outbox.length;
    },
    get log() {
      return log;
    },
    /** saved: the open tasks in the sheet itself, without the changes still waiting here. */
    get meta() {
      return { lastSyncAt: sheet.lastSyncAt, saved: [...base.values()].filter(isOpen).length };
    },
    get signedIn() {
      return Boolean(files);
    },
    get isDemo() {
      return Boolean(demo);
    },
    get repo() {
      return cfg ? `${cfg.owner}/${cfg.repo}` : '';
    },
    get sheetUrl() {
      return cfg ? `https://github.com/${cfg.owner}/${cfg.repo}/blob/${cfg.branch}/${SHEET}` : '';
    },
    /** Thoughts from the brain dump page that are not on the list yet, and why, when something is wrong. */
    get inbox() {
      return { waiting: inbox.files.length, problem: inboxProblem };
    },
    /** This device still has the Todoist key and copies from there: { problem }, or null. */
    get todoist() {
      return todoist && !demo ? { problem: todoist.problem, at: todoist.at } : null;
    },
    /** Changes and a list that an older version left here, before this device was connected to the sheet. */
    get leftover() {
      if (files || !todoist) return null;
      return { waiting: read(OLD.outbox, []).length + read(OLD.failed, []).length };
    },
    item,
    snapshot,
    refresh,

    // The app is being put away. Send what is waiting right now, not after the short pause that
    // groups quick taps: a hidden page may not get that pause.
    sendNow() {
      if (!files || !outbox.length) return null;
      if (busy && !flushTimer) return busy;
      clearTimeout(flushTimer);
      flushTimer = null;
      return refresh();
    },

    /** Connect this device to the data repository. */
    async signIn(token, repoName) {
      let next;
      try {
        next = await checkToken(token, repoName, { fetch, timeoutMs });
      } catch (err) {
        return { ok: false, message: err.message };
      }
      if (busy) await busy;
      empty();
      demo = false;
      cfg = next;
      config.save(cfg, storage);
      files = filesFor();
      await refresh({ full: true });
      return { ok: true, cfg };
    },

    async startDemo() {
      if (follow() && files) return;
      empty();
      demo = true;
      cfg = null;
      write(K.demo, true);
      files = filesFor();
      await refresh();
    },

    signOut() {
      // Another window did something else in the meantime: show that first.
      if (follow()) return;
      const wasDemo = demo;
      empty();
      demo = false;
      cfg = null;
      files = null;
      if (!wasDemo) {
        config.clear(storage);
        todoist = null;
        saveTodoist();
        Object.values(OLD).forEach((key) => storage.removeItem(key));
      }
      setStatus('signedout');
    },

    // Swap a token that stopped working for a new one. Unlike disconnecting, this keeps every change
    // still waiting on this device and sends it with the new token. The old one stays in place until
    // GitHub has accepted the new one for the same repository, so a mistyped token changes nothing here.
    async replaceToken(token) {
      if (!cfg) return { ok: false, swapped: false, state: 'signedout', message: '' };
      const asked = epoch;
      let next;
      try {
        next = await checkToken(token, `${cfg.owner}/${cfg.repo}`, { fetch, timeoutMs });
      } catch (err) {
        return asked === epoch ? { ok: false, swapped: false, state: 'auth', message: err.message } : { ok: false, swapped: false, state: 'signedout', message: '' };
      }
      // Let a sync that is still running with the old token finish, so its answer is not read as a verdict on the new one.
      if (busy) await busy;
      if (asked !== epoch) return { ok: false, swapped: false, state: 'signedout', message: '' };
      cfg = next;
      config.save(cfg, storage);
      files = filesFor();
      sheet.lastEnd = null;
      await refresh({ full: true });
      if (asked !== epoch) return { ok: false, swapped: false, state: 'signedout', message: '' };
      return { ok: status.state === 'ok', swapped: true, state: status.state, message: status.message, cfg };
    },

    /** Copy from Todoist with this key, now and from here on. */
    async copyWith(key) {
      const words = String(key || '').trim();
      if (!/^[!-~]+$/.test(words)) return { ok: false, message: 'That does not look like a Todoist API token' };
      if (busy) await busy;
      const before = todoist;
      todoist = { key: words, since: '*', at: 0, problem: '' };
      saveTodoist();
      await refresh({ full: true });
      if (todoist && todoist.problem) {
        const message = todoist.problem;
        todoist = before;
        saveTodoist();
        return { ok: false, message };
      }
      return { ok: status.state === 'ok', message: status.message };
    },
    /** Leave Todoist alone from here on. Its key is taken off this device. */
    stopCopying() {
      adoptWaiting([...base.values()]);
      todoist = null;
      saveTodoist();
      onChange();
      refresh();
    },

    add(task) {
      const id = `t-${uuid()}`;
      enqueue({ kind: 'add', id, label: `Add "${task.content}"`, args: argsOf(task) });
      return id;
    },

    /** Remember something about the person. Each lesson is a row of its own, so two devices cannot overwrite each other. */
    learn(text) {
      const words = String(text || '').replace(/\s+/g, ' ').trim();
      if (!words) return null;
      const same = [...view.values()].find((t) => t.status === 'learned' && t.content.toLowerCase() === words.toLowerCase());
      if (same) return same.id;
      const id = `l-${uuid()}`;
      enqueue({ kind: 'learn', id, text: words, label: 'Remember something about you' });
      return id;
    },
    forget(id) {
      enqueue({ kind: 'forget', id, label: 'Forget something about you' });
    },

    update(id, args, label) {
      return enqueue({ kind: 'update', id, args, label: label || 'Update a task' });
    },

    /** Give tasks their place on the map, a first step and a bundle: { id: { ...point, step, step_minutes, bundle } }. Each takes only what it has not got yet. */
    place(points, on) {
      const n = Object.keys(points).length;
      if (n) enqueue({ kind: 'place', points, on, label: `Work out what comes first for ${plural(n, 'task')}` });
    },

    /** The first step of a task is done: it goes into the notes, and `next` takes its place. Returns how to undo it. */
    stepDone(id, next = '') {
      const t = item(id);
      if (!t || !t.step || t.step === FIND) return null;
      const done = t.step;
      const back = { kind: 'step', id, done, minutes: t.step_minutes || 0, had: (t.description || '').split('\n').includes(`Done: ${done}`), back: true, label: `Undo a step of "${t.content}"` };
      enqueue({ kind: 'step', id, done, next, label: `One step of "${t.content}"` });
      return () => enqueue({ ...back, over: ['', FIND, ...(stepsHere.get(id) || []).filter((s) => s !== done)] });
    },

    /** Add one line to the notes of a task. False when it is there already, so that Undo leaves it alone. */
    note(id, line) {
      const t = item(id);
      if (!t || (t.description || '').split('\n').includes(line)) return false;
      enqueue({ kind: 'note', id, line, label: `Add your words to "${t.content}"` });
      return true;
    },

    /** Take that line out again. */
    unnote(id, line) {
      const t = item(id);
      if (t) enqueue({ kind: 'note', id, line, back: true, label: `Undo adding your words to "${t.content}"` });
    },

    /** "Claude, do this": the task is marked for the Claude session that picks such tasks up. False when it is with Claude already. */
    hand(id) {
      const t = item(id);
      if (!t || t.handed) return false;
      enqueue({ kind: 'hand', id, label: `Hand "${t.content}" to Claude` });
      return true;
    },
    /** "Take it back": the mark and its link are taken off again. What was seen here goes along: a plan that has come in since stays. */
    unhand(id) {
      const t = item(id);
      if (!t || (!t.handed && !t.handed_link)) return false;
      enqueue({ kind: 'hand', id, back: true, saw: t.handed, label: `Take "${t.content}" back from Claude` });
      return true;
    },

    close(id, label) {
      const t = item(id);
      // Nothing here to finish. A second tap on a task that is already gone must not finish a
      // repeating task again and skip a date.
      if (!t) return null;
      const snap = snapshot(id);
      enqueue({ kind: 'close', id, dueBefore: t.due && t.due.is_recurring ? t.due.date : null, label: label || `Finish "${t.content}"` });
      return snap;
    },

    // Undo a finish or a drop: the task and its steps are put back as they were.
    restore(snap) {
      if (!snap) return;
      const { inside: steps = [], ...task } = snap;
      enqueue({ kind: 'back', id: task.id, rows: [task, ...steps], label: `Put back "${task.content}"` });
    },
  };
}
