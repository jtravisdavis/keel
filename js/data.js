// Data layer. Todoist is the source of truth. This file keeps a local copy for
// instant and offline display, and an outbox so that nothing typed here is ever lost:
// every change waits in the outbox until Todoist confirms it.

import { createDemoBackend } from './demo.js';
import { LABEL, isMemory } from './core.js';

const API = 'https://api.todoist.com/api/v1';
const K = {
  token: 'keel.token',
  cache: 'keel.cache.v1',
  outbox: 'keel.outbox.v1',
  failed: 'keel.failed.v1',
  idmap: 'keel.idmap.v1',
  log: 'keel.log.v1',
};

const read = (key, fallback) => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
};
const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));

export const uuid = () =>
  crypto.randomUUID
    ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
      });

class ApiError extends Error {
  constructor(message, { status = 0, retry = false, auth = false, stale = false, read = false } = {}) {
    super(message);
    this.status = status;
    this.retry = retry;
    this.auth = auth;
    this.stale = stale;
    this.read = read;
  }
}

// A key is sent in a request header, which takes plain visible characters only. Anything else
// (a stray space inside, a curly quote, an invisible character from a paste) can never be sent.
const sendable = (key) => /^[!-~]+$/.test(key);

// retryDelays: how long to wait before each try after a sync that failed for a passing reason
// (no signal, Todoist busy, no answer). The last one repeats. Empty means never try unasked.
// timeoutMs: how long one request may take before it is given up on and counted as no connection.
// away: says whether the app is out of sight right now (put away, or behind another app).
const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
export function createStore({ onChange, retryDelays = [], timeoutMs = 25000, away = hidden }) {
  let token = localStorage.getItem(K.token) || '';
  let demo = token === 'demo' ? createDemoBackend() : null;
  let cache = read(K.cache, { items: {}, notes: {}, syncToken: '*', lastSyncAt: null, lastFullAt: null, lastRecount: null });
  let outbox = read(K.outbox, []);
  let failed = read(K.failed, []);
  let idmap = read(K.idmap, {});
  let log = read(K.log, []);
  // How the last sync on this device ended is kept with the saved copy, so a reload does not
  // show "all in place" over a copy that a failed sync left behind.
  const TROUBLE = ['auth', 'offline', 'error'];
  const ended = token && cache.lastEnd && TROUBLE.includes(cache.lastEnd.state) ? cache.lastEnd : null;
  let status = { state: token ? 'idle' : 'signedout', message: '', was: ended ? { state: ended.state, message: ended.message } : null };
  let busy = null;
  // Set while a sync is running and something asked for another: the running sync makes one more pass.
  let again = false;
  let wantFull = false;
  // Goes up when the device signs in or out, so an answer that was still on its way is thrown away.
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
  }

  // A timer that must not keep a finished run alive. Only Node has such a thing; a browser does not.
  const forget = (timer) => {
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  };

  const saveCache = () => write(K.cache, cache);
  const saveOutbox = () => {
    write(K.outbox, outbox);
    write(K.failed, failed);
    write(K.idmap, idmap);
  };
  const addLog = (text) => {
    log = [{ at: new Date().toISOString(), text }, ...log].slice(0, 40);
    write(K.log, log);
  };
  const setStatus = (state, message = '') => {
    // While a sync runs, keep hold of how the last one ended, so the screen does not
    // flash "all in place" between two tries that both fail.
    const waiting = (s) => s.state === 'syncing' || s.state === 'idle';
    const was = state === 'syncing' ? (waiting(status) ? status.was : status) : null;
    status = { state, message, was: was ? { state: was.state, message: was.message } : null };
    if (!leaving && (state === 'ok' || TROUBLE.includes(state)) && !(cache.lastEnd && cache.lastEnd.state === state && cache.lastEnd.message === message)) {
      cache.lastEnd = { state, message };
      saveCache();
    }
    onChange();
  };
  const realId = (id) => idmap[id] || id;

  // Todoist lets a browser send only the Authorization and Content-Type headers,
  // so nothing else is added here.
  async function request(path, { body, key } = {}) {
    const asked = epoch;
    const stale = () => {
      if (asked !== epoch) throw new ApiError('Signed out while this was on its way', { stale: true });
    };
    if (demo) {
      const answer = await demo.request(path, body);
      stale();
      return answer;
    }
    const payload = body ? JSON.stringify(body) : undefined;
    // A change sent while the app is being put away goes with keepalive, so it still arrives after
    // the page is frozen or closed. Browsers only allow that for small requests, and a change is
    // small. In plain sight nothing is different: a browser that cannot do this loses nothing.
    const writing = path !== '/sync' || Boolean(body && body.commands);
    const outlive = writing && (leaving || away()) && (!payload || payload.length < 16000);
    const slow = () => new ApiError('Todoist took too long to answer', { retry: true });
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    let late = false;

    const send = async () => {
      let res;
      try {
        res = await fetch(`${API}${path}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key || token}`,
            'Content-Type': 'application/json',
          },
          body: payload,
          keepalive: outlive,
          signal: ctl ? ctl.signal : undefined,
        });
      } catch (err) {
        stale();
        if (late) throw slow();
        throw new ApiError('No connection to Todoist', { retry: true });
      }
      stale();
      if (res.status === 401 || res.status === 403) {
        let detail = '';
        try {
          detail = (await res.text()).slice(0, 200);
        } catch {
          detail = '';
        }
        stale();
        // 401 always means the key. 403 means the key when it comes from /sync or says so. On a single
        // task it can also mean "not allowed": that refuses one change and must not hold up the rest.
        if (res.status === 401 || path === '/sync' || /auth|token|unauthori[sz]ed/i.test(detail)) {
          throw new ApiError('Todoist did not accept the key', { status: res.status, auth: true });
        }
        throw new ApiError(`Todoist refused the change (403) ${detail}`.trim(), { status: 403 });
      }
      if (res.status === 429 || res.status >= 500) {
        throw new ApiError(`Todoist is busy (${res.status})`, { status: res.status, retry: true });
      }
      if (!res.ok) {
        let detail = '';
        try {
          detail = (await res.text()).slice(0, 200);
        } catch {
          detail = '';
        }
        stale();
        const reading = path === '/sync' && body && !body.commands;
        throw new ApiError(`${reading ? 'Todoist answered with an error' : 'Todoist refused the change'} (${res.status}) ${detail}`.trim(), { status: res.status, read: Boolean(reading) });
      }
      if (res.status === 204) return {};
      let data = {};
      try {
        data = await res.json();
      } catch {
        // Cut off by the time limit while the answer was arriving: that is not an empty answer.
        if (late) throw slow();
        data = {};
      }
      // A long list can still be arriving when the device is disconnected. Check once more.
      stale();
      return data;
    };

    // A request on a bad connection can hang for minutes and hold up every change behind it.
    // Give up after a while: the change stays in the outbox and is tried again.
    let clock = null;
    const tooLate = new Promise((resolve, reject) => {
      clock = forget(setTimeout(() => {
        late = true;
        if (ctl) ctl.abort();
        try {
          stale();
          reject(slow());
        } catch (err) {
          reject(err);
        }
      }, timeoutMs));
    });
    try {
      return await Promise.race([send(), tooLate]);
    } finally {
      clearTimeout(clock);
    }
  }

  // ----- reading -----

  function merge(data) {
    if (data.full_sync) {
      cache.items = {};
      cache.notes = {};
    }
    let stripped = false;
    for (const item of data.items || []) {
      if (item.is_deleted || item.checked) delete cache.items[item.id];
      else cache.items[item.id] = item;
      if (item.is_deleted) {
        // Really deleted in Todoist: a waiting Undo must not paint it back from its picture.
        for (const op of outbox) {
          if (op.snapshot && realId(op.id) === item.id) {
            delete op.snapshot;
            stripped = true;
          }
        }
      }
    }
    if (stripped) saveOutbox();
    for (const note of data.notes || []) {
      if (note.is_deleted) delete cache.notes[note.id];
      else if (/^\s*(why now|learned):/i.test(note.content || '')) cache.notes[note.id] = note;
    }
    for (const id of Object.keys(cache.notes)) {
      if (!cache.items[cache.notes[id].item_id]) delete cache.notes[id];
    }
    if (data.sync_token) cache.syncToken = data.sync_token;
    if (data.user && data.user.id != null) cache.userId = String(data.user.id);
    cache.lastSyncAt = new Date().toISOString();
    if (data.full_sync) cache.lastFullAt = cache.lastSyncAt;
    // Changes still waiting to be sent are laid back over what Todoist returned, so a task typed
    // or changed while a sync was running stays as you left it until Todoist has it.
    for (const op of outbox) applyOp(op);
    saveCache();
  }

  async function pull(full) {
    const data = await request('/sync', {
      body: { sync_token: full ? '*' : cache.syncToken, resource_types: ['items', 'notes', 'user'] },
    });
    merge(data);
    return data;
  }

  // A recount asks Todoist for the complete list and compares it with the local copy,
  // so a task missed by the quick updates is found and put back.
  async function recount() {
    // After a new key the count starts from scratch: there is no trusted local copy to compare with.
    const fromScratch = cache.syncToken === '*';
    const first = !cache.lastFullAt;
    if (!fromScratch) await pull(false);
    // The memory task is the app's own notebook, not one of the person's tasks, so it is not counted.
    const before = new Set(Object.keys(cache.items).filter((id) => !isMemory(cache.items[id])));
    const data = await pull(true);
    const theirs = new Set((data.items || []).filter((t) => !t.is_deleted && !t.checked && !isMemory(t)).map((t) => t.id));
    // A task with a change still waiting here differs from Todoist on purpose. That is not a mistake
    // in the local copy, so it is left out of the comparison. So is a new task Todoist does not have yet.
    const waiting = new Set(outbox.flatMap((op) => [op.id, realId(op.id)]));
    const counts = (id) => !waiting.has(id) && !String(id).startsWith('tmp-');
    const missing = [...theirs].filter((id) => !before.has(id) && counts(id)).length;
    const extra = [...before].filter((id) => !theirs.has(id) && counts(id)).length;
    const total = theirs.size;
    const compared = !first && !fromScratch;
    cache.lastRecount = { at: cache.lastFullAt, total, missing: compared ? missing : 0, extra: compared ? extra : 0 };
    saveCache();
    if (first) addLog(`First count: ${total} open tasks in Todoist.`);
    else if (fromScratch) addLog(`Recount: ${total} open tasks in Todoist.`);
    else if (missing || extra) addLog(`Recount: ${total} open tasks in Todoist. Corrected ${missing + extra} that the local copy had wrong.`);
    else addLog(`Recount: ${total} open tasks in Todoist, ${total} here. They match.`);
  }

  // ----- writing -----

  // Show one waiting change in the local copy. Safe to repeat: merge() runs it again for every
  // change still in the outbox each time Todoist sends a fresh list.
  function applyOp(op) {
    const id = realId(op.id);
    const item = cache.items[id];
    const at = op.createdAt || new Date().toISOString();
    if (op.kind === 'add') {
      if (idmap[op.tempId] || cache.items[op.tempId]) return;
      cache.items[op.tempId] = {
        id: op.tempId,
        content: op.args.content,
        description: op.args.description || '',
        labels: op.args.labels || [],
        due: op.args.due || null,
        deadline: op.args.deadline || null,
        duration: op.args.duration || null,
        priority: op.args.priority || 1,
        parent_id: op.args.parent_id ? realId(op.args.parent_id) : null,
        child_order: op.args.child_order || 0,
        checked: false,
        is_deleted: false,
        added_at: at,
        updated_at: at,
        _pending: true,
      };
    } else if (op.kind === 'update' && (item || op.snapshot)) {
      // An Undo carries a picture of the task, so it can be shown again even after a fresh list
      // from Todoist took the task off the screen.
      cache.items[id] = Object.assign(item || { ...op.snapshot }, op.args, { id, updated_at: at, _pending: true });
    } else if (op.kind === 'close' && item) {
      delete cache.items[id];
    } else if (op.kind === 'reopen' && op.snapshot) {
      cache.items[id] = { ...op.snapshot, id, _pending: true };
    } else if (op.kind === 'note') {
      if (idmap[op.tempId]) return;
      cache.notes[op.tempId] = { id: op.tempId, item_id: id, content: op.args.content, posted_at: at, is_deleted: false };
    } else if (op.kind === 'unnote') {
      delete cache.notes[id];
    }
  }

  function applyLocal(op) {
    applyOp(op);
    saveCache();
  }

  function enqueue(op) {
    op.uuid = uuid();
    op.createdAt = new Date().toISOString();
    applyLocal(op);
    outbox.push(op);
    saveOutbox();
    onChange();
    flushSoon();
    return op;
  }

  let flushTimer = null;
  function flushSoon(delay = 150) {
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
    if (!retryDelays.length || retryTimer || !token) return;
    // Todoist asked for fewer requests: go straight to the longest wait.
    const step = err && err.status === 429 ? retryDelays.length - 1 : Math.min(retryStep, retryDelays.length - 1);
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

  async function sendOne(op) {
    if (op.kind === 'add') {
      const args = op.args.parent_id ? { ...op.args, parent_id: realId(op.args.parent_id) } : op.args;
      const data = await request('/sync', {
        body: { commands: [{ type: 'item_add', uuid: op.uuid, temp_id: op.tempId, args }] },
      });
      const result = data.sync_status ? data.sync_status[op.uuid] : 'ok';
      if (result && result !== 'ok') throw new ApiError(`Todoist refused the new task: ${result.error || 'unknown reason'}`);
      const newId = data.temp_id_mapping ? data.temp_id_mapping[op.tempId] : null;
      if (newId) {
        idmap[op.tempId] = newId;
        if (cache.items[op.tempId]) {
          cache.items[newId] = { ...cache.items[op.tempId], id: newId };
          delete cache.items[op.tempId];
          // What hangs on the new task by its temporary id now hangs on its real one.
          for (const t of Object.values(cache.items)) if (t.parent_id === op.tempId) t.parent_id = newId;
          for (const n of Object.values(cache.notes)) if (n.item_id === op.tempId) n.item_id = newId;
          saveCache();
        }
      }
    } else if (op.kind === 'note') {
      const data = await request('/sync', {
        body: { commands: [{ type: 'note_add', uuid: op.uuid, temp_id: op.tempId, args: { item_id: realId(op.id), content: op.args.content } }] },
      });
      const result = data.sync_status ? data.sync_status[op.uuid] : 'ok';
      if (result && result !== 'ok') throw new ApiError(`Todoist refused the comment: ${result.error || 'unknown reason'}`);
      const newId = data.temp_id_mapping ? data.temp_id_mapping[op.tempId] : null;
      if (newId) {
        idmap[op.tempId] = newId;
        if (cache.notes[op.tempId]) {
          cache.notes[newId] = { ...cache.notes[op.tempId], id: newId };
          delete cache.notes[op.tempId];
          saveCache();
        }
      }
    } else if (op.kind === 'unnote') {
      const data = await request('/sync', { body: { commands: [{ type: 'note_delete', uuid: op.uuid, args: { id: realId(op.id) } }] } });
      const result = data.sync_status ? data.sync_status[op.uuid] : 'ok';
      if (result && result !== 'ok') throw new ApiError(`Todoist refused to remove the comment: ${result.error || 'unknown reason'}`);
    } else if (op.kind === 'update') {
      const data = await request('/sync', {
        body: { commands: [{ type: 'item_update', uuid: op.uuid, args: { ...op.args, id: realId(op.id) } }] },
      });
      const result = data.sync_status ? data.sync_status[op.uuid] : 'ok';
      if (result && result !== 'ok') throw new ApiError(`Todoist refused the change: ${result.error || 'unknown reason'}`);
    } else if (op.kind === 'close') {
      const id = realId(op.id);
      if (op.recurring && (op.tries > 0 || op.started)) {
        // An earlier attempt may have reached Todoist before the connection dropped.
        // Finishing a repeating task twice would skip a date, so look before sending again.
        // Read Todoist's own answer here: the local copy has this task taken out already.
        const data = await pull(false);
        const now = (data.items || []).find((t) => t.id === id && !t.checked && !t.is_deleted);
        if (now && now.due && now.due.date !== op.dueBefore) {
          // The first attempt did arrive. Show the task on the date Todoist moved it to,
          // with any later waiting change (an Undo, say) laid back over it.
          cache.items[id] = now;
          outbox.slice(1).forEach(applyOp);
          saveCache();
          addLog(`${op.label || 'A finish'} was not sent again: Todoist already has the task on ${now.due.date}.`);
          return;
        }
      }
      if (op.recurring && !op.started) {
        // Written down before it goes: if the page is closed while this is on its way,
        // the next visit looks before sending it again.
        op.started = true;
        saveOutbox();
      }
      await request(`/tasks/${encodeURIComponent(id)}/close`);
    } else if (op.kind === 'reopen') {
      await request(`/tasks/${encodeURIComponent(realId(op.id))}/reopen`);
    }
  }

  async function flush() {
    while (outbox.length) {
      const op = outbox[0];
      try {
        await sendOne(op);
        outbox.shift();
        saveOutbox();
      } catch (err) {
        // The device was disconnected while this was on its way. It is not a refusal: write nothing.
        if (err.stale) throw err;
        if (err.retry || err.auth || err.read) {
          op.tries = (op.tries || 0) + 1;
          saveOutbox();
          throw err;
        }
        // Todoist said no. Keep the change where it can be seen and retried, never drop it silently.
        outbox.shift();
        failed.push({ ...op, error: err.message });
        saveOutbox();
        addLog(`A change was refused and is kept in the Ledger: ${op.label || op.kind}`);
        // An Undo paints the task back from the picture it carries. Now that Todoist has refused it,
        // only the full list can say whether the task is still there, so the next list is a full one.
        if (op.snapshot) {
          cache.syncToken = '*';
          saveCache();
        }
      }
    }
  }

  async function refresh({ full = false } = {}) {
    if (!token) return;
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
          await flush();
          const old = !cache.lastFullAt || Date.now() - new Date(cache.lastFullAt).getTime() > 12 * 3600000;
          if (fullPass || old || cache.syncToken === '*') await recount();
          else await pull(false);
        } while (again || outbox.length);
        retryOff();
        setStatus('ok');
      } catch (err) {
        // Signed out while a request was on its way: its answer is not for this session. Say nothing.
        if (err.stale || !token) return;
        if (err.auth) setStatus('auth', err.message);
        else if (err.retry) {
          setStatus('offline', err.message);
          // The page is going away: there is nobody left to try again for.
          if (!leaving) retryLater(err);
        } else setStatus('error', err.message || 'Something went wrong while syncing');
      } finally {
        busy = null;
        again = false;
        wantFull = false;
      }
    })();
    return busy;
  }

  // ----- public actions -----

  const snapshot = (id) => (cache.items[id] ? JSON.parse(JSON.stringify(cache.items[id])) : null);

  return {
    get items() {
      return Object.values(cache.items).filter((t) => !isMemory(t));
    },
    get notes() {
      return Object.values(cache.notes);
    },
    get status() {
      return status;
    },
    // What is wrong with the link to Todoist right now, or null when the last sync worked.
    // It stays set while the next try is running.
    get trouble() {
      const s = status.state === 'syncing' || status.state === 'idle' ? status.was : status;
      return s && TROUBLE.includes(s.state) ? { state: s.state, message: s.message } : null;
    },
    get outboxCount() {
      return outbox.length;
    },
    get failed() {
      return failed;
    },
    get log() {
      return log;
    },
    get meta() {
      return { lastSyncAt: cache.lastSyncAt, lastFullAt: cache.lastFullAt, lastRecount: cache.lastRecount || null };
    },
    get signedIn() {
      return Boolean(token);
    },
    get isDemo() {
      return Boolean(demo);
    },
    item: (id) => cache.items[id] || null,
    // The id a task has now. A task typed here starts with a temporary id and gets its real one from Todoist.
    resolve: realId,
    snapshot,
    refresh,

    // The app is being put away. Send what is waiting right now, not after the short pause that
    // groups quick taps: a hidden page may not get that pause.
    sendNow() {
      if (!token || !outbox.length) return null;
      if (busy && !flushTimer) return busy;
      clearTimeout(flushTimer);
      flushTimer = null;
      return refresh();
    },

    async signIn(newToken) {
      const next = String(newToken || '').trim();
      if (!sendable(next)) return { ok: false, message: 'That does not look like a Todoist API token' };
      if (busy) await busy;
      epoch += 1;
      token = next;
      demo = token === 'demo' ? createDemoBackend() : null;
      cache = { items: {}, notes: {}, syncToken: '*', lastSyncAt: null, lastFullAt: null, lastRecount: null };
      outbox = [];
      failed = [];
      idmap = {};
      log = [];
      write(K.log, log);
      localStorage.setItem(K.token, token);
      saveCache();
      saveOutbox();
      await refresh({ full: true });
      if (status.state === 'auth' || status.state === 'offline' || status.state === 'error') {
        const message = status.message;
        const state = status.state;
        if (state === 'auth') {
          token = '';
          localStorage.removeItem(K.token);
          status = { state: 'signedout', message };
        }
        return { ok: false, message };
      }
      return { ok: true };
    },

    signOut() {
      epoch += 1;
      retryOff();
      token = '';
      demo = null;
      Object.values(K).forEach((key) => localStorage.removeItem(key));
      cache = { items: {}, notes: {}, syncToken: '*', lastSyncAt: null, lastFullAt: null, lastRecount: null };
      outbox = [];
      failed = [];
      idmap = {};
      log = [];
      setStatus('signedout');
    },

    // Swap a key that stopped working for a new one. Unlike disconnecting, this keeps every change
    // still waiting on this device and sends it with the new key.
    // The old key stays in place until Todoist has accepted the new one and said whose it is, so a
    // mistyped key, a key for another account or a dropped connection changes nothing on this device.
    async replaceToken(newToken, { sure = false } = {}) {
      const next = String(newToken || '').trim();
      const no = (state, message) => ({ ok: false, swapped: false, state, message });
      if (!next || next === 'demo' || demo) return no('auth', 'Paste the new API token first');
      if (!sendable(next)) return no('auth', 'That does not look like a Todoist API token');
      // A copy saved before this device learned whose it is: ask for the tasks too, and compare those.
      const blind = !cache.userId;
      let who;
      try {
        who = await request('/sync', { key: next, body: { sync_token: '*', resource_types: blind ? ['user', 'items'] : ['user'] } });
      } catch (err) {
        if (err.stale) return no('signedout', '');
        if (err.auth) return no('auth', err.message);
        return no(err.retry ? 'offline' : 'error', err.message);
      }
      const theirs = who && who.user && who.user.id != null ? String(who.user.id) : null;
      if (!theirs) return no('error', 'Todoist did not say whose key this is');
      // Let a sync that is still running with the old key finish, so its answer is not read as a verdict on the new one.
      if (busy) await busy;
      if (!token) return no('signedout', '');
      // Compared after the wait: the sync that just ended may be the one that learned whose device this is.
      if (cache.userId && theirs !== cache.userId) return no('auth', 'That key belongs to a different Todoist account');
      if (!cache.userId && !sure) {
        // The tasks this device knows: the saved ones, and the ones a waiting change is about.
        const mine = new Set([...Object.keys(cache.items), ...outbox.map((op) => realId(op.id))].filter((id) => id && !String(id).startsWith('tmp-')));
        const found = (who.items || []).some((t) => mine.has(t.id));
        if (!found && (mine.size || outbox.length)) return no('unsure', 'None of the tasks saved on this device are in the Todoist account this key belongs to');
      }
      token = next;
      localStorage.setItem(K.token, token);
      cache.userId = theirs;
      // The saved verdict was about the old key.
      delete cache.lastEnd;
      // Count from scratch: the new key decides what is in Todoist.
      cache.syncToken = '*';
      saveCache();
      await refresh({ full: true });
      // Disconnected (or signed in afresh) while that ran: this device no longer holds this key.
      if (token !== next) return no('signedout', '');
      return { ok: status.state === 'ok', swapped: true, state: status.state, message: status.message };
    },

    add({ content, description = '', labels = [], day, time = null, minutes = 0, deadline = null, priority = 1, parentId = null, order = 0 }) {
      const tempId = `tmp-${uuid()}`;
      const args = { content, description, labels, due: day ? { date: time ? `${day}T${time}:00` : day } : null };
      if (minutes) args.duration = { amount: minutes, unit: 'minute' };
      if (deadline) args.deadline = { date: deadline, lang: 'en' };
      if (priority > 1) args.priority = priority;
      if (parentId) args.parent_id = parentId;
      if (order) args.child_order = order;
      enqueue({ kind: 'add', tempId, id: tempId, label: `Add "${content}"`, args });
      return tempId;
    },

    /** Put a comment on a task. Only "Why now:" and "Learned:" comments are read back by the app. */
    note(id, content, label) {
      const tempId = `tmp-${uuid()}`;
      enqueue({ kind: 'note', tempId, id, args: { content }, label: label || 'Add a comment' });
      return tempId;
    },

    // What the app learns is kept as comments on one task of its own, so it follows the person to every
    // device the way their tasks do. Each lesson is a separate comment: two devices cannot overwrite each other.
    learn(text) {
      const words = String(text || '').replace(/\s+/g, ' ').trim();
      if (!words) return null;
      const home = Object.values(cache.items).filter(isMemory).sort((a, b) => String(a.added_at).localeCompare(String(b.added_at)))[0];
      const id = home
        ? home.id
        : this.add({
          content: '* Làm Gì memory', // the star means Todoist gives it no box to tick
          description: 'What the Làm Gì app has learned about how you think, one comment for each thing. It reads them every time it sorts a thought. Delete a comment to make it forget. Keep the label.',
          labels: [LABEL.memory],
        });
      return this.note(id, `Learned: ${words}`, 'Remember something about you');
    },
    /** Take a comment off again: a lesson to forget, or a reason that no longer holds. */
    unnote(noteId, label) {
      enqueue({ kind: 'unnote', id: noteId, label: label || 'Forget something about you' });
    },

    update(id, args, label) {
      return enqueue({ kind: 'update', id, args, label: label || 'Update a task' });
    },

    close(id, label) {
      const at = cache.items[id] ? id : realId(id);
      const snap = snapshot(at);
      // Nothing here to finish. A second tap on a task that is already gone must not reach Todoist:
      // there it would finish a repeating task again and skip a date.
      if (!snap) return null;
      const recurring = Boolean(snap.due && snap.due.is_recurring);
      enqueue({ kind: 'close', id: at, recurring, dueBefore: recurring ? snap.due.date : null, label: label || `Finish "${snap.content}"` });
      return snap;
    },

    // Undo a finish or a drop. A repeating task is put back on the date it had.
    restore(snap) {
      if (!snap) return;
      const id = realId(snap.id);
      if (snap.due && snap.due.is_recurring) {
        enqueue({ kind: 'update', id, snapshot: { ...snap, id }, args: { due: snap.due, labels: snap.labels }, label: `Put back "${snap.content}"` });
      } else {
        enqueue({ kind: 'reopen', id, snapshot: { ...snap, id }, label: `Put back "${snap.content}"` });
        enqueue({ kind: 'update', id, args: { labels: snap.labels }, label: `Put back "${snap.content}"` });
      }
    },

    retryFailed(opUuid) {
      const i = failed.findIndex((op) => op.uuid === opUuid);
      if (i < 0) return;
      const [op] = failed.splice(i, 1);
      delete op.error;
      outbox.push(op);
      applyLocal(op);
      saveOutbox();
      onChange();
      flushSoon();
    },

    discardFailed(opUuid) {
      failed = failed.filter((op) => op.uuid !== opUuid);
      saveOutbox();
      onChange();
      refresh({ full: true });
    },
  };
}
