// The data layer against a stand-in for Todoist, with no browser.
// These cover the moments where a change could go missing or the screen could say more than it knows:
// a change made while a sync is running, a sync that fails, a key that stops working, and a double tap.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../js/data.js';

// Node has the Event class but no window to send events to. The store listens for the page being put
// away and brought back, so give it a stand-in where there is none.
if (typeof globalThis.dispatchEvent !== 'function') {
  const page = new EventTarget();
  for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent']) globalThis[name] = page[name].bind(page);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TODAY = '2026-12-22';
const TOMORROW = '2026-12-23';
const nextMonth = (date) => {
  const [y, m, d] = date.slice(0, 10).split('-').map(Number);
  const n = new Date(y, m, d);
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
};

function fakeStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

const isPull = (path, body) => path === '/sync' && body && !body.commands;
const wantsItems = (body) => (body.resource_types || []).includes('items');
const isFullPull = (path, body) => isPull(path, body) && wantsItems(body) && body.sync_token === '*';
const isQuickPull = (path, body) => isPull(path, body) && body.sync_token !== '*';
const isSend = (path, body) => path === '/sync' && Boolean(body && body.commands);
const isClose = (path) => path.endsWith('/close');

// A small in-memory Todoist behind fetch. It records every request so tests can inspect them.
function fakeTodoist() {
  let n = 0;
  let version = 0;
  const items = [];
  const notes = [];
  const seenUuids = new Set();
  const tempMap = {};
  const holds = [];
  const api = { items, notes, requests: [], token: 'good-key', userId: 'u1', offline: false, loseNextReply: false, refuse: null, failSync: 0, forbid: null };
  const stamp = (t) => {
    version += 1;
    t._v = version;
  };
  api.add = (content, o = {}) => {
    const t = {
      id: `id${(n += 1)}`,
      content,
      description: '',
      labels: o.labels || [],
      due: o.day === undefined ? null : { date: o.day, string: o.every || '', is_recurring: Boolean(o.every), lang: 'en' },
      deadline: null,
      duration: null,
      priority: 1,
      parent_id: null,
      checked: false,
      is_deleted: false,
      added_at: '2026-12-15T03:00:00Z',
      updated_at: '2026-12-15T03:00:00Z',
    };
    stamp(t);
    items.push(t);
    return t;
  };
  api.touch = (t, changes) => {
    Object.assign(t, changes);
    stamp(t);
  };
  api.open = () => items.filter((t) => !t.checked && !t.is_deleted);
  api.closes = () => api.requests.filter((r) => r.path.endsWith('/close'));
  api.sends = () => api.requests.filter((r) => isSend(r.path, r.body));
  api.fullPulls = () => api.requests.filter((r) => isFullPull(r.path, r.body));
  // Hold the next matching request at the door until release() is called. `arrived` resolves when it gets there.
  api.hold = (match) => {
    let release;
    let seen;
    const gate = new Promise((r) => {
      release = r;
    });
    const arrived = new Promise((r) => {
      seen = r;
    });
    holds.push({ match, gate, seen });
    return { arrived, release };
  };
  const clean = (t) => {
    const { _v, ...rest } = t;
    return JSON.parse(JSON.stringify(rest));
  };
  const reply = (status, data) => ({
    status,
    ok: status >= 200 && status < 300,
    json: async () => data,
    text: async () => JSON.stringify(data),
  });

  api.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    const body = init.body ? JSON.parse(init.body) : null;
    const i = holds.findIndex((h) => h.match(path, body));
    if (i >= 0) {
      const [h] = holds.splice(i, 1);
      h.seen();
      await h.gate;
    }
    await sleep(1);
    if (api.offline) throw new TypeError('Failed to fetch');
    api.requests.push({ path, body, auth: init.headers.Authorization });
    if (init.headers.Authorization !== `Bearer ${api.token}`) return reply(401, { error: 'bad token' });

    if (path === '/sync') {
      if (api.failSync) return reply(api.failSync, { error: 'Sync is broken' });
      if (body.commands) {
        const out = { sync_status: {}, temp_id_mapping: {} };
        for (const cmd of body.commands) {
          if (api.refuse && api.refuse(cmd)) {
            out.sync_status[cmd.uuid] = { error: 'Invalid argument value', error_code: 20, http_code: 400 };
            continue;
          }
          if (!seenUuids.has(cmd.uuid)) {
            seenUuids.add(cmd.uuid);
            if (cmd.type === 'item_add') {
              const t = api.add(cmd.args.content, { labels: cmd.args.labels, day: cmd.args.due ? cmd.args.due.date : undefined });
              const { priority = 1, parent_id = null, child_order = 0 } = cmd.args;
              Object.assign(t, { priority, parent_id, child_order });
              tempMap[cmd.temp_id] = t.id;
            } else if (cmd.type === 'note_add') {
              version += 1;
              const note = { id: `note${notes.length + 1}`, item_id: cmd.args.item_id, content: cmd.args.content, posted_at: '2026-12-22T03:00:00Z', is_deleted: false, _v: version };
              notes.push(note);
              tempMap[cmd.temp_id] = note.id;
            } else if (cmd.type === 'note_delete') {
              version += 1;
              const note = notes.find((x) => x.id === cmd.args.id);
              if (note) Object.assign(note, { is_deleted: true, _v: version });
            } else if (cmd.type === 'item_update') {
              const t = items.find((x) => x.id === cmd.args.id);
              if (t) {
                const { id, ...changes } = cmd.args;
                if (changes.due) changes.due = { string: '', is_recurring: false, lang: 'en', ...changes.due };
                api.touch(t, changes);
              }
            }
          }
          if (cmd.temp_id && tempMap[cmd.temp_id]) out.temp_id_mapping[cmd.temp_id] = tempMap[cmd.temp_id];
          out.sync_status[cmd.uuid] = 'ok';
        }
        return reply(200, out);
      }
      const full = body.sync_token === '*';
      const since = full ? 0 : Number(body.sync_token);
      const changed = !wantsItems(body) ? [] : full ? api.open() : items.filter((t) => t._v > since);
      const out = { full_sync: full, sync_token: String(version), items: changed.map(clean), notes: notes.filter((x) => (full ? !x.is_deleted : x._v > since)).map(clean) };
      if (full && (body.resource_types || []).includes('user')) out.user = { id: api.userId };
      return reply(200, out);
    }
    const m = path.match(/^\/tasks\/([^/]+)\/(close|reopen)$/);
    if (m) {
      const t = items.find((x) => x.id === m[1]);
      if (!t) return reply(404, { error: 'not found' });
      if (api.forbid === t.id) return reply(403, { error: 'Forbidden' });
      if (m[2] === 'close') {
        if (t.due && t.due.is_recurring) t.due = { ...t.due, date: nextMonth(t.due.date) };
        else t.checked = true;
      } else t.checked = false;
      stamp(t);
      if (api.loseNextReply) {
        // Todoist did the work but the answer never arrived.
        api.loseNextReply = false;
        throw new TypeError('Failed to fetch');
      }
      return reply(204, {});
    }
    return reply(404, { error: 'unknown' });
  };
  return api;
}

// One signed-in device. `views` records what the screen would have shown at every redraw.
// The store is signed out when the test ends, pass or fail, so its 150 ms send timer cannot
// reach into the next test's Todoist.
async function device(t, api, { watch = () => null, options = {} } = {}) {
  const storage = fakeStorage();
  globalThis.localStorage = storage;
  globalThis.fetch = api.fetch;
  const views = [];
  let store = null;
  store = createStore({
    onChange: () => {
      if (store) views.push(watch(store));
    },
    ...options,
  });
  t.after(() => store.signOut());
  const res = await store.signIn(api.token);
  assert.equal(res.ok, true, 'signed in');
  views.length = 0;
  // Let the 150 ms send timer run out and finish whatever it started.
  const done = async () => {
    await sleep(220);
    await store.refresh();
  };
  return { store, storage, views, done };
}

const has = (store, content) => store.items.some((t) => t.content === content);

test('a change made while a sync is running is sent by that same sync', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, done } = await device(t, api);
  const door = api.hold(isPull);
  const running = store.refresh();
  await door.arrived;
  store.add({ content: 'Typed mid-sync', labels: ['work'], day: TODAY });
  door.release();
  await running;
  assert.equal(api.items.filter((t) => t.content === 'Typed mid-sync').length, 1, 'Todoist has it once, with no second trigger');
  assert.equal(store.outboxCount, 0);
  assert.equal(store.status.state, 'ok');
  assert.equal(store.items.find((t) => t.content === 'Typed mid-sync')._pending, undefined, 'and the local copy is the one from Todoist');
  await done();
  assert.equal(api.items.filter((t) => t.content === 'Typed mid-sync').length, 1, 'still once after the send timer ran');
});

