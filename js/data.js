// Data layer. Todoist is the source of truth. This file keeps a local copy for
// instant and offline display, and an outbox so that nothing typed here is ever lost:
// every change waits in the outbox until Todoist confirms it.

import { createDemoBackend } from './demo.js';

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
  constructor(message, { status = 0, retry = false, auth = false } = {}) {
    super(message);
    this.status = status;
    this.retry = retry;
    this.auth = auth;
  }
}

export function createStore({ onChange }) {
  let token = localStorage.getItem(K.token) || '';
  let demo = token === 'demo' ? createDemoBackend() : null;
  let cache = read(K.cache, { items: {}, notes: {}, syncToken: '*', lastSyncAt: null, lastFullAt: null, lastRecount: null });
  let outbox = read(K.outbox, []);
  let failed = read(K.failed, []);
  let idmap = read(K.idmap, {});
  let log = read(K.log, []);
  let status = { state: token ? 'idle' : 'signedout', message: '' };
  let busy = null;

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
    status = { state, message };
    onChange();
  };
  const realId = (id) => idmap[id] || id;

  // Todoist lets a browser send only the Authorization and Content-Type headers,
  // so nothing else is added here.
  async function request(path, { body } = {}) {
    if (demo) return demo.request(path, body);
    let res;
    try {
      res = await fetch(`${API}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw new ApiError('No connection to Todoist', { retry: true });
    }
    if (res.status === 401 || res.status === 403) {
      throw new ApiError('Todoist did not accept the key', { status: res.status, auth: true });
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
      throw new ApiError(`Todoist refused the change (${res.status}) ${detail}`, { status: res.status });
    }
    if (res.status === 204) return {};
    try {
      return await res.json();
    } catch {
      return {};
    }
  }

  // ----- reading -----

  function merge(data) {
    if (data.full_sync) {
      cache.items = {};
      cache.notes = {};
    }
    for (const item of data.items || []) {
      if (item.is_deleted || item.checked) delete cache.items[item.id];
      else cache.items[item.id] = item;
    }
    for (const note of data.notes || []) {
      if (note.is_deleted) delete cache.notes[note.id];
      else if (/^\s*why now:/i.test(note.content || '')) cache.notes[note.id] = note;
    }
    for (const id of Object.keys(cache.notes)) {
      if (!cache.items[cache.notes[id].item_id]) delete cache.notes[id];
    }
    if (data.sync_token) cache.syncToken = data.sync_token;
    cache.lastSyncAt = new Date().toISOString();
    if (data.full_sync) cache.lastFullAt = cache.lastSyncAt;
    saveCache();
  }

  async function pull(full) {
    const data = await request('/sync', {
      body: { sync_token: full ? '*' : cache.syncToken, resource_types: ['items', 'notes'] },
    });
    merge(data);
  }

  // A recount asks Todoist for the complete list and compares it with the local copy,
  // so a task missed by the quick updates is found and put back.
  async function recount() {
    if (cache.syncToken !== '*') await pull(false);
    const before = new Set(Object.keys(cache.items));
    const first = !cache.lastFullAt;
    await pull(true);
    const after = new Set(Object.keys(cache.items));
    const missing = [...after].filter((id) => !before.has(id)).length;
    const extra = [...before].filter((id) => !after.has(id)).length;
    cache.lastRecount = { at: cache.lastFullAt, total: after.size, missing: first ? 0 : missing, extra: first ? 0 : extra };
    saveCache();
    if (first) addLog(`First count: ${after.size} open tasks in Todoist.`);
    else if (missing || extra) addLog(`Recount: ${after.size} open tasks in Todoist. Corrected ${missing + extra} that the local copy had wrong.`);
    else addLog(`Recount: ${after.size} open tasks in Todoist, ${after.size} here. They match.`);
  }

  // ----- writing -----

  function applyLocal(op) {
    const id = op.id;
    const item = cache.items[id];
    if (op.kind === 'add') {
      cache.items[op.tempId] = {
        id: op.tempId,
        content: op.args.content,
        description: op.args.description || '',
        labels: op.args.labels || [],
        due: op.args.due || null,
        deadline: op.args.deadline || null,
        duration: op.args.duration || null,
        priority: 1,
        parent_id: null,
        checked: false,
        is_deleted: false,
        added_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        _pending: true,
      };
    } else if (op.kind === 'update' && item) {
      Object.assign(item, op.args, { id, updated_at: new Date().toISOString(), _pending: true });
    } else if (op.kind === 'close' && item) {
      delete cache.items[id];
    } else if (op.kind === 'reopen' && op.snapshot) {
      cache.items[id] = { ...op.snapshot, _pending: true };
    }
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
    flushTimer = setTimeout(() => refresh(), delay);
  }

  async function sendOne(op) {
    if (op.kind === 'add') {
      const data = await request('/sync', {
        body: { commands: [{ type: 'item_add', uuid: op.uuid, temp_id: op.tempId, args: op.args }] },
      });
      const result = data.sync_status ? data.sync_status[op.uuid] : 'ok';
      if (result && result !== 'ok') throw new ApiError(`Todoist refused the new task: ${result.error || 'unknown reason'}`);
      const newId = data.temp_id_mapping ? data.temp_id_mapping[op.tempId] : null;
      if (newId) {
        idmap[op.tempId] = newId;
        if (cache.items[op.tempId]) {
          cache.items[newId] = { ...cache.items[op.tempId], id: newId };
          delete cache.items[op.tempId];
          saveCache();
        }
      }
    } else if (op.kind === 'update') {
      const data = await request('/sync', {
        body: { commands: [{ type: 'item_update', uuid: op.uuid, args: { ...op.args, id: realId(op.id) } }] },
      });
      const result = data.sync_status ? data.sync_status[op.uuid] : 'ok';
      if (result && result !== 'ok') throw new ApiError(`Todoist refused the change: ${result.error || 'unknown reason'}`);
    } else if (op.kind === 'close') {
      const id = realId(op.id);
      if (op.recurring && op.tries > 0) {
        // An earlier attempt may have reached Todoist before the connection dropped.
        // Finishing a repeating task twice would skip a date, so look before sending again.
        await pull(false);
        const now = cache.items[id];
        if (now && now.due && now.due.date !== op.dueBefore) return;
        if (now) {
          delete cache.items[id];
          saveCache();
        }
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
        if (err.retry || err.auth) {
          op.tries = (op.tries || 0) + 1;
          saveOutbox();
          throw err;
        }
        // Todoist said no. Keep the change where it can be seen and retried, never drop it silently.
        outbox.shift();
        failed.push({ ...op, error: err.message });
        saveOutbox();
        addLog(`A change was refused and is kept in the Ledger: ${op.label || op.kind}`);
      }
    }
  }

  async function refresh({ full = false } = {}) {
    if (!token) return;
    if (busy) return busy;
    busy = (async () => {
      setStatus('syncing');
      try {
        await flush();
        const stale = !cache.lastFullAt || Date.now() - new Date(cache.lastFullAt).getTime() > 12 * 3600000;
        if (full || stale || cache.syncToken === '*') await recount();
        else await pull(false);
        setStatus('ok');
      } catch (err) {
        if (err.auth) setStatus('auth', err.message);
        else if (err.retry) setStatus('offline', err.message);
        else setStatus('error', err.message);
      } finally {
        busy = null;
      }
    })();
    return busy;
  }

  // ----- public actions -----

  const snapshot = (id) => (cache.items[id] ? JSON.parse(JSON.stringify(cache.items[id])) : null);

  return {
    get items() {
      return Object.values(cache.items);
    },
    get notes() {
      return Object.values(cache.notes);
    },
    get status() {
      return status;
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
    item: (id) => cache.items[id] || cache.items[realId(id)] || null,
    resolve: realId,
    snapshot,
    refresh,

    async signIn(newToken) {
      token = newToken.trim();
      demo = token === 'demo' ? createDemoBackend() : null;
      cache = { items: {}, notes: {}, syncToken: '*', lastSyncAt: null, lastFullAt: null, lastRecount: null };
      outbox = [];
      failed = [];
      idmap = {};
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

    add({ content, description = '', labels = [], day, time = null, minutes = 0, deadline = null }) {
      const tempId = `tmp-${uuid()}`;
      const args = { content, description, labels, due: day ? { date: time ? `${day}T${time}:00` : day } : null };
      if (minutes) args.duration = { amount: minutes, unit: 'minute' };
      if (deadline) args.deadline = { date: deadline, lang: 'en' };
      enqueue({ kind: 'add', tempId, id: tempId, label: `Add "${content}"`, args });
      return tempId;
    },

    update(id, args, label) {
      return enqueue({ kind: 'update', id, args, label: label || 'Update a task' });
    },

    close(id, label) {
      const snap = snapshot(id);
      const recurring = Boolean(snap && snap.due && snap.due.is_recurring);
      enqueue({ kind: 'close', id, recurring, dueBefore: recurring ? snap.due.date : null, label: label || `Finish "${snap ? snap.content : ''}"` });
      return snap;
    },

    // Undo a finish or a drop. A repeating task is put back on the date it had.
    restore(snap) {
      if (!snap) return;
      const id = realId(snap.id);
      if (snap.due && snap.due.is_recurring) {
        cache.items[id] = { ...snap, id };
        saveCache();
        enqueue({ kind: 'update', id, args: { due: snap.due, labels: snap.labels }, label: `Put back "${snap.content}"` });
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