test('a task typed during a full recount never leaves the screen', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, views, done } = await device(t, api, { watch: (s) => has(s, 'Typed during the recount') });
  const door = api.hold(isFullPull);
  const running = store.refresh({ full: true });
  await door.arrived;
  store.add({ content: 'Typed during the recount', labels: ['personal'], day: TODAY });
  views.length = 0;
  door.release();
  await running;
  assert.ok(views.length > 0, 'the screen was redrawn');
  assert.ok(views.every(Boolean), 'it was on the screen at every redraw');
  assert.equal(api.items.filter((t) => t.content === 'Typed during the recount').length, 1);
  assert.equal(store.meta.lastRecount.total, 1, 'the recount reports what Todoist held, without the unsent task');
  assert.equal(store.meta.lastRecount.missing + store.meta.lastRecount.extra, 0, 'and does not count the unsent task as a correction');
  await done();
});

test('a waiting change is laid back over what Todoist returns', async (t) => {
  const api = fakeTodoist();
  const a = api.add('Call the bank', { day: TODAY });
  const { store, views, done } = await device(t, api, { watch: (s) => (s.item(a.id) ? s.item(a.id).due.date : 'gone') });
  const door = api.hold(isPull);
  const running = store.refresh();
  await door.arrived;
  api.touch(a, { content: 'Call the bank about the card' }); // edited on another device
  store.update(a.id, { due: { date: TOMORROW } }, 'Move');
  views.length = 0;
  door.release();
  await running;
  assert.ok(views.every((d) => d === TOMORROW), `the move never flickers back (${views.join(', ')})`);
  assert.equal(a.due.date, TOMORROW, 'Todoist has the move');
  assert.equal(store.item(a.id).content, 'Call the bank about the card', 'and the other edit arrived too');
  await done();
});

test('a second tap on Done sends nothing more', async (t) => {
  const api = fakeTodoist();
  const rent = api.add('Pay rent', { day: TODAY, every: 'every month' });
  const once = api.add('One-off', { day: TODAY });
  const { store, done } = await device(t, api);
  assert.ok(store.close(rent.id), 'the first tap returns what Undo needs');
  assert.equal(store.close(rent.id), null, 'the second tap has nothing to finish');
  assert.ok(store.close(once.id));
  assert.equal(store.close(once.id), null);
  assert.equal(store.close('no-such-task'), null);
  assert.equal(store.outboxCount, 2);
  await store.refresh();
  assert.equal(api.closes().length, 2, 'one close each');
  assert.equal(rent.due.date, nextMonth(TODAY), 'the repeating task moved one month, not two');
  await done();
});

test('a repeating task is not finished twice when the answer is lost, and shows on its next date', async (t) => {
  const api = fakeTodoist();
  const rent = api.add('Pay rent', { day: TODAY, every: 'every month' });
  const { store, done } = await device(t, api);
  api.loseNextReply = true;
  store.close(rent.id);
  await store.refresh();
  assert.equal(store.trouble.state, 'offline');
  assert.equal(store.outboxCount, 1);
  await store.refresh();
  assert.equal(api.closes().length, 1, 'the retry looked first and did not close again');
  assert.equal(rent.due.date, nextMonth(TODAY));
  assert.equal(store.outboxCount, 0);
  assert.equal(store.item(rent.id).due.date, nextMonth(TODAY), 'it is back on the screen on its next date');
  await done();
});

test('Undo after a lost answer puts a repeating task back on its date', async (t) => {
  const api = fakeTodoist();
  const rent = api.add('Pay rent', { day: TODAY, every: 'every month' });
  const { store, done } = await device(t, api);
  api.loseNextReply = true;
  const snap = store.close(rent.id);
  await store.refresh();
  store.restore(snap);
  await store.refresh();
  assert.equal(api.closes().length, 1);
  assert.equal(rent.due.date, TODAY, 'Todoist has it back on today');
  assert.equal(rent.due.is_recurring, true);
  assert.equal(store.item(rent.id).due.date, TODAY);
  assert.equal(store.outboxCount, 0);
  await done();
});

test('a sync that fails is reported, and stays reported while the next try runs', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, done } = await device(t, api);
  assert.equal(store.trouble, null);
  api.failSync = 400;
  await store.refresh();
  assert.equal(store.status.state, 'error');
  assert.equal(store.trouble.state, 'error');
  assert.match(store.trouble.message, /400/);
  assert.equal(store.items.length, 1, 'the saved copy is still shown');

  const door = api.hold(isPull);
  const running = store.refresh();
  await door.arrived;
  assert.equal(store.status.state, 'syncing');
  assert.equal(store.trouble.state, 'error', 'no "all in place" between two failed tries');
  api.failSync = 0;
  door.release();
  await running;
  assert.equal(store.trouble, null, 'cleared by the first sync that works');
  await done();
});

test('a dead key is replaced without losing the changes waiting on the device', async (t) => {
  const api = fakeTodoist();
  const a = api.add('Existing', { day: TODAY });
  const { store, storage, done } = await device(t, api);
  api.token = 'new-key'; // the old key was revoked
  store.add({ content: 'Typed with a dead key', labels: ['work'], day: TODAY });
  store.close(a.id);
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  assert.equal(store.outboxCount, 2);

  const bad = await store.replaceToken('  wrong-key ');
  assert.equal(bad.ok, false);
  assert.equal(bad.state, 'auth');
  assert.equal(store.outboxCount, 2, 'a wrong key costs nothing');
  assert.equal(storage.getItem('keel.token'), 'good-key', 'and is not kept');
  assert.equal((await store.replaceToken('')).ok, false);

  const good = await store.replaceToken('new-key');
  assert.equal(good.ok, true);
  assert.equal(store.trouble, null);
  assert.equal(store.outboxCount, 0);
  assert.equal(api.items.filter((t) => t.content === 'Typed with a dead key').length, 1, 'the waiting task was sent with the new key');
  assert.equal(a.checked, true, 'and so was the finish');
  assert.equal(storage.getItem('keel.token'), 'new-key');
  assert.ok(has(store, 'Typed with a dead key'));
  assert.equal(store.items.length, 1);
  await done();
});

test('a new key entered with no connection changes nothing, and works once online', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage } = await device(t, api);
  api.token = 'new-key';
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  api.offline = true;
  const res = await store.replaceToken('new-key');
  assert.equal(res.ok, false);
  assert.equal(res.swapped, false);
  assert.equal(res.state, 'offline');
  assert.equal(storage.getItem('keel.token'), 'good-key', 'the old key is still the one on the device');
  assert.equal(store.trouble.state, 'auth', 'so the screen still asks for a new key');
  api.offline = false;
  assert.equal((await store.replaceToken('new-key')).ok, true);
  assert.equal(store.trouble, null);
});

test('a key from another Todoist account is refused before anything is sent with it', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage } = await device(t, api);
  api.token = 'other-key'; // a working key, but for someone else's account
  api.userId = 'u2';
  store.add({ content: 'Private thought', labels: ['personal'], day: TODAY });
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  const res = await store.replaceToken('other-key');
  assert.equal(res.ok, false);
  assert.equal(res.state, 'auth');
  assert.match(res.message, /different Todoist account/);
  assert.ok(api.sends().every((r) => r.auth === 'Bearer good-key'), 'no change was sent with the other key');
  assert.equal(api.items.some((x) => x.content === 'Private thought'), false, 'the other account did not get the task');
  assert.equal(store.outboxCount, 1, 'it is still waiting here');
  assert.equal(store.failed.length, 0);
  assert.equal(storage.getItem('keel.token'), 'good-key');
});

test('a pasted key with a character that cannot be sent is refused at the door', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage } = await device(t, api);
  api.token = 'new-key';
  store.add({ content: 'Waiting', labels: ['work'], day: TODAY });
  await store.refresh();
  const asked = api.requests.length;
  for (const pasted of ['\u200bnew-key', 'new\u2026key', '\u201cnew-key\u201d', 'new key']) {
    const res = await store.replaceToken(pasted);
    assert.equal(res.ok, false);
    assert.equal(res.state, 'auth', 'the form stays, with a reason');
    assert.match(res.message, /does not look like/);
  }
  assert.equal(api.requests.length, asked, 'nothing was sent');
  assert.equal(storage.getItem('keel.token'), 'good-key');
  assert.equal(store.trouble.state, 'auth');
  assert.equal(store.outboxCount, 1);
  assert.equal((await store.replaceToken('new-key')).ok, true);

  globalThis.localStorage = fakeStorage();
  const fresh = createStore({ onChange: () => {} });
  const first = await fresh.signIn('\u200bnew-key');
  assert.equal(first.ok, false);
  assert.match(first.message, /does not look like/);
  assert.equal(globalThis.localStorage.getItem('keel.token'), null, 'and a first sign-in stores nothing either');
});

test('a new key pasted while a sync with the old key is still running is judged on its own', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage } = await device(t, api);
  api.token = 'new-key';
  const door = api.hold(isPull);
  const running = store.refresh(); // still using the dead key
  await door.arrived;
  const swap = store.replaceToken('new-key');
  await sleep(20);
  door.release();
  const res = await swap;
  await running;
  assert.equal(res.ok, true, 'the old sync failing is not read as a verdict on the new key');
  assert.equal(storage.getItem('keel.token'), 'new-key');
  assert.equal(store.trouble, null);
});

test('403 from the sync itself is about the key, and keeps every waiting change in line', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store } = await device(t, api);
  api.failSync = 403;
  store.add({ content: 'Waiting', labels: ['work'], day: TODAY });
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  assert.equal(store.outboxCount, 1);
  assert.equal(store.failed.length, 0, 'nothing was filed as refused');
});

test('a change Todoist forbids on one task is set aside and does not block the rest', async (t) => {
  const api = fakeTodoist();
  const locked = api.add('In a project I cannot edit', { day: TODAY });
  const { store, done } = await device(t, api);
  api.forbid = locked.id;
  store.close(locked.id);
  store.add({ content: 'Later change', labels: ['work'], day: TODAY });
  await store.refresh();
  assert.equal(store.trouble, null, 'the key is fine');
  assert.equal(store.failed.length, 1);
  assert.match(store.failed[0].label, /In a project I cannot edit/);
  assert.equal(api.items.filter((t) => t.content === 'Later change').length, 1, 'the change behind it went through');
  assert.equal(store.outboxCount, 0);
  await done();
});

test('a refused new task that is tried again shows on the screen again', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, done } = await device(t, api);
  api.refuse = (cmd) => cmd.type === 'item_add';
  store.add({ content: 'Refused thought', labels: ['work'], day: TODAY });
  await store.refresh({ full: true });
  assert.equal(store.failed.length, 1);
  assert.equal(has(store, 'Refused thought'), false, 'the recount shows what Todoist holds');
  api.refuse = null;
  store.retryFailed(store.failed[0].uuid);
  assert.equal(has(store, 'Refused thought'), true, 'shown again at once');
  await store.refresh();
  assert.equal(api.items.filter((t) => t.content === 'Refused thought').length, 1);
  assert.equal(store.failed.length, 0);
  await done();
});

test('disconnecting while a sync is on its way leaves nothing behind', async (t) => {
  const api = fakeTodoist();
  api.add('Private task', { day: TODAY });
  const { store, storage } = await device(t, api);
  const door = api.hold(isFullPull);
  const running = store.refresh({ full: true });
  await door.arrived;
  store.signOut();
  door.release();
  await running;
  await sleep(20);
  assert.equal(store.status.state, 'signedout');
  assert.equal(store.items.length, 0);
  assert.equal(storage.getItem('keel.cache.v1'), null, 'the late answer was not written back to the device');
  assert.equal(storage.getItem('keel.token'), null);
});

test('a task typed during a recount is on the screen in the gap before it is sent', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store } = await device(t, api);
  const list = api.hold(isFullPull);
  const running = store.refresh({ full: true });
  await list.arrived;
  store.add({ content: 'Typed in the gap', labels: ['work'], day: TODAY });
  const send = api.hold(isSend);
  list.release();
  await send.arrived; // Todoist's list has replaced the local copy; the new task has not been sent yet
  assert.equal(has(store, 'Typed in the gap'), true, 'still on the screen');
  assert.equal(api.items.some((x) => x.content === 'Typed in the gap'), false);
  send.release();
  await running;
  assert.equal(api.items.filter((x) => x.content === 'Typed in the gap').length, 1);
});

test('a move made during a sync does not snap back in the gap before it is sent', async (t) => {
  const api = fakeTodoist();
  const a = api.add('Call the bank', { day: TODAY });
  const { store } = await device(t, api);
  const list = api.hold(isQuickPull);
  const running = store.refresh();
  await list.arrived;
  api.touch(a, { content: 'Call the bank about the card' }); // so the list coming back carries this task
  store.update(a.id, { due: { date: TOMORROW } }, 'Move');
  const send = api.hold(isSend);
  list.release();
  await send.arrived;
  assert.equal(store.item(a.id).due.date, TOMORROW, 'the move is still shown');
  assert.equal(store.item(a.id).content, 'Call the bank about the card');
  send.release();
  await running;
  assert.equal(a.due.date, TOMORROW);
});

test('Undo on a repeating task during a sync keeps the task on the screen', async (t) => {
  const api = fakeTodoist();
  const rent = api.add('Pay rent', { day: TODAY, every: 'every month' });
  const { store, storage } = await device(t, api);
  const list = api.hold(isQuickPull);
  const running = store.refresh();
  await list.arrived;
  const snap = store.close(rent.id);
  store.restore(snap);
  const closing = api.hold(isClose);
  list.release();
  await closing.arrived; // the list has been merged; neither the finish nor the Undo has been sent
  assert.ok(store.item(rent.id), 'the task is on the screen');
  assert.equal(store.item(rent.id).due.date, TODAY);
  assert.ok(JSON.parse(storage.getItem('keel.cache.v1')).items[rent.id], 'and in the saved copy, so a reload shows it too');
  closing.release();
  await running;
  assert.equal(api.closes().length, 1);
  assert.equal(rent.due.date, TODAY, 'Todoist ends with it back on today');
  assert.equal(rent.due.is_recurring, true);
  assert.equal(store.outboxCount, 0);
});

test('a recount does not call a change that is still waiting a correction', async (t) => {
  const api = fakeTodoist();
  const a = api.add('Existing', { day: TODAY });
  api.add('Other', { day: TODAY });
  const { store } = await device(t, api);
  for (const act of [() => store.add({ content: 'Typed early', labels: ['work'], day: TODAY }), () => store.close(a.id)]) {
    const quick = api.hold(isQuickPull); // the quick update that opens a recount
    const running = store.refresh({ full: true });
    await quick.arrived;
    act();
    quick.release();
    await running;
    assert.equal(store.meta.lastRecount.missing + store.meta.lastRecount.extra, 0);
  }
  assert.equal(store.log.some((l) => /Corrected/.test(l.text)), false);
  assert.equal(store.outboxCount, 0);
});

test('a recount asked for while a sync is running happens in that same sync', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store } = await device(t, api);
  const quick = api.hold(isQuickPull);
  const first = store.refresh();
  await quick.arrived;
  const before = api.fullPulls().length;
  const second = store.refresh({ full: true });
  quick.release();
  await Promise.all([first, second]);
  assert.equal(api.fullPulls().length, before + 1, 'the full list was fetched before the caller was told it finished');
});

test('a task can be finished by the temporary id it had when it was typed', async (t) => {
  const api = fakeTodoist();
  const { store } = await device(t, api);
  const tmp = store.add({ content: 'Typed then ticked', labels: ['work'], day: TODAY });
  await store.refresh(); // Todoist has given it a real id by now
  assert.equal(store.item(tmp), null);
  assert.ok(store.close(tmp), 'the tick still finds it');
  await store.refresh();
  assert.equal(api.items.find((x) => x.content === 'Typed then ticked').checked, true);
});

test('disconnecting while a change is being sent leaves nothing behind', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage } = await device(t, api);
  const send = api.hold(isSend);
  store.add({ content: 'Private thought', labels: ['personal'], day: TODAY });
  await send.arrived;
  store.signOut();
  send.release();
  await sleep(40);
  assert.deepEqual([...storage.map.keys()], [], 'nothing was written back to the device');
  assert.equal(store.failed.length, 0, 'and the change was not filed as refused');
  assert.equal(store.log.length, 0);
  assert.ok(api.requests.every((r) => r.auth === 'Bearer good-key'), 'no request went out without a key');
});

test('a sync problem is still shown after a reload, until a sync works', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store } = await device(t, api);
  api.failSync = 400;
  await store.refresh();
  assert.equal(store.trouble.state, 'error');

  const reloaded = createStore({ onChange: () => {} }); // the same device, opened again
  t.after(() => reloaded.signOut());
  assert.equal(reloaded.trouble.state, 'error', 'known before the first sync has even started');
  const door = api.hold(isPull);
  const running = reloaded.refresh();
  await door.arrived;
  assert.equal(reloaded.trouble.state, 'error', 'and while it runs');
  api.failSync = 0;
  door.release();
  await running;
  assert.equal(reloaded.trouble, null);
  assert.equal(createStore({ onChange: () => {} }).trouble, null, 'a good sync clears it for the next visit too');
});

test('after a new key, the first count does not report corrections that never were', async (t) => {
  const api = fakeTodoist();
  const a = api.add('Existing', { day: TODAY });
  const rent = api.add('Pay rent', { day: TODAY, every: 'every month' });
  const { store } = await device(t, api);
  api.token = 'new-key';
  store.update(a.id, { labels: ['work'] }, 'Sort'); // tried once with the dead key
  await store.refresh();
  store.close(rent.id); // queued behind it, never tried
  assert.equal(store.trouble.state, 'auth');
  assert.equal((await store.replaceToken('new-key')).ok, true);
  assert.equal(rent.due.date, nextMonth(TODAY), 'the finish arrived once');
  assert.equal(store.meta.lastRecount.missing + store.meta.lastRecount.extra, 0);
  assert.equal(store.log.some((l) => /Corrected/.test(l.text)), false);
  assert.equal(store.item(rent.id).due.date, nextMonth(TODAY));
});

// ---------- a new key: disconnects, padded keys, and whose account it is ----------

test('disconnecting while a new key waits for the running sync leaves the device disconnected', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage } = await device(t, api);
  api.token = 'new-key';
  const door = api.hold(isPull);
  const running = store.refresh(); // still using the dead key
  await door.arrived;
  const swap = store.replaceToken('new-key');
  await sleep(20); // Todoist has said yes to the new key; the swap now waits for the old sync
  store.signOut();
  door.release();
  const res = await swap;
  await running;
  assert.equal(res.ok, false);
  assert.equal(res.swapped, false);
  assert.equal(res.state, 'signedout', 'nothing to say about a key on a device that was disconnected');
  assert.equal(store.signedIn, false, 'the new key did not sign the device back in');
  assert.equal(storage.getItem('keel.token'), null, 'and was not stored');
  await sleep(220);
  assert.equal(api.requests.filter((r) => r.auth === 'Bearer new-key').length, 1, 'the only request with the new key was the check');
});

test('disconnecting while Todoist is still checking a new key says nothing and stores nothing', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage } = await device(t, api);
  api.token = 'new-key';
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  const door = api.hold(isPull); // the check of the new key
  const swap = store.replaceToken('new-key');
  await door.arrived;
  store.signOut();
  door.release();
  const res = await swap;
  assert.equal(res.swapped, false);
  assert.equal(res.state, 'signedout');
  assert.equal(res.message, '', 'no error text is left behind for the next visit to the form');
  assert.equal(storage.getItem('keel.token'), null);
  assert.equal(store.signedIn, false);
});

test('a key pasted with a space or a line break around it is accepted, at sign-in and as a new key', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const storage = fakeStorage();
  globalThis.localStorage = storage;
  globalThis.fetch = api.fetch;
  const store = createStore({ onChange: () => {} });
  t.after(() => store.signOut());
  assert.equal((await store.signIn('  good-key\n')).ok, true);
  assert.equal(storage.getItem('keel.token'), 'good-key');
  api.token = 'new-key';
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  assert.equal((await store.replaceToken('\tnew-key \n')).ok, true);
  assert.equal(storage.getItem('keel.token'), 'new-key');
  assert.equal(api.requests.at(-1).auth, 'Bearer new-key');
});

test('a new key accepted just before the connection drops is kept, and is not reported as done', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage, done } = await device(t, api);
  api.token = 'new-key';
  store.add({ content: 'Waiting', labels: ['work'], day: TODAY });
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  const door = api.hold(isSend); // the first change sent with the new key
  const swap = store.replaceToken('new-key');
  await door.arrived;
  api.offline = true;
  door.release();
  const res = await swap;
  assert.equal(res.ok, false, 'the sync after the swap did not finish');
  assert.equal(res.swapped, true, 'but the key was accepted and is the one in use');
  assert.equal(res.state, 'offline');
  assert.equal(storage.getItem('keel.token'), 'new-key');
  assert.equal(store.outboxCount, 1, 'the change is still waiting');
  assert.equal(store.trouble.state, 'offline', 'the screen no longer asks for a key');
  api.offline = false;
  await done();
  assert.equal(store.trouble, null);
  assert.equal(store.outboxCount, 0);
  assert.equal(api.items.filter((x) => x.content === 'Waiting').length, 1, 'sent once, with the new key');
});

test('signing in again while the last session\'s sync is still on its way starts from a clean, full list', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage } = await device(t, api);
  const door = api.hold(isPull);
  const running = store.refresh();
  await door.arrived;
  store.signOut();
  const again = store.signIn('good-key');
  await sleep(20);
  door.release();
  const res = await again;
  await running;
  assert.equal(res.ok, true);
  assert.equal(store.status.state, 'ok', 'the new session ran its own sync');
  assert.ok(has(store, 'Existing'), 'and has the tasks');
  assert.equal(storage.getItem('keel.token'), 'good-key');
  assert.equal(JSON.parse(storage.getItem('keel.cache.v1')).userId, 'u1');
});

test('a device that never recorded whose it is asks before taking a key for an account with none of its tasks', async (t) => {
  const api = fakeTodoist();
  const a = api.add('Existing', { day: TODAY });
  const first = await device(t, api);
  // The copy on this device was saved by the version before this one: it does not say whose account it is.
  const saved = JSON.parse(first.storage.getItem('keel.cache.v1'));
  delete saved.userId;
  first.storage.setItem('keel.cache.v1', JSON.stringify(saved));
  const store = createStore({ onChange: () => {} });
  t.after(() => store.signOut());
  // The key on the device is dead, so no sync can tell it. A change is waiting.
  api.token = 'other-key';
  store.add({ content: 'Private thought', labels: ['personal'], day: TODAY });
  store.update(a.id, { labels: ['work'] }, 'Sort "Existing"');
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  // The pasted key works, but it is for someone else's Todoist: other tasks, another user.
  api.userId = 'u2';
  api.items.length = 0;
  api.add('Somebody else task', { day: TODAY });
  const res = await store.replaceToken('other-key');
  assert.equal(res.ok, false);
  assert.equal(res.swapped, false, 'the key is not taken on a guess');
  assert.equal(res.state, 'unsure');
  assert.equal(first.storage.getItem('keel.token'), 'good-key');
  assert.ok(api.sends().every((r) => r.auth === 'Bearer good-key'), 'nothing waiting here was sent with the other key');
  assert.equal(api.items.some((x) => x.content === 'Private thought'), false, 'the other account did not get the task');
  assert.equal(store.outboxCount, 2);
  assert.equal(store.failed.length, 0);
  assert.ok(has(store, 'Existing'), 'the saved copy is still on the screen');
  // Saying "use it anyway" is still possible, so nobody is locked out when every saved task has gone from Todoist.
  const forced = await store.replaceToken('other-key', { sure: true });
  assert.equal(forced.swapped, true);
});

test('a device that never recorded whose it is takes its own new key without asking', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const first = await device(t, api);
  const saved = JSON.parse(first.storage.getItem('keel.cache.v1'));
  delete saved.userId;
  first.storage.setItem('keel.cache.v1', JSON.stringify(saved));
  const store = createStore({ onChange: () => {} });
  t.after(() => store.signOut());
  api.token = 'new-key';
  store.add({ content: 'Waiting', labels: ['work'], day: TODAY });
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  const res = await store.replaceToken('new-key');
  assert.equal(res.ok, true, 'the saved tasks are in this account, so there is nothing to ask');
  assert.equal(api.items.filter((x) => x.content === 'Waiting').length, 1);
  assert.equal(JSON.parse(first.storage.getItem('keel.cache.v1')).userId, 'u1', 'and now the device knows whose it is');
});

test('the account is compared after the running sync has ended, not before', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const first = await device(t, api);
  const saved = JSON.parse(first.storage.getItem('keel.cache.v1'));
  delete saved.userId;
  first.storage.setItem('keel.cache.v1', JSON.stringify(saved));
  const store = createStore({ onChange: () => {} });
  t.after(() => store.signOut());
  // A second, working key that belongs to another account, next to the device's own working key.
  const mine = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init.headers.Authorization !== 'Bearer other-key') return mine(url, init);
    const data = { full_sync: true, sync_token: 'x', items: [], notes: [], user: { id: 'u2' } };
    return { status: 200, ok: true, json: async () => data, text: async () => JSON.stringify(data) };
  };
  const door = api.hold(isFullPull);
  const running = store.refresh({ full: true }); // this sync is the one that learns whose device it is
  await door.arrived;
  const swap = store.replaceToken('other-key');
  await sleep(20);
  door.release();
  const res = await swap;
  await running;
  assert.equal(res.swapped, false);
  assert.equal(res.state, 'auth');
  assert.match(res.message, /different Todoist account/);
  assert.equal(first.storage.getItem('keel.token'), 'good-key');
  assert.ok(has(store, 'Existing'));
});

test('an answer that does not say whose key it is does not replace the key', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage } = await device(t, api);
  api.token = 'new-key';
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  api.userId = null; // Todoist answers 200, with no user in it
  const res = await store.replaceToken('new-key');
  assert.equal(res.ok, false);
  assert.equal(res.swapped, false);
  assert.equal(res.state, 'error');
  assert.equal(storage.getItem('keel.token'), 'good-key');
  api.userId = 'u1';
  assert.equal((await store.replaceToken('new-key')).ok, true);
});

test('disconnecting while the first sync with a new key runs is not reported as a key that was accepted', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage } = await device(t, api);
  api.token = 'new-key';
  store.add({ content: 'Waiting', labels: ['work'], day: TODAY });
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  const door = api.hold(isSend); // the first change sent with the new key
  const swap = store.replaceToken('new-key');
  await door.arrived;
  store.signOut();
  door.release();
  const res = await swap;
  assert.equal(res.state, 'signedout');
  assert.equal(res.swapped, false, 'the device holds no key now, so the form has nothing to announce');
  assert.equal(storage.getItem('keel.token'), null);
  assert.equal(store.signedIn, false);
});

test('a read that fails while checking a repeating finish does not file the finish as refused', async (t) => {
  const api = fakeTodoist();
  const rent = api.add('Pay rent', { day: TODAY, every: 'every month' });
  const { store } = await device(t, api);
  api.offline = true;
  store.close(rent.id);
  await sleep(220);
  await store.refresh(); // tried once, with no connection
  assert.equal(store.outboxCount, 1);
  api.offline = false;
  api.failSync = 400; // the look-before-sending read now answers with an error
  await store.refresh();
  assert.equal(store.trouble.state, 'error');
  assert.equal(store.failed.length, 0, 'the finish was never sent, so Todoist cannot have refused it');
  assert.equal(store.outboxCount, 1, 'it is still waiting');
  api.failSync = 0;
  await store.refresh();
  assert.equal(store.outboxCount, 0);
  assert.equal(rent.due.date, nextMonth(TODAY), 'and goes through once the read works');
  assert.equal(api.closes().length, 1);
});

test('a device that never recorded whose it is also asks when its saved tasks were all finished here and are waiting', async (t) => {
  const api = fakeTodoist();
  const a = api.add('Existing', { day: TODAY });
  const first = await device(t, api);
  const saved = JSON.parse(first.storage.getItem('keel.cache.v1'));
  delete saved.userId;
  first.storage.setItem('keel.cache.v1', JSON.stringify(saved));
  const store = createStore({ onChange: () => {} });
  t.after(() => store.signOut());
  api.token = 'other-key';
  store.close(a.id); // the only saved task is finished here, so the saved copy has no task left in it
  store.add({ content: 'Private thought', labels: ['personal'], day: TODAY });
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  api.userId = 'u2'; // the pasted key works, but it is for someone else's Todoist
  api.items.length = 0;
  api.add('Somebody else task', { day: TODAY });
  const res = await store.replaceToken('other-key');
  assert.equal(res.swapped, false, 'the key is not taken on a guess');
  assert.equal(res.state, 'unsure');
  assert.equal(first.storage.getItem('keel.token'), 'good-key');
  assert.equal(api.requests.filter((r) => r.auth === 'Bearer other-key' && (isSend(r.path, r.body) || isClose(r.path))).length, 0, 'nothing waiting here was sent with the other key');
  assert.equal(api.items.some((x) => x.content === 'Private thought'), false);
  assert.equal(store.outboxCount, 2);
  assert.equal(store.failed.length, 0);
});

test('a device that never recorded whose it is takes its own key without asking when its only saved task is waiting to be finished', async (t) => {
  const api = fakeTodoist();
  const a = api.add('Existing', { day: TODAY });
  const first = await device(t, api);
  const saved = JSON.parse(first.storage.getItem('keel.cache.v1'));
  delete saved.userId;
  first.storage.setItem('keel.cache.v1', JSON.stringify(saved));
  const store = createStore({ onChange: () => {} });
  t.after(() => store.signOut());
  api.token = 'new-key';
  store.close(a.id);
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  const res = await store.replaceToken('new-key');
  assert.equal(res.ok, true, 'the task the waiting finish is about is in this account, so there is nothing to ask');
  assert.equal(a.checked, true, 'and the finish went through');
  assert.equal(store.outboxCount, 0);
});

// ---------- late answers, a page closed mid-finish, and Undo of a task deleted elsewhere ----------

test('disconnecting leaves nothing behind, whatever answer was on its way', async (t) => {
  // slow: the answer has started to arrive and is still being read when the device is disconnected.
  // held: the request itself is still on its way.
  const sort = (store, a) => store.update(a.id, { labels: ['work'] }, 'Sort "Private task"');
  const cases = [
    { name: 'a list still being read', slow: isPull },
    { name: 'the answer to a new task still being read', slow: isSend, change: (store) => store.add({ content: 'Private thought', labels: ['personal'], day: TODAY }) },
    { name: 'a 403 on one task still being read', slow: isClose, set: (api, a) => { api.forbid = a.id; }, change: (store, a) => store.close(a.id) },
    { name: 'a 400 still being read', slow: isSend, set: (api) => { api.failSync = 400; }, change: sort },
    { name: 'a finish on its way', held: isClose, change: (store, a) => store.close(a.id) },
    { name: 'a change on its way when the connection drops', held: isSend, then: (api) => { api.offline = true; }, change: sort },
  ];
  for (const c of cases) {
    const api = fakeTodoist();
    const a = api.add('Private task', { day: TODAY });
    const { store, storage } = await device(t, api);
    if (c.set) c.set(api, a);
    let reading;
    let finish;
    const started = new Promise((r) => { reading = r; });
    const rest = new Promise((r) => { finish = r; });
    if (c.slow) {
      globalThis.fetch = async (url, init) => {
        const res = await api.fetch(url, init);
        const path = new URL(url).pathname.replace('/api/v1', '');
        if (!c.slow(path, init.body ? JSON.parse(init.body) : null)) return res;
        const wait = (readBody) => async () => {
          reading();
          await rest;
          return readBody();
        };
        return { ...res, json: wait(res.json), text: wait(res.text) };
      };
    }
    const door = c.held ? api.hold(c.held) : null;
    if (c.change) c.change(store, a);
    const running = store.refresh();
    await (door ? door.arrived : started);
    store.signOut();
    if (c.then) c.then(api);
    if (door) door.release();
    finish();
    await running;
    await sleep(40);
    assert.deepEqual([...storage.map.keys()], [], `${c.name}: nothing was written back to the device`);
    assert.equal(store.failed.length, 0, `${c.name}: nothing was filed as refused`);
    assert.equal(store.log.length, 0, `${c.name}: nothing was added to the log`);
    assert.equal(store.items.length, 0, `${c.name}: nothing is shown`);
    assert.equal(store.status.state, 'signedout', c.name);
  }
});

test('an Undo waiting behind a finish that had already arrived stays on the screen', async (t) => {
  const api = fakeTodoist();
  const rent = api.add('Pay rent', { day: TODAY, every: 'every month' });
  const { store, done } = await device(t, api);
  api.loseNextReply = true;
  const snap = store.close(rent.id);
  await store.refresh(); // Todoist moved it on; the answer was lost
  store.restore(snap); // Undo
  const send = api.hold(isSend); // the Undo, held at the door
  const running = store.refresh();
  await send.arrived; // the retry has looked, seen that the finish arrived, and not sent it again
  assert.equal(api.closes().length, 1);
  assert.equal(store.item(rent.id).due.date, TODAY, 'the Undo is still shown while it waits');
  send.release();
  await running;
  assert.equal(rent.due.date, TODAY);
  assert.equal(store.item(rent.id).due.date, TODAY);
  await done();
});

test('a repeating task is not finished twice when the page is closed before the answer arrives', async (t) => {
  const api = fakeTodoist();
  const rent = api.add('Pay rent', { day: TODAY, every: 'every month' });
  const { store } = await device(t, api);
  // Todoist does the work, but the page is closed before the answer gets back to it.
  let reached;
  const arrived = new Promise((r) => { reached = r; });
  globalThis.fetch = async (url, init) => {
    const res = await api.fetch(url, init);
    if (!isClose(new URL(url).pathname)) return res;
    reached();
    return new Promise(() => {});
  };
  store.close(rent.id);
  store.refresh();
  await arrived;
  assert.equal(rent.due.date, nextMonth(TODAY));

  globalThis.fetch = api.fetch;
  const reopened = createStore({ onChange: () => {} }); // the same device, opened again
  t.after(() => reopened.signOut());
  await reopened.refresh();
  assert.equal(api.closes().length, 1, 'the finish was not sent a second time');
  assert.equal(rent.due.date, nextMonth(TODAY), 'no date was skipped');
  assert.equal(reopened.outboxCount, 0);
  assert.equal(reopened.item(rent.id).due.date, nextMonth(TODAY), 'and it shows on its next date');
});

test('an Undo does not put a task that was deleted elsewhere back on the screen', async (t) => {
  for (const todoist of ['refuses the Undo', 'accepts the Undo and says nothing more']) {
    const api = fakeTodoist();
    api.add('Existing', { day: TODAY });
    const rent = api.add('Pay rent', { day: TODAY, every: 'every month' });
    const { store, done } = await device(t, api);
    api.offline = true;
    const snap = store.close(rent.id);
    await store.refresh(); // tried once, no connection
    store.restore(snap); // Undo, still offline
    assert.ok(store.item(rent.id));
    // Meanwhile the task is deleted on another device, so Todoist refuses the finish.
    api.touch(rent, { is_deleted: true });
    api.forbid = rent.id;
    if (todoist === 'refuses the Undo') api.refuse = (cmd) => cmd.type === 'item_update' && cmd.args.id === rent.id;
    else {
      globalThis.fetch = async (url, init) => {
        const cmd = init.body ? (JSON.parse(init.body).commands || [])[0] : null;
        if (cmd && cmd.type === 'item_update') return { status: 200, ok: true, json: async () => ({ sync_status: { [cmd.uuid]: 'ok' } }), text: async () => '' };
        return api.fetch(url, init);
      };
    }
    api.offline = false;
    await store.refresh();
    assert.equal(store.item(rent.id), null, `Todoist ${todoist}: the deleted task is not shown`);
    assert.equal(store.items.length, api.open().length);
    assert.equal(store.outboxCount, 0);
    await done();
  }
});

test('Try again on a refused Undo does not put a deleted task back on the screen', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const once = api.add('One-off', { day: TODAY });
  const { store, done } = await device(t, api);
  api.offline = true;
  store.restore(store.close(once.id)); // Done, then Undo, with no connection
  api.touch(once, { is_deleted: true }); // deleted on another device meanwhile
  api.forbid = once.id;
  api.refuse = (cmd) => cmd.type === 'item_update' && cmd.args.id === once.id;
  api.offline = false;
  await store.refresh();
  assert.equal(store.failed.length, 3, 'the finish and both halves of the Undo are kept in the Ledger');
  assert.equal(store.item(once.id), null);
  for (const f of [...store.failed]) store.retryFailed(f.uuid); // "Try again" on each
  await done();
  assert.equal(store.failed.length, 3, 'refused again');
  assert.equal(store.item(once.id), null, 'the deleted task is not shown');
  assert.equal(store.items.length, api.open().length);
});

test('leaving the sample tasks in the middle of a sync leaves nothing behind and sends nothing', async (t) => {
  const storage = fakeStorage();
  globalThis.localStorage = storage;
  const sent = [];
  globalThis.fetch = async (url) => {
    sent.push(url);
    return { status: 401, ok: false, json: async () => ({}), text: async () => '' };
  };
  const store = createStore({ onChange: () => {} });
  t.after(() => store.signOut());
  assert.equal((await store.signIn('demo')).ok, true);
  for (const full of [false, true]) {
    if (!store.signedIn) await store.signIn('demo');
    const running = store.refresh({ full });
    await sleep(20); // the sample backend takes 60 ms to answer
    store.signOut(); // "Leave the sample tasks"
    await running;
    await sleep(100);
    assert.deepEqual([...storage.map.keys()], [], 'nothing was written back to the device');
    assert.equal(store.items.length, 0);
    assert.equal(store.status.state, 'signedout');
    assert.deepEqual(sent, [], 'nothing was sent to Todoist');
  }
});

test('signing in starts a fresh activity list', async (t) => {
  const storage = fakeStorage();
  // What a second tab that was still open can leave behind after this device was disconnected.
  storage.setItem('keel.log.v1', JSON.stringify([{ at: '2026-12-20T03:00:00Z', text: 'Recount: 412 open tasks in Todoist, 412 here. They match.' }]));
  globalThis.localStorage = storage;
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  globalThis.fetch = api.fetch;
  const store = createStore({ onChange: () => {} });
  t.after(() => store.signOut());
  assert.equal((await store.signIn(api.token)).ok, true);
  assert.deepEqual(store.log.map((l) => l.text), ['First count: 1 open tasks in Todoist.']);
  assert.equal(JSON.parse(storage.getItem('keel.log.v1')).length, 1, 'and the saved list holds nothing from before');
});

test('a new key is not swapped in when Todoist answers the check with an error', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage } = await device(t, api);
  api.token = 'new-key';
  store.add({ content: 'Waiting', labels: ['work'], day: TODAY });
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  api.failSync = 400;
  const res = await store.replaceToken('new-key');
  assert.equal(res.ok, false);
  assert.equal(res.swapped, false);
  assert.equal(res.state, 'error');
  assert.match(res.message, /answered with an error \(400\)/, 'a failed read is not called a refused change');
  assert.equal(storage.getItem('keel.token'), 'good-key');
  assert.equal(store.trouble.state, 'auth', 'the screen still asks for a new key');
  assert.equal(store.outboxCount, 1);
  assert.equal(store.failed.length, 0);
});

test('a failed read of the list is worded as an error from Todoist, not as a refused change', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store } = await device(t, api);
  api.failSync = 400;
  await store.refresh();
  assert.match(store.trouble.message, /^Todoist answered with an error \(400\)/);
  assert.doesNotMatch(store.trouble.message, /refused the change/);
});

// ---------- pieces of the fixes that nothing else holds in place ----------

// ---------- pieces of the last round that no test held in place ----------

// The copy on this device was saved by the version before this one: it does not say whose account it is.
async function deviceWithNoAccountOnRecord(t, api) {
  const first = await device(t, api);
  const saved = JSON.parse(first.storage.getItem('keel.cache.v1'));
  delete saved.userId;
  first.storage.setItem('keel.cache.v1', JSON.stringify(saved));
  const store = createStore({ onChange: () => {} });
  t.after(() => store.signOut());
  return { store, storage: first.storage };
}

test('a device that never recorded whose it is asks before taking another account\'s key even when no change is waiting', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage } = await deviceWithNoAccountOnRecord(t, api);
  api.token = 'other-key';
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  assert.equal(store.outboxCount, 0, 'nothing is waiting');
  api.userId = 'u2'; // the pasted key works, but it is for someone else's Todoist
  api.items.length = 0;
  api.add('Somebody else task', { day: TODAY });
  const res = await store.replaceToken('other-key');
  assert.equal(res.swapped, false, 'the key is not taken on a guess');
  assert.equal(res.state, 'unsure');
  assert.equal(storage.getItem('keel.token'), 'good-key');
  assert.ok(has(store, 'Existing'), 'the saved copy is still on the screen');
  assert.equal(has(store, 'Somebody else task'), false, 'and the other account is not shown in its place');
});

test('a device that never recorded whose it is asks before sending a task typed here to an account it cannot recognise', async (t) => {
  const api = fakeTodoist(); // nothing open in Todoist when the copy was saved
  const { store, storage } = await deviceWithNoAccountOnRecord(t, api);
  api.token = 'other-key';
  store.add({ content: 'Private thought', labels: ['personal'], day: TODAY });
  await store.refresh();
  await sleep(220);
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  assert.equal(store.outboxCount, 1);
  api.userId = 'u2';
  api.add('Somebody else task', { day: TODAY });
  const res = await store.replaceToken('other-key');
  assert.equal(res.swapped, false, 'the key is not taken on a guess');
  assert.equal(res.state, 'unsure');
  assert.equal(storage.getItem('keel.token'), 'good-key');
  assert.equal(api.items.some((x) => x.content === 'Private thought'), false, 'the other account did not get the task');
  assert.equal(store.outboxCount, 1, 'it is still waiting here');
});

test('a device with nothing saved and nothing waiting takes a new key without asking', async (t) => {
  const api = fakeTodoist();
  const { store, storage } = await deviceWithNoAccountOnRecord(t, api);
  api.token = 'new-key';
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  const res = await store.replaceToken('new-key');
  assert.equal(res.state, 'ok', 'there is nothing here that could go to the wrong account, so there is nothing to ask');
  assert.equal(res.swapped, true);
  assert.equal(storage.getItem('keel.token'), 'new-key');
});

test('a new key that was accepted is not asked for again when the page is reopened before its first sync has finished', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store } = await device(t, api);
  api.token = 'new-key';
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  const door = api.hold(isFullPull); // the first list asked for with the new key
  const swap = store.replaceToken('new-key');
  await door.arrived;
  // The page is closed here and opened again: the same device, with what it had saved.
  const reopened = createStore({ onChange: () => {} });
  t.after(() => reopened.signOut());
  assert.equal(reopened.signedIn, true);
  assert.equal(reopened.trouble, null, 'the saved verdict was about the old key, so no key is asked for');
  door.release();
  assert.equal((await swap).ok, true);
});

test('a refused Undo of a task deleted elsewhere is gone at the next visit, even when the page was closed before the full list arrived', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const once = api.add('One-off', { day: TODAY });
  const { store, done } = await device(t, api);
  const snap = store.close(once.id);
  await done(); // the finish has reached Todoist
  assert.equal(once.checked, true);
  api.touch(once, { is_deleted: true }); // deleted on another device, and this device has heard of it
  await store.refresh();
  api.forbid = once.id;
  api.refuse = (cmd) => cmd.type === 'item_update' && cmd.args.id === once.id;
  // The page is closed while the full list that follows the refusal is still on its way.
  let reached;
  const arrived = new Promise((r) => { reached = r; });
  globalThis.fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (isFullPull(new URL(url).pathname.replace('/api/v1', ''), body)) {
      reached();
      return new Promise(() => {});
    }
    return api.fetch(url, init);
  };
  store.restore(snap); // Undo: the task is painted back from its picture
  assert.ok(store.item(once.id));
  store.refresh();
  await arrived;
  assert.equal(store.failed.length, 2, 'both halves of the Undo were refused');

  globalThis.fetch = api.fetch;
  const reopened = createStore({ onChange: () => {} }); // the same device, opened again
  t.after(() => reopened.signOut());
  await reopened.refresh();
  assert.equal(reopened.item(once.id), null, 'the deleted task is not shown');
  assert.equal(reopened.items.length, api.open().length);
});

test('a finish that Todoist answers with "not found" is set aside in the Ledger and does not hold up the next change', async (t) => {
  const api = fakeTodoist();
  const gone = api.add('Gone', { day: TODAY });
  api.add('Existing', { day: TODAY });
  const { store, done } = await device(t, api);
  api.items.splice(api.items.indexOf(gone), 1); // removed from Todoist for good; this device has not heard yet
  store.close(gone.id);
  store.add({ content: 'After', labels: ['work'], day: TODAY });
  await done();
  assert.equal(store.failed.length, 1, 'the finish is kept in the Ledger as refused');
  assert.equal(store.outboxCount, 0, 'and nothing waits behind it');
  assert.equal(store.trouble, null);
  assert.equal(api.items.filter((x) => x.content === 'After').length, 1);
});

test('an Undo of a task deleted elsewhere is not painted back when the page is closed while the finish is on its way', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const rent = api.add('Pay rent', { day: TODAY, every: 'every month' });
  const { store } = await device(t, api);
  api.offline = true;
  const snap = store.close(rent.id);
  await store.refresh(); // tried once, no connection
  store.restore(snap); // Undo, still offline
  api.touch(rent, { is_deleted: true }); // deleted on another device meanwhile
  api.offline = false;
  // The look-before-sending read reports the task deleted. The page is closed while the finish is on its way.
  let reached;
  const arrived = new Promise((r) => { reached = r; });
  globalThis.fetch = async (url, init) => {
    if (!isClose(new URL(url).pathname)) return api.fetch(url, init);
    reached();
    return new Promise(() => {});
  };
  store.refresh();
  await arrived;
  assert.equal(store.item(rent.id), null);
  // Opened again. Todoist refuses the finish and takes the Undo without saying more.
  api.forbid = rent.id;
  globalThis.fetch = async (url, init) => {
    const cmd = init.body ? (JSON.parse(init.body).commands || [])[0] : null;
    if (cmd && cmd.type === 'item_update') return { status: 200, ok: true, json: async () => ({ sync_status: { [cmd.uuid]: 'ok' } }), text: async () => '' };
    return api.fetch(url, init);
  };
  const reopened = createStore({ onChange: () => {} });
  t.after(() => reopened.signOut());
  assert.equal(reopened.item(rent.id), null);
  await reopened.refresh();
  assert.equal(reopened.outboxCount, 0);
  assert.equal(reopened.item(rent.id), null, 'the deleted task is not shown');
  assert.equal(reopened.items.length, api.open().length);
});

test('a sync verdict is kept again once the page has come back after being put away', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store, storage } = await device(t, api);
  const saved = () => (JSON.parse(storage.getItem('keel.cache.v1')).lastEnd || {}).state;
  t.after(() => dispatchEvent(new Event('pageshow')));
  dispatchEvent(new Event('pagehide'));
  api.offline = true;
  await store.refresh();
  assert.equal(saved(), 'ok', 'a failure while the page is going away is not kept');
  dispatchEvent(new Event('pageshow')); // brought back, as from the back/forward cache
  await store.refresh();
  assert.equal(saved(), 'offline', 'a failure after it came back is kept');
});

test('a repeating finish that is not sent again, because Todoist already shows the task on another date, is noted in the activity list', async (t) => {
  const api = fakeTodoist();
  const rent = api.add('Pay rent', { day: TODAY, every: 'every month' });
  const { store } = await device(t, api);
  // The page is closed while the finish is on its way, and the request never reaches Todoist.
  let reached;
  const arrived = new Promise((r) => { reached = r; });
  globalThis.fetch = async (url, init) => {
    if (!isClose(new URL(url).pathname)) return api.fetch(url, init);
    reached();
    return new Promise(() => {});
  };
  store.close(rent.id);
  store.refresh();
  await arrived;
  globalThis.fetch = api.fetch;
  api.touch(rent, { due: { ...rent.due, date: TOMORROW } }); // meanwhile moved by a day on another device
  const reopened = createStore({ onChange: () => {} });
  t.after(() => reopened.signOut());
  await reopened.refresh();
  assert.equal(api.closes().length, 0, 'the finish is not sent: Todoist may already have moved the task on');
  assert.equal(reopened.outboxCount, 0);
  assert.equal(reopened.item(rent.id).due.date, TOMORROW, 'the task is still shown, on the date Todoist has');
  assert.ok(reopened.log.some((l) => /Pay rent/.test(l.text) && /not sent again/.test(l.text)), 'and the activity list says the finish was not sent again');
});

// ----- keeping in step without being asked -----

test('a change made with no connection is sent by itself once the connection is back', async (t) => {
  const api = fakeTodoist();
  const call = api.add('Call the bank', { day: TODAY });
  const { store } = await device(t, api, { options: { retryDelays: [40, 80] } });
  api.offline = true;
  store.update(call.id, { due: { date: TOMORROW } });
  await sleep(200); // the 150 ms send pause, and the first try
  assert.equal(store.trouble.state, 'offline');
  assert.equal(store.outboxCount, 1, 'the change waits on the device');
  api.offline = false;
  // Nothing is tapped and nothing is opened from here on.
  await sleep(200);
  assert.equal(store.outboxCount, 0, 'it went out on a later try');
  assert.equal(store.trouble, null);
  assert.equal(call.due.date, TOMORROW, 'and Todoist has it');
});

test('the tries keep coming while the connection stays away, and stop once one works', async (t) => {
  const api = fakeTodoist();
  const call = api.add('Call the bank', { day: TODAY });
  const { store } = await device(t, api, { options: { retryDelays: [20, 40] } });
  let tries = 0;
  globalThis.fetch = async (url, init) => {
    tries += 1;
    return api.fetch(url, init);
  };
  api.offline = true;
  store.update(call.id, { due: { date: TOMORROW } });
  await sleep(420);
  assert.ok(tries >= 4, `tried again and again (${tries} tries)`);
  api.offline = false;
  await sleep(150);
  assert.equal(store.outboxCount, 0);
  const after = tries;
  await sleep(200);
  assert.equal(tries, after, 'no more tries once everything is in place');
});

test('a key that stopped working is not tried again and again', async (t) => {
  const api = fakeTodoist();
  api.add('Existing', { day: TODAY });
  const { store } = await device(t, api, { options: { retryDelays: [20, 40] } });
  api.token = 'new-key';
  await store.refresh();
  assert.equal(store.trouble.state, 'auth');
  const asked = api.requests.length;
  await sleep(200);
  assert.equal(api.requests.length, asked, 'only a new key can fix this, so nothing is sent until there is one');
});

test('without a list of waits the store never tries by itself', async (t) => {
  const api = fakeTodoist();
  const call = api.add('Call the bank', { day: TODAY });
  const { store } = await device(t, api);
  api.offline = true;
  store.update(call.id, { due: { date: TOMORROW } });
  await sleep(200);
  api.offline = false;
  await sleep(200);
  assert.equal(store.outboxCount, 1, 'still waiting');
  await store.refresh();
  assert.equal(store.outboxCount, 0);
});

test('a request that gets no answer is given up on, and the change goes out on the next try', async (t) => {
  const api = fakeTodoist();
  const call = api.add('Call the bank', { day: TODAY });
  const { store } = await device(t, api, { options: { retryDelays: [40], timeoutMs: 60 } });
  // The first send reaches nobody: no answer, no error, nothing.
  let hung = 0;
  globalThis.fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (!hung && isSend(new URL(url).pathname.replace('/api/v1', ''), body)) {
      hung += 1;
      return new Promise(() => {});
    }
    return api.fetch(url, init);
  };
  store.update(call.id, { due: { date: TOMORROW } });
  await sleep(150 + 60 + 30);
  assert.equal(hung, 1);
  assert.equal(store.trouble.state, 'offline', 'a request with no answer counts as no connection');
  assert.match(store.trouble.message, /too long/);
  assert.equal(store.outboxCount, 1, 'the change is still on the device');
  await sleep(150);
  assert.equal(store.outboxCount, 0, 'and it went out on the next try');
  assert.equal(call.due.date, TOMORROW);
  assert.equal(api.sends().length, 1, 'once');
});

test('an answer that stops arriving halfway is not read as an empty answer', async (t) => {
  const api = fakeTodoist();
  const call = api.add('Call the bank', { day: TODAY });
  const { store } = await device(t, api, { options: { timeoutMs: 50 } });
  // Todoist says 200 and then the body never finishes. The request is cut off by the time limit.
  let cut = 0;
  globalThis.fetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (!cut && isSend(new URL(url).pathname.replace('/api/v1', ''), body)) {
      cut += 1;
      return {
        status: 200,
        ok: true,
        text: async () => '',
        json: () => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
      };
    }
    return api.fetch(url, init);
  };
  store.update(call.id, { due: { date: TOMORROW } });
  await sleep(150 + 50 + 40);
  assert.equal(store.outboxCount, 1, 'the change is not counted as sent');
  assert.equal(store.trouble.state, 'offline');
  await store.refresh();
  assert.equal(store.outboxCount, 0);
  assert.equal(call.due.date, TOMORROW);
});

test('a change sent while the app is put away outlives the page; in plain sight nothing is different', async (t) => {
  const api = fakeTodoist();
  const call = api.add('Call the bank', { day: TODAY });
  const rent = api.add('Pay rent', { day: TODAY });
  let outOfSight = false;
  const { store, done } = await device(t, api, { options: { away: () => outOfSight } });
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    seen.push({ path, body: init.body ? JSON.parse(init.body) : null, keepalive: init.keepalive });
    return api.fetch(url, init);
  };
  const writes = () => seen.filter((r) => isSend(r.path, r.body) || isClose(r.path));
  const reads = () => seen.filter((r) => isPull(r.path, r.body));

  store.update(call.id, { due: { date: TOMORROW } });
  await done();
  assert.equal(writes().length, 1);
  assert.ok(seen.every((r) => r.keepalive === false), 'in plain sight every request is an ordinary one');

  seen.length = 0;
  outOfSight = true;
  store.close(rent.id);
  store.add({ content: 'Buy stamps', day: TODAY });
  store.sendNow();
  await done();
  assert.equal(writes().length, 2);
  assert.ok(writes().every((r) => r.keepalive === true), 'out of sight, every change is sent with keepalive');
  assert.ok(reads().length > 0 && reads().every((r) => r.keepalive === false), 'a read is not: its answer is of no use to a closed page');
  assert.equal(rent.checked, true);
});

test('putting the app away sends what is waiting at once, without the short pause', async (t) => {
  const api = fakeTodoist();
  const call = api.add('Call the bank', { day: TODAY });
  const { store, done } = await device(t, api);
  store.update(call.id, { due: { date: TOMORROW } });
  assert.equal(api.sends().length, 0);
  store.sendNow(); // what the app calls when the page is hidden
  await sleep(40); // far less than the 150 ms pause
  assert.equal(api.sends().length, 1, 'already sent');
  assert.equal(call.due.date, TOMORROW);
  await done();
  assert.equal(api.sends().length, 1, 'and not sent a second time when the pause would have ended');
  assert.equal(store.sendNow(), null, 'with nothing waiting there is nothing to do');
});

test('a bundle typed with no connection arrives with its priority, and its steps in order under it', async (t) => {
  const api = fakeTodoist();
  const { store, done } = await device(t, api);
  api.offline = true;
  const parent = store.add({ content: 'Plan the retreat', labels: ['work'], day: TODAY, priority: 3 });
  ['Pick a date', 'Book the room'].forEach((content, i) => store.add({ content, labels: ['work'], parentId: parent, order: i + 1 }));
  assert.deepEqual(store.items.filter((i) => i.parent_id === parent).map((i) => i.content), ['Pick a date', 'Book the room'], 'under it on the screen at once');
  await sleep(200);
  api.offline = false;
  await done();
  const [p, ...steps] = api.items;
  assert.equal(p.priority, 3);
  assert.deepEqual(steps.map((s) => [s.content, s.parent_id, s.child_order]), [['Pick a date', p.id, 1], ['Book the room', p.id, 2]]);
  assert.deepEqual(store.items.filter((i) => i.parent_id === p.id).length, 2, 'and still under it once the real ids are known');
});

test('what the app learns is kept as comments on one task that never shows as a task', async (t) => {
  const api = fakeTodoist();
  api.add('Call the bank', { day: TODAY });
  const { store, done } = await device(t, api);
  store.learn('Kim means the plumber.');
  store.learn('Fridays are for rest.');
  await done();
  const memory = api.items.filter((i) => i.labels.includes('lam-gi-memory'));
  assert.equal(memory.length, 1, 'one task holds them all');
  assert.deepEqual(api.notes.map((n) => [n.item_id, n.content]), [[memory[0].id, 'Learned: Kim means the plumber.'], [memory[0].id, 'Learned: Fridays are for rest.']]);
  assert.deepEqual(store.items.map((i) => i.content), ['Call the bank']);
  await store.refresh({ full: true });
  assert.deepEqual(store.items.map((i) => i.content), ['Call the bank'], 'not after a full count either');

  // A second device sees the same lessons, and one it forgets is gone everywhere.
  const other = await device(t, api);
  const lesson = other.store.notes.find((n) => /Kim/.test(n.content));
  assert.ok(lesson);
  other.store.unnote(lesson.id);
  await other.done();
  assert.deepEqual(other.store.notes.map((n) => n.content), ['Learned: Fridays are for rest.']);
  assert.equal(api.notes[0].is_deleted, true);
});

test('a lesson taught and forgotten before it was sent leaves nothing behind', async (t) => {
  const api = fakeTodoist();
  const { store, done } = await device(t, api);
  const note = store.learn('Something wrong.');
  store.unnote(note);
  assert.equal(store.notes.length, 0);
  await done();
  assert.equal(store.notes.length, 0);
  assert.ok(api.notes.every((n) => n.is_deleted));
});
