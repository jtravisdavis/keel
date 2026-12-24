// End-to-end checks in a real browser, against a stand-in for Todoist.
// They prove the promise the app makes: nothing typed or changed here is lost.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

let server;
let browser;
let base;

before(async () => {
  server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    try {
      const body = await readFile(join(ROOT, path === '/' ? 'index.html' : path));
      res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'text/html' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}/`;
  // The browser can reach this computer and nothing else. A request that slips past the stand-ins below
  // (one sent with keepalive while a page reloads can) must fail here, never arrive at a real Todoist.
  browser = await chromium.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'] });
});

after(async () => {
  await browser.close();
  server.close();
});

const pad = (n) => String(n).padStart(2, '0');
const day = (offset = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const nextMonth = (date) => {
  const d = new Date(`${date.slice(0, 10)}T00:00:00`);
  d.setMonth(d.getMonth() + 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

// A small in-memory Todoist. It records every request so tests can inspect them.
function fakeTodoist() {
  let n = 0;
  let version = 0;
  const items = [];
  const seenUuids = new Set();
  const notes = [];
  const api = { items, notes, requests: [], offline: false, loseNextReply: false, refuse: null, hideFromQuick: new Set(), token: 'good-token', userId: 'u1', slowPull: 0, failSync: false };
  const stamp = (t) => {
    version += 1;
    t._v = version;
    t.updated_at = new Date().toISOString();
  };
  api.add = (content, o = {}) => {
    const t = {
      id: `id${(n += 1)}`,
      content,
      description: o.description || '',
      labels: o.labels || [],
      due: o.day === undefined ? null : { date: o.day, string: o.every || '', is_recurring: Boolean(o.every), lang: 'en' },
      deadline: null,
      duration: o.minutes ? { amount: o.minutes, unit: 'minute' } : null,
      priority: o.priority || 1,
      parent_id: o.parent || null,
      checked: false,
      is_deleted: false,
      added_at: new Date(Date.now() - 5 * 86400000).toISOString(),
    };
    stamp(t);
    items.push(t);
    return t;
  };
  api.open = () => items.filter((t) => !t.checked && !t.is_deleted);
  const clean = (t) => {
    const { _v, ...rest } = t;
    return rest;
  };

  api.handle = async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const headers = req.headers();
    // The same rule the real Todoist applies to browsers: only these two headers may be sent.
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'Authorization,Content-Type', 'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (api.offline) return route.abort('internetdisconnected');
    const body = req.postData() ? JSON.parse(req.postData()) : null;
    api.requests.push({ path: url.pathname, body, auth: headers.authorization });
    const json = (status, data) => route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    if (headers.authorization !== `Bearer ${api.token}`) return json(401, { error: 'bad token' });

    if (url.pathname === '/api/v1/sync') {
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
              const a = cmd.args;
              const t = api.add(a.content, { labels: a.labels, day: a.due ? a.due.date : undefined, description: a.description, priority: a.priority, parent: a.parent_id });
              Object.assign(t, { added_at: new Date().toISOString(), duration: a.duration || null, deadline: a.deadline || null, child_order: a.child_order || 0 });
              api.tempMap = { ...(api.tempMap || {}), [cmd.temp_id]: t.id };
            } else if (cmd.type === 'item_update') {
              const t = items.find((x) => x.id === cmd.args.id);
              if (t) {
                const { id, ...changes } = cmd.args;
                if (changes.due) changes.due = { string: '', is_recurring: false, lang: 'en', ...changes.due };
                Object.assign(t, changes);
                stamp(t);
              }
            } else if (cmd.type === 'note_add') {
              const note = { id: `note${notes.length + 1}`, item_id: cmd.args.item_id, content: cmd.args.content, posted_at: new Date(Date.now() + notes.length).toISOString(), is_deleted: false };
              notes.push(note);
              version += 1;
              note._v = version;
              api.tempMap = { ...(api.tempMap || {}), [cmd.temp_id]: note.id };
            } else if (cmd.type === 'note_delete') {
              const note = notes.find((x) => x.id === cmd.args.id);
              if (note) {
                version += 1;
                Object.assign(note, { is_deleted: true, _v: version });
              }
            }
          }
          if (cmd.temp_id && api.tempMap && api.tempMap[cmd.temp_id]) out.temp_id_mapping[cmd.temp_id] = api.tempMap[cmd.temp_id];
          out.sync_status[cmd.uuid] = 'ok';
        }
        return json(200, out);
      }
      // A slow connection, or a Todoist that answers with an error.
      if (api.slowPull) await new Promise((r) => setTimeout(r, api.slowPull));
      if (api.failSync) return json(400, { error: 'Sync is broken' });
      const full = body.sync_token === '*';
      const since = full ? 0 : Number(body.sync_token);
      const changed = full ? api.open() : items.filter((t) => t._v > since && !api.hideFromQuick.has(t.id));
      return json(200, { full_sync: full, sync_token: String(version), items: changed.map(clean), notes: notes.filter((x) => (full ? !x.is_deleted : x._v > since)).map(clean), ...(full ? { user: { id: api.userId } } : {}) });
    }
    const m = url.pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/(close|reopen)$/);
    if (m) {
      const t = items.find((x) => x.id === m[1]);
      if (!t) return json(404, { error: 'not found' });
      if (m[2] === 'close') {
        if (t.due && t.due.is_recurring) t.due = { ...t.due, date: nextMonth(t.due.date) };
        else t.checked = true;
      } else t.checked = false;
      stamp(t);
      if (api.loseNextReply) {
        // Todoist did the work but the answer never arrived.
        api.loseNextReply = false;
        return route.abort('connectionreset');
      }
      return route.fulfill({ status: 204, headers: cors });
    }
    return json(404, { error: 'unknown' });
  };
  return api;
}

const traffic = new WeakMap();

async function open(api, { signIn = true, gh = null, claude = null, init = null, width = 390, view = 'now', start = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height: 844 } });
  await ctx.route('https://api.todoist.com/**', api.handle);
  if (gh) await ctx.route('https://api.github.com/**', gh.handle);
  if (claude) await ctx.route('https://api.anthropic.com/**', claude.handle);
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Count the requests to Todoist and GitHub that are on their way, so settle() can wait for them.
  const t = { open: 0, last: Date.now() };
  traffic.set(page, t);
  const counts = (r) => r.url().startsWith('https://api.');
  const ended = (r) => {
    if (!counts(r)) return;
    t.open -= 1;
    t.last = Date.now();
  };
  page.on('request', (r) => {
    if (!counts(r)) return;
    t.open += 1;
    t.last = Date.now();
  });
  page.on('requestfinished', ended);
  page.on('requestfailed', ended);
  // The app opens on Home. Tests about the lists go straight to theirs, as a bookmark would.
  await page.goto(view === 'home' ? base : `${base}#${view}`);
  if (signIn) {
    await page.fill('#token', api.token);
    await page.click('#signin-form button[type="submit"]');
    // Home is one button. Most tests are about what comes after the tap.
    if (view === 'home') {
      await page.waitForSelector('#home-open');
      if (!start) await page.click('#home-open');
    } else {
      await page.waitForSelector('.tabs');
      await page.click('[data-mode="all"]');
    }
  }
  return { ctx, page, errors };
}

// Wait for what a tap started: the 260 ms leaving animation, the 150 ms send timer, then every request
// after them, until none is on its way and none has ended in the last 150 ms (5 s at most).
const settle = async (page) => {
  await page.waitForTimeout(700);
  const t = traffic.get(page);
  const until = Date.now() + 5000;
  while (t && Date.now() < until && (t.open > 0 || Date.now() - t.last < 150 || (await page.locator('.is-leaving').count()))) {
    await page.waitForTimeout(50);
  }
};
const pill = (page) => page.locator('.pill').innerText();

test('the test browser cannot reach a real service', async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(base);
  for (const host of ['api.todoist.com', 'api.github.com', 'api.anthropic.com']) {
    const failed = page.waitForEvent('requestfailed');
    await page.evaluate((h) => fetch(`https://${h}/`).catch(() => null), host);
    assert.match((await failed).failure().errorText, /ERR_(NAME_NOT_RESOLVED|PROXY_CONNECTION_FAILED)/, host);
  }
  await ctx.close();
});

test('connects with the token and accounts for every open task', async () => {
  const api = fakeTodoist();
  api.add('Reply to Dana', { day: day(0), labels: ['work'] });
  api.add('Pay rent', { day: day(0), labels: ['personal'] });
  api.add('Carried task', { day: day(-3), labels: ['work'] });
  const parent = api.add('Birthday', { day: day(20), labels: ['personal'] });
  api.add('Gift idea', { parent: parent.id });
  api.add('Loose note');
  api.add('Waiting on Lena', { day: day(2), labels: ['work', 'waiting'] });
  const { ctx, page, errors } = await open(api);
  assert.equal(api.requests[0].auth, 'Bearer good-token');
  assert.equal(api.requests[0].body.sync_token, '*');
  assert.match(await pill(page), /All 7 in place/);
  await page.click('.tab[data-view="ledger"]');
  assert.equal(await page.locator('.statement .big').innerText(), '7');
  const cells = await page.locator('.sums td').allInnerTexts();
  assert.deepEqual(cells, ['3', '1', '2', '1', '7'], 'due now, waiting, ahead, no date, total');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a wrong token is refused with a plain message and nothing is stored', async () => {
  const api = fakeTodoist();
  const { ctx, page } = await open(api, { signIn: false });
  await page.fill('#token', 'wrong');
  await page.click('#signin-form button[type="submit"]');
  await page.waitForSelector('.warn-text');
  assert.match(await page.locator('.warn-text').innerText(), /did not accept the key/);
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.token')), null);
  await ctx.close();
});

test('finishing a task closes it in Todoist once, and Undo brings it back', async () => {
  const api = fakeTodoist();
  const t = api.add('Reply to Dana', { day: day(0), labels: ['work'] });
  api.add('Second task', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click(`[data-row="${t.id}"] .lead-actions [data-act="done"]`);
  await settle(page);
  const closes = api.requests.filter((r) => r.path.endsWith('/close'));
  assert.equal(closes.length, 1);
  assert.equal(t.checked, true);
  assert.match(await pill(page), /All 1 in place/);
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(t.checked, false);
  assert.match(await pill(page), /All 2 in place/);
  await ctx.close();
});

test('a captured task reaches Todoist with a side and a date, and survives a reload', async () => {
  const api = fakeTodoist();
  api.add('Existing', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click('[data-mode="personal"]');
  await page.fill('#capture', 'Pickup laundry');
  await page.press('#capture', 'Enter');
  await settle(page);
  const added = api.items.find((t) => t.content === 'Pickup laundry');
  assert.ok(added, 'Todoist has the task');
  assert.deepEqual(added.labels, ['personal']);
  assert.equal(added.due.date, day(0), 'it always gets a date so it comes back');
  await page.reload();
  await page.waitForSelector('.tabs');
  assert.equal(await page.locator('.title', { hasText: 'Pickup laundry' }).count(), 1);
  assert.equal(api.items.filter((t) => t.content === 'Pickup laundry').length, 1, 'no duplicate');
  await ctx.close();
});

test('offline: changes wait on the device, survive a reload, then send exactly once', async () => {
  const api = fakeTodoist();
  const first = api.add('Finish me offline', { day: day(0), labels: ['work'] });
  api.add('Stay', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  api.offline = true;
  await page.fill('#capture', 'Thought while offline');
  await page.press('#capture', 'Enter');
  await page.click(`[data-row="${first.id}"] [data-act="done"]`);
  await settle(page);
  assert.match(await pill(page), /Offline\. 2 changes saved here/);
  assert.equal(await page.locator('.title', { hasText: 'Thought while offline' }).count(), 1, 'shown at once');

  await page.reload();
  await page.waitForSelector('.tabs');
  await settle(page);
  assert.equal(await page.locator('.title', { hasText: 'Thought while offline' }).count(), 1, 'still there after a reload with no connection');
  assert.equal(await page.locator('.title', { hasText: 'Finish me offline' }).count(), 0, 'the finished task stays finished');
  assert.equal(api.items.some((t) => t.content === 'Thought while offline'), false, 'not sent yet');

  api.offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await settle(page);
  assert.equal(api.items.filter((t) => t.content === 'Thought while offline').length, 1, 'sent exactly once');
  assert.equal(first.checked, true);
  assert.match(await pill(page), /All 2 in place/);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('keel.outbox.v1')).length), 0);
  await ctx.close();
});

test('a change Todoist refuses is kept in the Ledger, not dropped', async () => {
  const api = fakeTodoist();
  api.add('Existing', { day: day(0), labels: ['work'] });
  api.refuse = (cmd) => cmd.type === 'item_add';
  const { ctx, page } = await open(api);
  await page.fill('#capture', 'Refused thought');
  await page.press('#capture', 'Enter');
  await settle(page);
  assert.match(await pill(page), /1 change refused/);
  await page.click('.pill');
  assert.match(await page.locator('.failed').innerText(), /Add "Refused thought"/);
  api.refuse = null;
  await page.click('[data-act="retry"]');
  await settle(page);
  assert.equal(api.items.filter((t) => t.content === 'Refused thought').length, 1, 'Try again sends it');
  assert.match(await pill(page), /All 2 in place/);
  await ctx.close();
});

test('a full recount finds a task the quick updates missed', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  const hidden = api.add('Added elsewhere and missed', { day: day(0), labels: ['work'] });
  api.hideFromQuick.add(hidden.id);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await settle(page);
  assert.match(await pill(page), /All 1 in place/, 'the quick update did not see it');
  await page.click('.pill');
  await page.click('[data-act="recount"]');
  await settle(page);
  assert.match(await pill(page), /All 2 in place/);
  assert.match(await page.locator('.log').innerText(), /Corrected 1/);
  await ctx.close();
});

test('a repeating task is never finished twice when the answer is lost', async () => {
  const api = fakeTodoist();
  const rent = api.add('Pay rent', { day: day(0), labels: ['personal'], every: 'every month' });
  api.add('Other', { day: day(0), labels: ['personal'] });
  const { ctx, page } = await open(api);
  api.loseNextReply = true;
  await page.click(`[data-row="${rent.id}"] [data-act="done"]`);
  await settle(page);
  const once = rent.due.date;
  assert.equal(once, nextMonth(day(0)), 'Todoist moved it to next month');
  assert.match(await pill(page), /Offline\. 1 change saved here/);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await settle(page);
  assert.equal(rent.due.date, once, 'the retry did not move it a second month');
  assert.equal(api.requests.filter((r) => r.path.endsWith('/close')).length, 1);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('keel.outbox.v1')).length), 0);
  await page.click('.tab[data-view="ahead"]');
  assert.equal(await page.locator('.title', { hasText: 'Pay rent' }).count(), 1, 'it shows again on its next date');
  await ctx.close();
});

test('a double tap on Done finishes a repeating task once, and Undo still works', async () => {
  const api = fakeTodoist();
  const rent = api.add('Pay rent', { day: day(0), labels: ['personal'], every: 'every month' });
  api.add('Other', { day: day(0), labels: ['personal'] });
  const { ctx, page } = await open(api);
  await page.dblclick(`[data-row="${rent.id}"] [data-act="done"]`);
  await settle(page);
  assert.equal(api.requests.filter((r) => r.path.endsWith('/close')).length, 1, 'one tap counted');
  assert.equal(rent.due.date, nextMonth(day(0)), 'it moved one month, not two');
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(rent.due.date, day(0), 'Undo puts it back on today');
  await ctx.close();
});

test('a double tap on Drop sends one label change and one close, and Undo still works', async () => {
  const api = fakeTodoist();
  const t = api.add('Maybe someday', { day: day(0), labels: ['work'] });
  api.add('Other', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click(`[data-row="${t.id}"] [data-act="toggle"]`);
  await page.dblclick(`[data-row="${t.id}"] .detail [data-act="drop"]`);
  await settle(page);
  const updates = api.requests.filter((r) => r.path.endsWith('/sync') && r.body && r.body.commands && r.body.commands[0].type === 'item_update');
  assert.equal(updates.length, 1, 'one label change');
  assert.equal(api.requests.filter((r) => r.path.endsWith('/close')).length, 1, 'one close');
  assert.equal(t.checked, true);
  assert.equal(t.labels.includes('dropped'), true);
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(t.checked, false);
  assert.equal(t.labels.includes('dropped'), false);
  await ctx.close();
});

test('a task typed while a recount is running stays on the screen and reaches Todoist', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click('.pill');
  api.slowPull = 1200;
  await page.click('[data-act="recount"]');
  await page.click('.tab[data-view="now"]');
  await page.fill('#capture', 'Typed during the recount');
  await page.press('#capture', 'Enter');
  assert.equal(await page.locator('.title', { hasText: 'Typed during the recount' }).count(), 1, 'shown at once');
  assert.equal(api.items.some((t) => t.content === 'Typed during the recount'), false, 'the recount is still running');
  api.slowPull = 0;
  await page.waitForTimeout(2200);
  assert.equal(await page.locator('.title', { hasText: 'Typed during the recount' }).count(), 1, 'still shown after the recount');
  assert.equal(api.items.filter((t) => t.content === 'Typed during the recount').length, 1, 'sent without waiting for another visit');
  assert.match(await pill(page), /All 2 in place/);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('keel.outbox.v1')).length), 0);
  await ctx.close();
});

test('a sync that fails shows a warning, never "all in place"', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  assert.match(await pill(page), /All 1 in place/);
  api.failSync = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await settle(page);
  assert.match(await pill(page), /Sync problem\. Showing your saved copy/);
  assert.equal(await page.locator('.title', { hasText: 'Known' }).count(), 1, 'the saved copy is still there');
  // Opened again while the first sync is still on its way: the warning is there from the start.
  api.slowPull = 1500;
  await page.reload();
  await page.waitForSelector('.tabs');
  assert.match(await pill(page), /Sync problem/, 'no "all in place" after a reload');
  api.slowPull = 0;
  await page.waitForTimeout(1900);
  assert.match(await pill(page), /Sync problem/);

  await page.click('.pill');
  assert.match(await page.locator('.trouble').innerText(), /Sync problem/);
  assert.match(await page.locator('#trouble-detail').innerText(), /400/);
  assert.doesNotMatch(await page.locator('#trouble-detail').innerText(), /refused the change/, 'a failed read is not called a refused change');
  await page.click('[data-act="sync-retry"]');
  await settle(page);
  assert.match(await page.locator('#toast').innerText(), /Still not syncing/, 'a retry that fails says so');
  api.failSync = false;
  await page.click('[data-act="sync-retry"]');
  await settle(page);
  assert.match(await pill(page), /All 1 in place/);
  assert.equal(await page.locator('.trouble').count(), 0);
  await ctx.close();
});

test('a key that stops working is replaced without losing what was waiting', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  api.token = 'new-token'; // the old key was revoked
  await page.fill('#capture', 'Typed with a dead key');
  await page.press('#capture', 'Enter');
  await settle(page);
  assert.match(await pill(page), /Todoist key stopped working/);
  await page.click('.pill');
  assert.match(await page.locator('.trouble').innerText(), /1 change made here is saved/);

  await page.fill('#rekey-form input[name="token"]', 'wrong');
  await page.click('#rekey-form button[type="submit"]');
  await page.waitForSelector('#rekey-error');
  assert.match(await page.locator('#rekey-error').innerText(), /did not accept the key/);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('keel.outbox.v1')).length), 1, 'a wrong key costs nothing');

  await page.fill('#rekey-form input[name="token"]', 'new-token');
  api.slowPull = 600; // a slow connection, so the check takes a moment
  await page.click('#rekey-form button[type="submit"]');
  await page.waitForTimeout(250);
  assert.match(await page.locator('#rekey-form button[type="submit"]').innerText(), /Checking/, 'the form shows that a check is running');
  assert.equal(await page.locator('#rekey-form button[type="submit"]').isDisabled(), true);
  api.slowPull = 0;
  await page.waitForTimeout(1500);
  assert.match(await pill(page), /All 2 in place/);
  assert.equal(await page.locator('.trouble').count(), 0);
  assert.equal(api.items.filter((t) => t.content === 'Typed with a dead key').length, 1, 'sent with the new key');
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.token')), 'new-token');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('keel.outbox.v1')).length), 0);
  await ctx.close();
});

test('moving a repeating task keeps it repeating', async () => {
  const api = fakeTodoist();
  const rent = api.add('Pay rent', { day: day(0), labels: ['personal'], every: 'every 22nd' });
  const { ctx, page } = await open(api);
  await page.click(`[data-row="${rent.id}"] [data-act="sheet-later"]`);
  await page.click('.sheet [data-act="move"][data-days="1"]');
  await settle(page);
  assert.equal(rent.due.date, day(1));
  assert.equal(rent.due.is_recurring, true);
  assert.equal(rent.due.string, 'every 22nd');
  await ctx.close();
});

test('waiting, deep work and work or personal are saved as Todoist labels', async () => {
  const api = fakeTodoist();
  const t = api.add('Sent the proposal to Sam', { day: day(0) });
  const { ctx, page } = await open(api);
  await page.click(`[data-row="${t.id}"] [data-act="toggle"]`);
  await page.click(`[data-row="${t.id}"] .detail [data-act="deep"]`);
  await settle(page);
  assert.ok(t.labels.includes('deep'));
  await page.click('.tab[data-view="deep"]');
  assert.equal(await page.locator('.deep-row').count(), 1);
  await page.click('.deep-row [data-act="sheet-block"]');
  await page.fill('#block-form [name="time"]', '09:30');
  await page.click('#block-form label:has(input[value="90"])');
  await page.click('#block-form button[type="submit"]');
  await settle(page);
  assert.equal(t.due.date, `${day(0)}T09:30:00`);
  assert.deepEqual(t.duration, { amount: 90, unit: 'minute' });
  assert.match(await page.locator('.sheet a.button').getAttribute('href'), /calendar\.google\.com/);
  await page.click('[data-act="close-sheet"]');
  await page.click('.deep-row [data-act="toggle"]');
  await page.click('.deep-row .detail [data-act="waiting"]');
  await settle(page);
  assert.ok(t.labels.includes('waiting'));
  assert.equal(t.due.date, day(3), 'it comes back in 3 days to check');
  await page.click('.tab[data-view="waiting"]');
  assert.equal(await page.locator('.wait').count(), 1);
  await page.click('.wait [data-act="sheet-area"]');
  await page.click('.sheet [data-act="area"][data-area="personal"]');
  await settle(page);
  assert.ok(t.labels.includes('personal') && !t.labels.includes('work'));
  assert.equal(await page.locator('.sheet').count(), 0, 'the sheet closes after a choice');
  await page.click('.wait [data-act="sheet-later"]');
  await page.click('.sheet [data-act="waiting"]');
  await settle(page);
  assert.equal(await page.locator('.sheet').count(), 0, 'the sheet closes after choosing waiting');
  await page.click('.tab[data-view="now"]');
  assert.equal(await page.locator('.tab.is-on').innerText(), 'Now', 'the screen is usable again');
  await ctx.close();
});

test('dropping keeps the task in Todoist history with a label, and can be undone', async () => {
  const api = fakeTodoist();
  const t = api.add('Maybe never', { day: day(-6), labels: ['work'] });
  api.add('Keep', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click(`[data-row="${t.id}"] [data-act="toggle"]`);
  await page.click(`[data-row="${t.id}"] .detail [data-act="drop"]`);
  await settle(page);
  assert.equal(t.checked, true);
  assert.ok(t.labels.includes('dropped'));
  assert.equal(t.is_deleted, false, 'nothing is ever deleted');
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(t.checked, false);
  assert.equal(t.labels.includes('dropped'), false);
  await ctx.close();
});

test('carried tasks are sorted one at a time and nothing is shown in red', async () => {
  const api = fakeTodoist();
  const a = api.add('Old A', { day: day(-5), labels: ['work'] });
  const b = api.add('Old B', { day: day(-4), labels: ['work'] });
  const c = api.add('Old C', { day: day(-3), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click('[data-act="sweep"][data-kind="carried"]');
  await page.waitForTimeout(400);
  await page.click('[data-do="tomorrow"]');
  await page.waitForTimeout(400);
  await page.click('[data-do="week"]');
  await page.waitForTimeout(400);
  await page.click('[data-do="today"]');
  await settle(page);
  assert.equal(a.due.date, day(1));
  assert.equal(b.due.date, day(7));
  assert.equal(c.due.date, day(0));
  assert.match(await page.locator('.over-title').innerText(), /All sorted/);
  await page.click('[data-act="sweep-close"]');
  const reds = await page.evaluate(() => [...document.querySelectorAll('*')].filter((el) => {
    const m = getComputedStyle(el).color.match(/\d+/g).map(Number);
    return m[0] > 170 && m[1] < 90 && m[2] < 90;
  }).length);
  assert.equal(reds, 0);
  await ctx.close();
});

test('a burst walks through tasks one at a time and records what was done', async () => {
  const api = fakeTodoist();
  const one = api.add('One', { day: day(0), labels: ['work'], priority: 4 });
  const two = api.add('Two', { day: day(0), labels: ['work'], priority: 3 });
  const three = api.add('Three', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click('[data-act="burst"]');
  await page.waitForTimeout(400);
  assert.match(await page.locator('.over-title').innerText(), /One/);
  await page.click('[data-do="done"]');
  await page.waitForTimeout(400);
  await page.click('[data-do="tomorrow"]');
  await page.waitForTimeout(400);
  await page.click('[data-do="skip"]');
  await settle(page);
  assert.match(await page.locator('.over-title').innerText(), /1 task done/);
  assert.equal(one.checked, true);
  assert.equal(two.due.date, day(1));
  assert.equal(three.checked, false);
  await ctx.close();
});

test('welcome back shows after days away and says nothing was lost', async () => {
  const api = fakeTodoist();
  api.add('Carried', { day: day(-2), labels: ['work'] });
  const { ctx, page } = await open(api);
  // Leaving the page stamps the time, so set the old stamp as the next page starts.
  await ctx.addInitScript(() => localStorage.setItem('keel.lastOpen', new Date(Date.now() - 4 * 86400000).toISOString()));
  await page.reload();
  await page.waitForSelector('.over-title');
  assert.match(await page.locator('.over-title').innerText(), /Nothing was lost/);
  assert.match(await page.locator('.facts').innerText(), /1 task passed its date and moved forward/);
  await ctx.close();
});

test('a Claude session task copies the phrase and opens the thread', async () => {
  const api = fakeTodoist();
  api.add('Weekly review: open Planning and say "weekly review"', { day: day(0), labels: ['work'], description: 'https://claude.ai/code/project/abc' });
  const { ctx, page } = await open(api);
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  await ctx.route('https://claude.ai/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: 'Claude' }));
  const [popup] = await Promise.all([ctx.waitForEvent('page'), page.click('[data-act="claude"]')]);
  assert.match(popup.url(), /claude\.ai\/code\/project\/abc/);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'weekly review');
  assert.match(await page.locator('.claude').innerText(), /Say “weekly review” in Planning/);
  await ctx.close();
});

test('the sample tasks run without any network and all have a place', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  let calls = 0;
  await ctx.route('https://api.todoist.com/**', (route) => {
    calls += 1;
    route.abort();
  });
  const page = await ctx.newPage();
  await page.goto(`${base}#now`);
  await page.click('[data-act="demo"]');
  await page.waitForSelector('.tabs');
  assert.match(await pill(page), /All \d+ in place/);
  assert.equal(calls, 0);
  await ctx.close();
});

// ---------- settings sync through a private GitHub repository ----------

// A small in-memory GitHub with one data repository. It applies the header rule GitHub applies to browsers.
function fakeGitHub({ isPrivate = true } = {}) {
  const gh = { file: null, version: 0, requests: [], offline: false, token: 'github_pat_good' };
  const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
  gh.settings = () => JSON.parse(gh.file.text);
  gh.handle = async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'Authorization, Content-Type, If-Match, If-None-Match, X-Requested-With, X-GitHub-Api-Version',
      'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE',
    };
    if (gh.offline) return route.abort('internetdisconnected');
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const headers = req.headers();
    gh.requests.push({ method: req.method(), path: url.pathname, auth: headers.authorization, body: req.postData() || '' });
    const json = (status, data) => route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    if (headers.authorization !== `Bearer ${gh.token}`) return json(401, { message: 'Bad credentials' });
    if (url.pathname === '/user') return json(200, { login: 'someone' });
    if (url.pathname === '/repos/someone/lam-gi-data') return json(200, { private: isPrivate, default_branch: 'main' });
    if (url.pathname === '/repos/someone/lam-gi-data/contents/settings.json') {
      if (req.method() === 'GET') return gh.file ? json(200, { content: b64(gh.file.text), sha: gh.file.sha }) : json(404, { message: 'Not Found' });
      const body = JSON.parse(req.postData());
      if ((gh.file ? gh.file.sha : undefined) !== body.sha) return json(409, { message: 'sha does not match' });
      gh.version += 1;
      gh.file = { text: Buffer.from(body.content, 'base64').toString('utf8'), sha: `sha${gh.version}` };
      return json(200, { content: { sha: gh.file.sha } });
    }
    return json(404, { message: 'Not Found' });
  };
  return gh;
}

async function connectSync(page, gh, token = gh.token) {
  await page.click('.tab[data-view="ledger"]');
  await page.fill('#sync-form [name="token"]', token);
  await page.click('#sync-form button[type="submit"]');
}

test('settings changed on one device arrive on another through the data repository', async () => {
  const api = fakeTodoist();
  api.add('Something to do', { day: day(0), labels: ['work'] });
  const gh = fakeGitHub();
  const a = await open(api, { gh });
  await connectSync(a.page, gh);
  await a.page.waitForSelector('#sync-line');
  assert.match(await a.page.locator('#sync-line').innerText(), /Synced through someone\/lam-gi-data/);
  assert.equal(gh.settings().workStart, '08:30', 'the first device creates the file');

  await a.page.fill('#settings-form [name="workStart"]', '07:15');
  await a.page.fill('#settings-form [name="personalWords"]', 'bà ngoại, gym');
  await a.page.click('#settings-form button[type="submit"]');
  await a.page.waitForTimeout(2600);
  assert.equal(gh.settings().workStart, '07:15');

  const b = await open(api, { gh });
  await b.page.click('.tab[data-view="ledger"]');
  assert.equal(await b.page.inputValue('#settings-form [name="workStart"]'), '08:30', 'a new device starts with the defaults');
  await connectSync(b.page, gh);
  await b.page.waitForSelector('#sync-line');
  assert.equal(await b.page.inputValue('#settings-form [name="workStart"]'), '07:15');
  assert.equal(await b.page.inputValue('#settings-form [name="personalWords"]'), 'bà ngoại, gym');

  await b.page.fill('#settings-form [name="workEnd"]', '16:45');
  await b.page.click('#settings-form button[type="submit"]');
  await b.page.waitForTimeout(2600);
  await a.page.click('[data-act="sync-now"]');
  await settle(a.page);
  assert.equal(await a.page.inputValue('#settings-form [name="workEnd"]'), '16:45');
  assert.equal(await a.page.inputValue('#settings-form [name="workStart"]'), '07:15');

  // Still connected after a reload, and each key goes only to its own service.
  await a.page.reload();
  await a.page.waitForSelector('.tabs');
  await a.page.click('.tab[data-view="ledger"]');
  assert.equal(await a.page.locator('#sync-line').count(), 1);
  assert.equal(await a.page.inputValue('#settings-form [name="workEnd"]'), '16:45');
  assert.ok(gh.requests.every((r) => r.auth === `Bearer ${gh.token}` && !r.body.includes(api.token)), 'the Todoist key never goes to GitHub');
  assert.ok(api.requests.every((r) => r.auth === `Bearer ${api.token}` && !JSON.stringify(r.body || '').includes(gh.token)), 'the GitHub token never goes to Todoist');
  assert.ok(!gh.file.text.includes(gh.token) && !gh.file.text.includes(api.token), 'no key is stored in the repository');
  assert.deepEqual([...a.errors, ...b.errors], []);
  await a.ctx.close();
  await b.ctx.close();
});

test('a settings change made offline uploads when the connection returns', async () => {
  const api = fakeTodoist();
  const gh = fakeGitHub();
  const { ctx, page, errors } = await open(api, { gh });
  await connectSync(page, gh);
  await page.waitForSelector('#sync-line');
  await ctx.setOffline(true);
  api.offline = true;
  gh.offline = true;
  await page.fill('#settings-form [name="workStart"]', '06:40');
  await page.click('#settings-form button[type="submit"]');
  await page.waitForTimeout(2600);
  assert.equal(gh.settings().workStart, '08:30');
  assert.match(await page.locator('#sync-line').innerText(), /waiting to upload/);
  await page.reload().catch(() => {});
  api.offline = false;
  gh.offline = false;
  await ctx.setOffline(false);
  await page.goto(`${base}#now`);
  await page.waitForSelector('.tabs');
  await settle(page);
  assert.equal(gh.settings().workStart, '06:40');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a public repository or a wrong token is refused with a reason, and syncing can be stopped', async () => {
  const api = fakeTodoist();
  const open1 = await open(api, { gh: fakeGitHub({ isPrivate: false }) });
  await connectSync(open1.page, { token: 'github_pat_good' });
  await open1.page.waitForSelector('#sync-error');
  assert.match(await open1.page.locator('#sync-error').innerText(), /public repository/);
  assert.equal(await open1.page.evaluate(() => localStorage.getItem('keel.gh.v1')), null);
  await open1.ctx.close();

  const gh = fakeGitHub();
  const { ctx, page } = await open(api, { gh });
  await connectSync(page, gh, 'github_pat_wrong');
  await page.waitForSelector('#sync-error');
  assert.match(await page.locator('#sync-error').innerText(), /did not accept that token/);
  await page.fill('#sync-form [name="token"]', gh.token);
  await page.click('#sync-form button[type="submit"]');
  await page.waitForSelector('#sync-line');
  page.once('dialog', (d) => d.accept());
  await page.click('[data-act="sync-off"]');
  await page.waitForSelector('#sync-form');
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.gh.v1')), null);
  assert.equal(await page.inputValue('#settings-form [name="workStart"]'), '08:30', 'settings stay on the device');
  await ctx.close();
});

test('a key for another Todoist account is refused on the form, and the waiting change stays on the device', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page, errors } = await open(api);
  api.token = 'other-token'; // a working key, but for someone else's account
  api.userId = 'u2';
  await page.fill('#capture', 'Private thought');
  await page.press('#capture', 'Enter');
  await settle(page);
  assert.match(await pill(page), /Todoist key stopped working/);
  await page.click('.pill');
  await page.fill('#rekey-form input[name="token"]', 'other-token');
  await page.click('#rekey-form button[type="submit"]');
  await page.waitForSelector('#rekey-error');
  assert.match(await page.locator('#rekey-error').innerText(), /different Todoist account/);
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.token')), 'good-token', 'the key on the device is unchanged');
  assert.equal(api.items.some((t) => t.content === 'Private thought'), false, 'the other account did not get the task');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('keel.outbox.v1')).length), 1, 'it is still waiting here');
  assert.match(await pill(page), /Todoist key stopped working/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a device with no account on record asks before using a key whose account has none of its tasks', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page, errors } = await open(api);
  // The copy on this device was saved by the version before this one: it does not say whose account it is.
  await page.evaluate(() => {
    const c = JSON.parse(localStorage.getItem('keel.cache.v1'));
    delete c.userId;
    localStorage.setItem('keel.cache.v1', JSON.stringify(c));
  });
  api.token = 'other-token'; // the key on the device is dead; the one about to be pasted is for another account
  api.userId = 'u2';
  api.items.length = 0;
  api.add('Somebody else task', { day: day(0), labels: ['work'] });
  await page.reload();
  await page.waitForSelector('.tabs');
  await page.fill('#capture', 'Private thought');
  await page.press('#capture', 'Enter');
  await settle(page);
  assert.match(await pill(page), /Todoist key stopped working/);
  await page.click('.pill');

  const asked = [];
  page.once('dialog', (d) => {
    asked.push(d.message());
    d.dismiss();
  });
  await page.fill('#rekey-form input[name="token"]', 'other-token');
  await page.click('#rekey-form button[type="submit"]');
  await page.waitForSelector('#rekey-error');
  assert.equal(asked.length, 1, 'the device asks first');
  assert.match(asked[0], /None of the tasks saved on this device/);
  assert.match(await page.locator('#rekey-error').innerText(), /The key was not changed/);
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.token')), 'good-token');
  assert.equal(api.items.some((t) => t.content === 'Private thought'), false, 'nothing was sent to the other account');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('keel.outbox.v1')).length), 1);

  // Saying yes is still possible, so nobody is locked out when every saved task has gone from Todoist.
  page.once('dialog', (d) => d.accept());
  await page.fill('#rekey-form input[name="token"]', 'other-token');
  await page.click('#rekey-form button[type="submit"]');
  await page.waitForSelector('.trouble', { state: 'detached' });
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.token')), 'other-token');
  assert.equal(await page.locator('.trouble').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a double tap on "Done, next" in a burst finishes one task, not two', async () => {
  const api = fakeTodoist();
  const one = api.add('One', { day: day(0), labels: ['work'], priority: 4 });
  const two = api.add('Two', { day: day(0), labels: ['work'], priority: 3, every: 'every month' });
  api.add('Three', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click('[data-act="burst"]');
  await page.waitForTimeout(400);
  await page.dblclick('[data-act="burst-do"][data-do="done"]');
  await settle(page);
  assert.equal(api.requests.filter((r) => r.path.endsWith('/close')).length, 1, 'one tap counted');
  assert.equal(one.checked, true);
  assert.equal(two.due.date, day(0), 'the next task was not finished by the second tap');
  assert.match(await page.locator('.over-title').innerText(), /Two/);
  await ctx.close();
});

test('a double tap on "Drop it" in a sweep drops one task, not two', async () => {
  const api = fakeTodoist();
  const a = api.add('Old A', { day: day(-5), labels: ['work'] });
  const b = api.add('Old B', { day: day(-4), labels: ['work'] });
  api.add('Old C', { day: day(-3), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click('[data-act="sweep"][data-kind="carried"]');
  await page.waitForTimeout(400);
  const first = await page.locator('.over-title').innerText();
  await page.dblclick('[data-act="sweep-do"][data-do="drop"]');
  await settle(page);
  assert.equal(api.requests.filter((r) => r.path.endsWith('/close')).length, 1, 'one task dropped');
  assert.equal([a, b].filter((t) => t.checked).length, 1);
  assert.notEqual(await page.locator('.over-title').innerText(), first, 'and the sweep moved on by one');
  await ctx.close();
});

test('welcome back waits for a sync that worked before it says nothing was lost', async () => {
  const api = fakeTodoist();
  api.add('Carried', { day: day(-2), labels: ['work'] });
  const { ctx, page } = await open(api);
  await ctx.addInitScript(() => localStorage.setItem('keel.lastOpen', new Date(Date.now() - 4 * 86400000).toISOString()));
  // While away two tasks were added on the phone. Then the first sync back fails.
  api.add('New while away', { day: day(-1), labels: ['work'] });
  api.add('Also new', { day: day(0), labels: ['work'] });
  api.failSync = true;
  await page.reload();
  await page.waitForSelector('.tabs');
  await settle(page);
  assert.match(await pill(page), /Sync problem/);
  assert.equal(await page.locator('.over-title').count(), 0, 'no "nothing was lost" over a copy that could not be checked');
  // Leaving the app now must not use up the welcome.
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });
  api.failSync = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForSelector('.over-title');
  assert.match(await page.locator('.overlay-inner').innerText(), /Away 4 days/);
  assert.match(await page.locator('.overlay-inner').innerText(), /All 3 open tasks are accounted for/);
  await ctx.close();
});

test('a double tap on the button that opens a sweep or a burst changes no task', async () => {
  for (const width of [390, 820, 1280]) {
    const api = fakeTodoist();
    api.add('Old A', { day: day(-5), labels: ['work'] });
    api.add('Old B', { day: day(-4), labels: ['work'] });
    api.add('Old C', { day: day(-3), labels: ['work'] });
    api.add('Today D', { day: day(0), labels: ['work'], every: 'every month' });
    const { ctx, page } = await open(api);
    await page.setViewportSize({ width, height: 900 });
    const writes = () => api.requests.filter((r) => r.path.endsWith('/close') || (r.body && r.body.commands)).length;
    await page.dblclick('[data-act="burst"]');
    await settle(page);
    assert.match(await page.locator('.over-kicker').innerText(), /Burst, task 1 of 4/, `the burst is on its first task (${width} wide)`);
    await page.click('[data-act="burst-close"]');
    await page.dblclick('[data-act="sweep"][data-kind="carried"]');
    await settle(page);
    assert.match(await page.locator('.over-kicker').innerText(), /Carried over, 1 of 3/, `the sweep is on its first task (${width} wide)`);
    assert.equal(writes(), 0, `nothing was sent to Todoist (${width} wide)`);
    await ctx.close();
  }
});

// ---------- the new-key form and the wording while the sync is in trouble ----------

async function deadKey(api, page) {
  api.token = 'new-token'; // the old key was revoked
  await page.fill('#capture', 'Typed with a dead key');
  await page.press('#capture', 'Enter');
  await settle(page);
  await page.click('.pill');
}

const field = '#rekey-form input[name="token"]';

test('a sync in the background does not wipe a key that is being typed', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  await page.click(field);
  await page.keyboard.type('half-typed');
  await page.evaluate(() => window.dispatchEvent(new Event('online'))); // starts a sync, which redraws the screen
  await settle(page);
  assert.equal(await page.inputValue(field), 'half-typed');
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.name), 'token', 'the cursor is still in the field');
  await ctx.close();
});

test('a new key entered with no connection, or when Todoist answers with an error, says the key was not changed', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  await page.fill(field, 'new-token');
  api.offline = true;
  await page.press(field, 'Enter');
  await page.waitForSelector('#rekey-error');
  assert.match(await page.locator('#rekey-error').innerText(), /No connection to Todoist, so the key was not changed/);
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.token')), 'good-token');
  api.offline = false;
  api.failSync = true;
  await page.fill(field, 'new-token');
  await page.press(field, 'Enter');
  await page.waitForFunction(() => /400/.test((document.getElementById('rekey-error') || {}).innerText || ''));
  assert.match(await page.locator('#rekey-error').innerText(), /Todoist answered with an error \(400\).*The key was not changed\./);
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.token')), 'good-token');
  api.failSync = false;
  await page.fill(field, 'new-token');
  await page.press(field, 'Enter');
  await page.waitForSelector('.trouble', { state: 'detached' });
  assert.match(await page.locator('#toast').innerText(), /New key accepted\./);
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.token')), 'new-token');
  await ctx.close();
});

test('while the sync is failing the Ledger speaks of the saved copy, and a recount that fails says so', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click('.pill');
  assert.match(await page.locator('.statement').innerText(), /open task in Todoist/);
  api.failSync = true;
  await page.click('[data-act="recount"]');
  await settle(page);
  assert.match(await page.locator('#toast').innerText(), /The recount could not finish/);
  assert.match(await page.locator('.statement').innerText(), /open task in the copy saved on this device/);
  assert.doesNotMatch(await page.locator('.statement').innerText(), /in Todoist/);
  await ctx.close();
});

test('a first connection that cannot load the list says nothing has been loaded yet', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  api.failSync = true;
  const { ctx, page } = await open(api, { signIn: false });
  await page.fill('#token', api.token);
  await page.click('#signin-form button[type="submit"]');
  await page.waitForSelector('.tabs');
  await page.click('.pill');
  assert.match(await page.locator('.trouble').innerText(), /nothing has been loaded on this device yet/);
  assert.doesNotMatch(await page.locator('.trouble').innerText(), /never/);
  assert.match(await pill(page), /Sync problem\. Nothing loaded yet\./, 'no saved copy is claimed');
  assert.match(await page.locator('.statement').innerText(), /have not been loaded from Todoist yet/);
  assert.doesNotMatch(await page.locator('.statement').innerText(), /have a place here/);
  await ctx.close();
});

test('the reason for a refused key is taken down while the next key is checked', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  await page.fill(field, 'wrong');
  await page.press(field, 'Enter');
  await page.waitForSelector('#rekey-error');
  api.slowPull = 600; // a slow connection, so the check takes a moment
  await page.fill(field, 'new-token');
  await page.press(field, 'Enter');
  await page.waitForTimeout(250);
  assert.match(await page.locator('#rekey-form button[type="submit"]').innerText(), /Checking/);
  assert.equal(await page.locator('#rekey-error').count(), 0, 'the old reason is not shown beside "Checking…"');
  api.slowPull = 0;
  await page.waitForSelector('.trouble', { state: 'detached' });
  await ctx.close();
});

test('a new key entered after the connection dropped says the key was not changed, and the reason does not come back later', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  await page.click(field);
  await page.keyboard.type('new-token');
  api.offline = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online'))); // a background sync finds the connection gone
  await settle(page);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /the key was not changed/.test(document.getElementById('toast').innerText));
  assert.equal(await page.locator('#rekey-form').count(), 0, 'offline: the box is not shown');
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.token')), 'good-token');
  api.offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await settle(page);
  assert.equal(await page.locator('#rekey-form').count(), 1, 'the key is still the dead one, so the box is back');
  assert.equal(await page.locator('#rekey-error').count(), 0, 'without a reason left over from the earlier try');
  await ctx.close();
});

test('a busy Todoist while the new key is checked is not called a lost connection', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  await ctx.unroute('https://api.todoist.com/**');
  await ctx.route('https://api.todoist.com/**', (route) => {
    if (route.request().method() === 'POST') return route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' }, body: 'busy' });
    return api.handle(route);
  });
  await page.fill(field, 'new-token');
  await page.press(field, 'Enter');
  await page.waitForSelector('#rekey-error');
  const text = await page.locator('#rekey-error').innerText();
  assert.match(text, /Todoist is busy \(503\), so the key was not changed/);
  assert.doesNotMatch(text, /No connection|online/);
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.token')), 'good-token');
  await ctx.close();
});

test('a refused key puts the cursor back in the field and ties the reason to it', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  await page.fill(field, 'wrong');
  await page.press(field, 'Enter');
  await page.waitForSelector('#rekey-error');
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.name), 'token', 'the cursor is back in the field');
  assert.equal(await page.getAttribute(field, 'aria-describedby'), 'rekey-error', 'a screen reader reads the reason with the field');
  assert.equal(await page.getAttribute(field, 'aria-invalid'), 'true');
  await ctx.close();
});

test('a reload while a sync is on its way is not remembered as being offline', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page, errors } = await open(api);
  assert.match(await pill(page), /All 1 in place/);
  api.slowPull = 1200; // a sync that is still on its way when the page is reloaded
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForTimeout(200);
  await page.reload();
  await page.waitForSelector('.tabs');
  await page.waitForTimeout(200); // the first sync after the reload is still running
  assert.equal(await page.evaluate(() => navigator.onLine), true);
  assert.doesNotMatch(await pill(page), /Offline/, 'the page going away is not a lost connection');
  assert.notEqual(await page.evaluate(() => (JSON.parse(localStorage.getItem('keel.cache.v1')).lastEnd || {}).state), 'offline');
  api.slowPull = 0;
  await page.waitForTimeout(1600);
  assert.match(await pill(page), /All 1 in place/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a double tap on "Start a burst" changes no task at any screen size', async () => {
  const hits = [];
  for (const [width, height] of [[360, 640], [820, 900], [1920, 1080]]) {
    const api = fakeTodoist();
    api.add('Old A', { day: day(-5), labels: ['work'] });
    api.add('Today D', { day: day(0), labels: ['work'], every: 'every month' });
    api.add('Today E', { day: day(0), labels: ['work'] });
    const { ctx, page } = await open(api);
    await page.setViewportSize({ width, height });
    await page.dblclick('[data-act="burst"]');
    await settle(page);
    const writes = api.requests.filter((r) => r.path.endsWith('/close') || (r.body && r.body.commands)).length;
    const kicker = (await page.locator('.over-kicker').count()) ? await page.locator('.over-kicker').innerText() : '(no burst)';
    if (writes || !/task 1 of/.test(kicker)) hits.push(`${width}x${height}: ${writes} writes, ${kicker}`);
    await ctx.close();
  }
  assert.deepEqual(hits, []);
});

// ---------- pieces of the last round that no browser test held in place ----------

// Back after four days, with a first sync that cannot work. Returns once the warning is on the screen.
async function backAfterFourDays(api, breakIt) {
  api.add('Carried', { day: day(-2), labels: ['work'] });
  const { ctx, page } = await open(api);
  await ctx.addInitScript(() => {
    localStorage.setItem('keel.lastOpen', new Date(Date.now() - 4 * 86400000).toISOString());
    // Keep hold of the once-a-minute timers so a test can ring them.
    const real = window.setInterval;
    window.everyMinute = [];
    window.setInterval = (fn, ms, ...rest) => {
      if (ms === 60000) window.everyMinute.push(fn);
      return real(fn, ms, ...rest);
    };
  });
  breakIt();
  await page.reload();
  await page.waitForSelector('.tabs');
  await settle(page);
  assert.equal(await page.locator('.over-title').count(), 0, 'no "nothing was lost" over a copy that could not be checked');
  return { ctx, page };
}
const welcomed = async (page) => {
  await page.waitForSelector('.over-title', { timeout: 6000 });
  assert.match(await page.locator('.overlay-inner').innerText(), /Away 4 days/);
};

test('the held welcome back is shown as soon as "Try again" has synced', async () => {
  const api = fakeTodoist();
  const { ctx, page } = await backAfterFourDays(api, () => { api.failSync = true; });
  assert.match(await pill(page), /Sync problem/);
  api.failSync = false;
  await page.click('.pill');
  await page.click('[data-act="sync-retry"]');
  await welcomed(page);
  await ctx.close();
});

test('the held welcome back is shown as soon as a new key has synced', async () => {
  const api = fakeTodoist();
  const { ctx, page } = await backAfterFourDays(api, () => { api.token = 'new-token'; }); // the key was revoked while away
  assert.match(await pill(page), /Todoist key stopped working/);
  await page.click('.pill');
  await page.fill(field, 'new-token');
  await page.press(field, 'Enter');
  await welcomed(page);
  await ctx.close();
});

test('the held welcome back is shown when the once-a-minute check is the first sync that works', async () => {
  const api = fakeTodoist();
  const { ctx, page } = await backAfterFourDays(api, () => { api.failSync = true; });
  assert.match(await pill(page), /Sync problem/);
  api.failSync = false;
  await page.evaluate(() => window.everyMinute.forEach((ring) => ring()));
  await welcomed(page);
  await ctx.close();
});

test('the reason for a refused key is gone when the box comes back after the connection dropped', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  await page.fill(field, 'wrong');
  await page.press(field, 'Enter');
  await page.waitForSelector('#rekey-error');
  await page.click('.trouble h3'); // a tap outside the field: the cursor is no longer in it
  api.offline = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online'))); // a background sync finds the connection gone
  await settle(page);
  assert.equal(await page.locator('#rekey-form').count(), 0, 'offline: the box is not shown');
  api.offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await settle(page);
  assert.equal(await page.locator('#rekey-form').count(), 1, 'the key is still the dead one, so the box is back');
  assert.equal(await page.locator('#rekey-error').count(), 0, 'without the reason from before the connection dropped');
  await ctx.close();
});

test('disconnecting while a new key is being checked says nothing about a key', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  page.on('dialog', (d) => d.accept());
  api.slowPull = 900; // the check takes a moment
  await page.fill(field, 'new-token');
  await page.press(field, 'Enter');
  await page.waitForTimeout(200);
  await page.click('[data-act="signout"]');
  await page.waitForSelector('#signin-form');
  api.slowPull = 0;
  await page.waitForTimeout(1500); // the answer to the check has come back by now
  assert.doesNotMatch(await page.locator('#toast').innerText(), /key/i, 'no word about a key on a device that has none');
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.token')), null);
  await ctx.close();
});

test('a new key that Todoist takes and then turns away on the next request is not reported as accepted', async () => {
  const api = fakeTodoist();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  // Todoist says yes to the check of the new key, and the key is revoked before the next request.
  await ctx.unroute('https://api.todoist.com/**');
  await ctx.route('https://api.todoist.com/**', async (route) => {
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() : null;
    const check = Boolean(body && !body.commands && String(body.resource_types) === 'user');
    await api.handle(route);
    if (check) api.token = 'revoked-meanwhile';
  });
  await page.fill(field, 'new-token');
  await page.press(field, 'Enter');
  await page.waitForSelector('#rekey-error', { timeout: 6000 });
  assert.match(await page.locator('#rekey-error').innerText(), /turned it away/);
  assert.doesNotMatch(await page.locator('#toast').innerText(), /New key accepted/);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('keel.outbox.v1')).length), 1, 'the waiting change is still here');
  await ctx.close();
});

// ---------- Tell Claude ----------

// A stand-in for the Claude API. `answer` gets each request and says what Claude replies.
function fakeClaude() {
  const claude = { requests: [], key: 'sk-ant-good-key', offline: false, delay: 0, answer: () => ({ text: 'Nothing to change.' }) };
  // The ref Claude was given for a task, read from the task list in the request.
  claude.ref = (body, title) => {
    const line = body.system.map((b) => b.text).join('\n').split('\n').find((l) => l.split(' | ')[1] === title);
    return line ? line.split(' | ')[0] : 't0';
  };
  claude.handle = async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const headers = req.headers();
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': headers['access-control-request-headers'] || '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    if (claude.offline) return route.abort('internetdisconnected');
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const body = req.postData() ? JSON.parse(req.postData()) : null;
    claude.requests.push({ method: req.method(), path: url.pathname, headers, body, raw: req.postData() || '' });
    const json = (status, data) => route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    if (headers.authorization !== `Bearer ${claude.key}` && headers['x-api-key'] !== claude.key) {
      return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
    }
    if (url.pathname.startsWith('/v1/models/')) return json(200, { id: url.pathname.split('/').pop(), type: 'model', display_name: 'Claude Sonnet', created_at: '2026-01-01T00:00:00Z' });
    if (url.pathname !== '/v1/messages') return json(404, { type: 'error', error: { type: 'not_found_error', message: 'not found' } });
    if (claude.delay) await new Promise((r) => setTimeout(r, claude.delay));
    const a = claude.answer(body, claude.requests.filter((r) => r.path === '/v1/messages').length);
    const content = [];
    if (a.text) content.push({ type: 'text', text: a.text });
    (a.calls || []).forEach((c, i) => content.push({ type: 'tool_use', id: `toolu_${claude.requests.length}_${i}`, name: c.name, input: c.input }));
    return json(200, {
      id: `msg_${claude.requests.length}`, type: 'message', role: 'assistant', model: body.model, content,
      stop_reason: a.stop || (a.calls && a.calls.length ? 'tool_use' : 'end_turn'), stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    });
  };
  return claude;
}

const KEEP = { title: null, day: null, time: null, side: null, waiting: null, deep: null, minutes: null, deadline: null, note: null, top: null };
const withKey = (key = 'sk-ant-good-key') => `localStorage.setItem('keel.claude.key', ${JSON.stringify(key)});`;
const todoistWrites = (api) => api.requests.filter((r) => (r.body && r.body.commands) || /\/(close|reopen)$/.test(r.path));

test('Tell Claude: set up the key, type a change, approve it, and Todoist gets exactly that', async () => {
  const api = fakeTodoist();
  const dentist = api.add('Call the dentist', { day: day(0), labels: ['personal'] });
  const budget = api.add('Send the budget to Pete', { day: day(0), labels: ['work'] });
  const claude = fakeClaude();
  claude.answer = (body) => ({
    text: 'Moving the dentist call and finishing the budget.',
    calls: [
      { name: 'edit_task', input: { task: claude.ref(body, 'Call the dentist'), ...KEEP, day: day(3), time: '09:30' } },
      { name: 'finish_task', input: { task: claude.ref(body, 'Send the budget to Pete') } },
    ],
  });
  const { ctx, page, errors } = await open(api, { claude });

  // First use: the key is asked for, a wrong one is refused, a good one is kept on the device.
  await page.click('.cap-claude');
  await page.waitForSelector('#claude-key-form');
  await page.fill('#claude-key', 'sk-ant-wrong');
  await page.click('#claude-key-form button[type="submit"]');
  await page.waitForSelector('#claude-error');
  assert.match(await page.locator('#claude-error').innerText(), /did not accept that key/);
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.claude.key')), null);
  await page.fill('#claude-key', claude.key);
  await page.click('#claude-key-form button[type="submit"]');
  await page.waitForSelector('#claude-text');
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.claude.key')), claude.key);

  // Type a change. Enter sends it, and the plan is shown before anything happens.
  const before = todoistWrites(api).length;
  await page.fill('#claude-text', 'move the dentist call to friday morning, and I sent the budget');
  await page.press('#claude-text', 'Enter');
  await page.waitForSelector('.claude-steps');
  const plan = await page.locator('.claude-sheet').innerText();
  assert.match(plan, /move the dentist call to friday morning/);
  assert.match(plan, /Call the dentist\s+Day: today → .* at 09:30/);
  assert.match(plan, /Send the budget to Pete\s+Finish/);
  assert.equal(await page.locator('#claude-apply').innerText(), 'Make 2 changes');
  assert.equal(todoistWrites(api).length, before, 'nothing is changed before the person says yes');

  await page.click('#claude-apply');
  await settle(page);
  assert.equal(await page.locator('.claude-sheet').count(), 0);
  assert.match(await page.locator('.toast').innerText(), /2 changes made/);
  assert.equal(dentist.due.date, `${day(3)}T09:30:00`);
  assert.deepEqual(dentist.labels, ['personal'], 'what was not asked for is left alone');
  assert.equal(budget.checked, true);

  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(dentist.due.date, day(0), 'Undo puts the day back');
  assert.equal(budget.checked, false, 'and reopens the finished task');

  // What left the device, and where it went.
  const ask = claude.requests.find((r) => r.path === '/v1/messages');
  assert.equal(ask.body.model, 'claude-sonnet-5-6');
  assert.deepEqual(ask.body.output_config, { effort: 'low' });
  assert.equal(ask.headers.authorization, `Bearer ${claude.key}`);
  assert.ok(ask.raw.includes('Call the dentist') && ask.raw.includes('Send the budget to Pete'));
  assert.ok(!ask.raw.includes(api.token) && !Object.values(ask.headers).join(' ').includes(api.token), 'the Todoist token never goes to Anthropic');
  assert.ok(api.requests.every((r) => r.auth === `Bearer ${api.token}` && !JSON.stringify(r.body || '').includes(claude.key)), 'the Claude key never goes to Todoist');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Tell Claude: a question from Claude continues the conversation, and a change can be left out', async () => {
  const api = fakeTodoist();
  const a = api.add('Dentist: book the cleaning', { day: day(0), labels: ['personal'] });
  const b = api.add('Dentist: pay the invoice', { day: day(0), labels: ['personal'] });
  const claude = fakeClaude();
  claude.answer = (body, n) => (n === 1
    ? { text: 'Two tasks mention the dentist. Which one do you mean?' }
    : {
      text: 'Marking the invoice as waiting and adding the reminder.',
      calls: [
        { name: 'edit_task', input: { task: claude.ref(body, 'Dentist: pay the invoice'), ...KEEP, waiting: true, day: day(2) } },
        { name: 'add_task', input: { title: 'Email Sarah the report', day: day(1), time: '10:00', side: 'work', waiting: false, deep: true, minutes: 45, deadline: day(4), note: 'Use the Q4 numbers' } },
        { name: 'drop_task', input: { task: claude.ref(body, 'Dentist: book the cleaning') } },
        { name: 'finish_task', input: { task: 't999' } },
      ],
    });
  const { ctx, page, errors } = await open(api, { claude, init: withKey() });

  // Words typed in the Add box go straight to Claude.
  await page.fill('#capture', 'the dentist one is waiting on them');
  await page.click('.cap-claude');
  await page.waitForSelector('.claude-say');
  assert.match(await page.locator('.claude-say').innerText(), /Which one do you mean/);
  assert.equal(await page.inputValue('#capture'), '');
  await page.fill('#claude-text', 'the invoice. also add email Sarah the report tomorrow at 10, and drop the cleaning');
  await page.click('#claude-form button[type="submit"]');
  await page.waitForSelector('.claude-steps');

  const text = await page.locator('.claude-steps').innerText();
  assert.match(text, /New\s+Email Sarah the report\s+tomorrow, .* at 10:00, Work, needs a block of time, 45 min/);
  assert.match(text, /Left out\. That task is no longer on the list\./);
  assert.equal(await page.locator('.claude-step input').count(), 3, 'a change that cannot be made has no box to tick');
  assert.equal(await page.locator('#claude-apply').innerText(), 'Make 3 changes');
  await page.locator('.claude-step', { hasText: 'book the cleaning' }).locator('input').uncheck();
  assert.equal(await page.locator('#claude-apply').innerText(), 'Make 2 changes');
  await page.click('#claude-apply');
  await settle(page);

  assert.deepEqual(b.labels, ['personal', 'waiting']);
  assert.equal(b.due.date, day(2));
  assert.equal(a.checked, false, 'the change left out did not happen');
  assert.deepEqual(a.labels, ['personal']);
  const added = api.requests.flatMap((r) => (r.body && r.body.commands) || []).find((c) => c.type === 'item_add');
  assert.deepEqual(added.args, {
    content: 'Email Sarah the report', description: 'Use the Q4 numbers', labels: ['work', 'deep'],
    due: { date: `${day(1)}T10:00:00` }, duration: { amount: 45, unit: 'minute' }, deadline: { date: day(4), lang: 'en' },
  });
  assert.equal(api.items.filter((t) => t.content === 'Email Sarah the report').length, 1);

  // The second request carried the whole conversation, and its start did not change.
  const [first, second] = claude.requests.filter((r) => r.path === '/v1/messages').map((r) => r.body);
  assert.deepEqual(second.system, first.system);
  assert.deepEqual(second.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.equal(second.messages[0].content[0].text, 'the dentist one is waiting on them');

  // Undo takes back everything in one tap. The added task is dropped, not deleted.
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.deepEqual(b.labels, ['personal']);
  assert.equal(b.due.date, day(0));
  const gone = api.items.find((t) => t.content === 'Email Sarah the report');
  assert.equal(gone.checked, true);
  assert.ok(gone.labels.includes('dropped'));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Tell Claude: talking sends what was heard, and a blocked microphone is explained', async () => {
  const api = fakeTodoist();
  const t = api.add('Call the dentist', { day: day(0), labels: ['personal'] });
  const claude = fakeClaude();
  claude.answer = (body) => ({ text: 'Finishing the dentist call.', calls: [{ name: 'finish_task', input: { task: claude.ref(body, 'Call the dentist') } }] });
  // A stand-in for the browser's speech recognition.
  const speech = `${withKey()}
    window.__speech = { blocked: false, text: 'I called the dentist' };
    window.SpeechRecognition = window.webkitSpeechRecognition = class {
      start() {
        setTimeout(() => {
          if (window.__speech.blocked) this.onerror({ error: 'not-allowed' });
          else {
            this.onresult({ results: [[{ transcript: 'I called' }]] });
            this.onresult({ results: [[{ transcript: window.__speech.text }]] });
          }
          this.onend();
        }, 60);
      }
      stop() {}
      abort() {}
    };`;
  const { ctx, page, errors } = await open(api, { claude, init: speech });

  await page.click('.cap-claude');
  await page.click('[data-act="claude-talk"]');
  await page.waitForSelector('.claude-steps');
  assert.match(await page.locator('.claude-said').innerText(), /I called the dentist/);
  assert.equal(await page.locator('#claude-apply').innerText(), 'Do it');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'claude-apply', 'one tap or Enter approves');
  await page.click('#claude-apply');
  await settle(page);
  assert.equal(t.checked, true);
  assert.equal(claude.requests.filter((r) => r.path === '/v1/messages')[0].body.messages[0].content[0].text, 'I called the dentist');

  await page.evaluate(() => { window.__speech.blocked = true; });
  await page.keyboard.press('c');
  await page.click('[data-act="claude-talk"]');
  await page.waitForSelector('#claude-error');
  assert.match(await page.locator('#claude-error').innerText(), /microphone is blocked/);
  assert.equal(claude.requests.filter((r) => r.path === '/v1/messages').length, 1, 'nothing was sent');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.claude-sheet').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Tell Claude: when Claude cannot be reached the words are kept and no task changes', async () => {
  const api = fakeTodoist();
  const t = api.add('Call the dentist', { day: day(0), labels: ['personal'] });
  const claude = fakeClaude();
  claude.answer = (body) => ({ calls: [{ name: 'drop_task', input: { task: claude.ref(body, 'Call the dentist') } }] });
  const { ctx, page, errors } = await open(api, { claude, init: withKey() });
  const before = todoistWrites(api).length;

  // No connection.
  claude.offline = true;
  await page.click('.cap-claude');
  await page.fill('#claude-text', 'drop the dentist call');
  await page.press('#claude-text', 'Enter');
  await page.waitForSelector('.claude-wait');
  await page.waitForSelector('#claude-error', { timeout: 20000 });
  assert.match(await page.locator('#claude-error').innerText(), /No connection to Claude/);
  assert.equal(await page.inputValue('#claude-text'), 'drop the dentist call');

  // Stopped by the person while Claude is still working.
  claude.offline = false;
  claude.delay = 3000;
  await page.click('#claude-form button[type="submit"]');
  await page.waitForSelector('.claude-wait');
  await page.click('[data-act="claude-stop"]');
  await page.waitForSelector('#claude-text');
  assert.equal(await page.inputValue('#claude-text'), 'drop the dentist call');
  assert.equal(await page.locator('#claude-error').count(), 0);

  // A key that Anthropic no longer accepts.
  claude.delay = 0;
  claude.key = 'sk-ant-rotated';
  await page.click('#claude-form button[type="submit"]');
  await page.waitForSelector('#claude-key-form');
  assert.match(await page.locator('#claude-error').innerText(), /did not accept the API key/);
  await page.fill('#claude-key', 'sk-ant-rotated');
  await page.click('#claude-key-form button[type="submit"]');
  await page.waitForSelector('.claude-steps');
  assert.match(await page.locator('.claude-steps').innerText(), /Call the dentist\s+Drop\. It stays in your Todoist history\./);

  // Closing without approving changes nothing.
  await page.click('.sheet-x');
  await settle(page);
  assert.equal(todoistWrites(api).length, before);
  assert.equal(t.checked, false);

  // The shortcut on the app icon opens the sheet.
  await page.goto(`${base}?claude=1`);
  await page.waitForSelector('#claude-text');
  assert.equal(new URL(page.url()).search, '');
  await page.keyboard.press('Escape');

  // The key can be removed from the device in Settings.
  await page.click('#home-open');
  await page.click('.home-list');
  await page.click('.tab[data-view="ledger"]');
  assert.match(await page.locator('#claude-box').innerText(), /On for this device/);
  page.once('dialog', (d) => d.accept());
  await page.click('[data-act="claude-forget"]');
  assert.match(await page.locator('#claude-box').innerText(), /Set it up/);
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.claude.key')), null);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Tell Claude fits a small phone: nothing scrolls sideways and every button can be tapped', async () => {
  const api = fakeTodoist();
  api.add('A task with a very long title that keeps going so the plan has to wrap it across several lines on a narrow screen', { day: day(0), labels: ['work'] });
  const claude = fakeClaude();
  claude.answer = (body) => ({
    text: 'Moving it.',
    calls: [{ name: 'edit_task', input: { task: 't1', ...KEEP, day: day(5), note: 'https://example.com/a/very/long/link/that/does/not/break/anywhere/at/all/and/keeps/going' } }],
  });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), width: 320 });
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  const size = (sel) => page.locator(sel).first().evaluate((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });

  assert.ok(await fits(), 'the bar with the Claude button fits');
  const [w, h] = await size('.cap-claude');
  assert.ok(w >= 44 && h >= 40, `the Claude button is big enough to tap (${w} by ${h})`);
  assert.ok((await size('#capture'))[0] >= 80, 'the Add box is still usable');

  await page.click('.cap-claude');
  await page.waitForSelector('#claude-text');
  assert.ok(await fits());
  assert.ok((await size('#claude-form .primary'))[1] >= 44);
  await page.fill('#claude-text', 'move it to next week');
  await page.press('#claude-text', 'Enter');
  await page.waitForSelector('.claude-steps');
  assert.ok(await fits(), 'a long title and a long link wrap inside the sheet');
  const sheet = await page.locator('.claude-sheet').evaluate((el) => el.scrollWidth <= el.clientWidth);
  assert.ok(sheet);
  assert.ok((await size('#claude-apply'))[1] >= 44);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ---- Keeping in step with Todoist without being asked ----

// Record every request the page makes to Todoist: when, whether it can outlive the page, and its path.
const watchSends = () => {
  const real = window.fetch;
  window.sent = [];
  window.fetch = (url, init = {}) => {
    if (String(url).startsWith('https://api.todoist.com/')) {
      window.sent.push({ path: new URL(url).pathname, keepalive: init.keepalive === true, at: performance.now(), writes: /"commands"|\/close|\/reopen/.test(String(url) + (init.body || '')) });
    }
    return real(url, init);
  };
  // Keep hold of the once-a-minute timers so a test can ring them.
  const every = window.setInterval;
  window.everyMinute = [];
  window.setInterval = (fn, ms, ...rest) => {
    if (ms === 60000) window.everyMinute.push(fn);
    return every(fn, ms, ...rest);
  };
};
const putAway = () => {
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
};
const bringBack = () => {
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
};

test('a change that could not be sent goes out by itself a few seconds later, with nothing tapped', async () => {
  const api = fakeTodoist();
  api.add('Stay', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  api.offline = true;
  await page.fill('#capture', 'Typed with no signal');
  await page.press('#capture', 'Enter');
  await settle(page);
  assert.match(await pill(page), /Offline\. 1 change saved here/);

  api.offline = false; // the signal is back, but the phone never says so and nothing is tapped
  const until = Date.now() + 9000;
  while (Date.now() < until && !api.items.some((t) => t.content === 'Typed with no signal')) await page.waitForTimeout(100);
  assert.equal(api.items.filter((t) => t.content === 'Typed with no signal').length, 1, 'sent by itself, once');
  await settle(page);
  assert.match(await pill(page), /All 2 in place/);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('keel.outbox.v1')).length), 0);
  await ctx.close();
});

test('putting the app away right after a tap sends the change at once, in a way that outlives the page', async () => {
  const api = fakeTodoist();
  const first = api.add('Finish then pocket the phone', { day: day(0), labels: ['work'] });
  const second = api.add('Finish then close the app', { day: day(0), labels: ['work'] });
  api.add('Stay', { day: day(0), labels: ['work'] });
  const { ctx, page, errors } = await open(api, { init: watchSends });

  // Tap done and put the phone away in the same breath: no time for the slide or the short pause.
  const hid = await page.evaluate(
    ([id, away]) => {
      const before = window.sent.length;
      const tapped = performance.now();
      document.querySelector(`[data-row="${id}"] [data-act="done"]`).click();
      new Function(`(${away})()`)();
      return { before, tapped };
    },
    [first.id, putAway.toString()],
  );
  await settle(page);
  let sent = (await page.evaluate(() => window.sent)).slice(hid.before).filter((r) => r.writes);
  assert.equal(sent.length, 1, 'one request carried the change');
  assert.ok(sent[0].at - hid.tapped < 150, `sent at once (${Math.round(sent[0].at - hid.tapped)} ms after the tap), not after the 410 ms a tap normally waits`);
  assert.equal(sent[0].keepalive, true, 'and marked to outlive the page');
  assert.equal(first.checked, true, 'Todoist has it');

  // Back in sight: the list is checked again and ordinary sending is as before.
  await page.evaluate((back) => new Function(`(${back})()`)(), bringBack.toString());
  await settle(page);
  assert.equal(await page.locator('.title', { hasText: 'Finish then pocket the phone' }).count(), 0);
  assert.match(await pill(page), /All 2 in place/);

  // Some phones close an app with a pagehide and nothing else.
  const closed = await page.evaluate((id) => {
    const before = window.sent.length;
    const tapped = performance.now();
    document.querySelector(`[data-row="${id}"] [data-act="done"]`).click();
    window.dispatchEvent(new Event('pagehide'));
    return { before, tapped };
  }, second.id);
  await settle(page);
  sent = (await page.evaluate(() => window.sent)).slice(closed.before).filter((r) => r.writes);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].at - closed.tapped < 150, 'sent at once on a pagehide too');
  assert.equal(sent[0].keepalive, true);
  assert.equal(second.checked, true);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('in plain sight a change is sent the ordinary way', async () => {
  const api = fakeTodoist();
  const t = api.add('Finish in plain sight', { day: day(0), labels: ['work'] });
  api.add('Stay', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api, { init: watchSends });
  await page.click(`[data-row="${t.id}"] [data-act="done"]`);
  await settle(page);
  const sent = await page.evaluate(() => window.sent);
  assert.ok(sent.some((r) => r.writes), 'the change was sent');
  assert.ok(sent.every((r) => r.keepalive === false), 'nothing is marked to outlive the page while it is open');
  assert.equal(t.checked, true);
  await ctx.close();
});

test('the once-a-minute check shows a task added elsewhere, and leaves the page alone when nothing changed', async () => {
  const api = fakeTodoist();
  api.add('Already here', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api, { init: watchSends });
  await settle(page);
  assert.equal(await page.evaluate(() => window.everyMinute.length > 0), true, 'a once-a-minute timer is running');

  // Nothing changed in Todoist: the check runs, and what is on the page is not rebuilt.
  await page.evaluate(() => {
    window.kept = document.querySelector('[data-row]');
  });
  const asked = api.requests.length;
  await page.evaluate(() => window.everyMinute.forEach((ring) => ring()));
  await settle(page);
  assert.ok(api.requests.length > asked, 'Todoist was asked');
  assert.equal(await page.evaluate(() => window.kept.isConnected), true, 'the row on the page is the same one: nothing was redrawn');

  // A task added on another device shows up at the next check, with nothing tapped.
  api.add('Added on the laptop', { day: day(0), labels: ['work'] });
  await page.evaluate(() => window.everyMinute.forEach((ring) => ring()));
  await settle(page);
  assert.equal(await page.locator('.title', { hasText: 'Added on the laptop' }).count(), 1);
  assert.match(await pill(page), /All 2 in place/);

  // Out of sight the timer does nothing: a hidden page does not keep asking.
  await page.evaluate((away) => new Function(`(${away})()`)(), putAway.toString());
  await settle(page);
  const quiet = api.requests.length;
  await page.evaluate(() => window.everyMinute.forEach((ring) => ring()));
  await settle(page);
  assert.equal(api.requests.length, quiet, 'no request while hidden');
  await ctx.close();
});

test('the held welcome back is shown when a try the app makes by itself is the first sync that works', async () => {
  const api = fakeTodoist();
  const { ctx, page } = await backAfterFourDays(api, () => { api.offline = true; });
  assert.match(await pill(page), /Offline/);
  api.offline = false; // nothing is tapped and the phone never says the signal is back
  await page.waitForSelector('.over-title', { timeout: 9000 });
  assert.match(await page.locator('.overlay-inner').innerText(), /Away 4 days/);
  await ctx.close();
});

// ---------- Home: put it down, and it gets sorted ----------

const ITEM = { type: 'task', title: '', side: 'work', shape: 'step', steps: [], urgency: 'low', impact: 'low', day: null, time: null, deadline: null, minutes: null, waiting: false, note: '', why: '', outranks: null, already: null };
const sorted = (items, more = {}) => ({ text: JSON.stringify({ items: [].concat(items).map((i) => ({ ...ITEM, day: day(1), ...i })), question: null, lesson: null, ...more }) });
const asks = (claude) => claude.requests.filter((r) => r.path === '/v1/messages');

test('Home is one box and one button, and what is typed is filed with its side, place, day and steps', async () => {
  const api = fakeTodoist();
  api.add('Send the budget', { day: day(0), labels: ['work'] });
  const claude = fakeClaude();
  claude.answer = () => sorted([
    { title: 'Plan the team retreat', shape: 'bundle', impact: 'high', why: 'Rooms go early.', steps: ['Call two venues', 'Set the budget'].map((title) => ({ title, minutes: 15, deep: false, day: null })) },
    { type: 'thought', title: 'Learn to bake', side: 'personal', day: day(20) },
  ]);
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  assert.equal(await page.locator('.tabs').count(), 0);
  assert.equal(await page.locator('.pill').count(), 0, 'nothing else asks for attention');
  assert.equal(await page.locator('.home button:visible').count(), 1 + (await page.locator('#dump-talk').count()), 'My list, and Talk where the browser can listen');

  await page.fill('#dump', 'plan the team retreat, rooms go early. also learn to bake someday');
  await page.press('#dump', 'Enter');
  assert.equal(await page.inputValue('#dump'), '', 'ready for the next one at once');
  await page.waitForSelector('.receipt');
  const receipt = await page.locator('.receipt').innerText();
  assert.match(receipt, /Plan the team retreat\s+Work · Plan it in · tomorrow · 2 steps\s+Rooms go early\.\s+Change/);
  assert.match(receipt, /Learn to bake\s+Personal · A thought · back/);
  await settle(page);
  const parent = api.items.find((t) => t.content === 'Plan the team retreat');
  assert.equal(parent.priority, 3);
  assert.deepEqual(api.items.filter((t) => t.parent_id === parent.id).map((t) => t.content), ['Call two venues', 'Set the budget']);
  assert.ok(api.notes.some((n) => n.item_id === parent.id && n.content === 'Why now: Rooms go early.'));
  assert.deepEqual(api.items.find((t) => t.content === 'Learn to bake').labels.sort(), ['personal', 'thought']);

  // The lists show it where it belongs.
  await page.click('.home-list');
  await page.click('[data-mode="all"]');
  await page.click('.tab[data-view="ahead"]');
  assert.match(await page.locator('.thoughts').innerText(), /Thoughts kept for later[\s\S]*Learn to bake/);
  await page.goBack();
  await page.goBack();
  await page.waitForSelector('#home-open');
  assert.equal(await page.locator('.receipt').count(), 0, 'Home is empty again');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Undo on Home puts the thought back as typed and takes its steps away', async () => {
  const api = fakeTodoist();
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Plan it', shape: 'bundle', steps: ['One', 'Two'].map((title) => ({ title, minutes: null, deep: false, day: null })) });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'my own words');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.receipt');
  await settle(page);
  await page.click('[data-act="sort-undo"]');
  await settle(page);
  assert.deepEqual(api.open().map((t) => t.content), ['my own words']);
  assert.ok(api.items.filter((t) => t.checked).every((t) => t.labels.includes('dropped')));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('when Claude is unsure a question pops up, the answer files it, and the next thought is sorted knowing it', async () => {
  const api = fakeTodoist();
  const claude = fakeClaude();
  const question = { ask: 'Which pass?', options: [{ label: 'The gym pass', means: 'For a trip.' }, { label: 'The train pass', means: 'Apply for it.' }] };
  claude.answer = (body, n) => [
    sorted({ title: 'Pass' }, { question }),
    sorted({ title: 'Renew the train pass', side: 'personal' }, { lesson: 'A pass is the train pass.' }),
    sorted({ title: 'Third' }),
  ][n - 1];
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'pass');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('#ask-h');
  assert.equal(await page.locator('#ask-h').innerText(), 'Which pass?');
  assert.deepEqual(await page.locator('.sheet .stack button').allInnerTexts(), ['The gym pass', 'The train pass', 'You decide']);

  // Closing it is allowed. The question stays as one line and does not pop up again by itself.
  await page.keyboard.press('Escape');
  await settle(page);
  assert.equal(await page.locator('.sheet').count(), 0);
  await page.click('[data-act="ask"]');
  await page.click('.sheet .stack button >> nth=1');
  await page.waitForSelector('.receipt');
  await settle(page);
  assert.deepEqual(api.open().map((t) => t.content).sort(), ['* Làm Gì memory', 'Renew the train pass'].sort());
  assert.deepEqual(api.notes.map((n) => n.content), ['Learned: A pass is the train pass.']);

  await page.fill('#dump', 'next one');
  await page.press('#dump', 'Enter');
  await page.waitForFunction(() => /Third/.test(document.querySelector('.receipt')?.innerText || ''));
  assert.ok(asks(claude)[2].body.system.some((b) => b.text.includes('- A pass is the train pass.')));

  // What it learned is on show in the Ledger and can be forgotten.
  await page.click('.home-list');
  await page.click('.tab[data-view="ledger"]');
  assert.match(await page.locator('.lessons').innerText(), /A pass is the train pass\./);
  await page.click('[data-act="forget"]');
  await settle(page);
  assert.equal(await page.locator('.lessons').count(), 0);
  assert.equal(api.notes[0].is_deleted, true);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a question never pops up over words being typed, and a redraw never touches the box', async () => {
  const api = fakeTodoist();
  const claude = fakeClaude();
  claude.delay = 500;
  claude.answer = () => sorted({ title: 'Pass' }, { question: { ask: 'Which?', options: [{ label: 'A', means: '' }, { label: 'B', means: '' }] } });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'pass');
  await page.press('#dump', 'Enter');
  await page.evaluate(() => { document.querySelector('#dump').dataset.same = 'yes'; });
  await page.type('#dump', 'the next thing');
  await page.waitForSelector('[data-act="ask"]');
  await settle(page);
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.equal(await page.inputValue('#dump'), 'the next thing');
  assert.equal(await page.evaluate(() => `${document.activeElement.id} ${document.activeElement.dataset.same}`), 'dump yes', 'the same box, still in use');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Change puts a filed thought right at once, and closing the sheet teaches Claude', async () => {
  const api = fakeTodoist();
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Call Sam', side: 'work' });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'call sam');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.receipt');
  await settle(page);
  await page.click('[data-act="fix"]');
  await page.click('#fix-form label:has([name="side"][value="personal"])');
  await page.click('#fix-form label:has([name="priority"][value="4"])');
  await page.click('#fix-form label:has([name="day"][value="0"])');
  await page.click('.sheet-x');
  assert.match(await page.locator('.receipt').innerText(), /Personal · Do first · today/);
  await settle(page);
  const t = api.items.find((x) => x.content === 'Call Sam');
  assert.deepEqual([t.labels.join(), t.priority, t.due.date], ['personal', 4, day(0)]);
  assert.match(api.notes[api.notes.length - 1].content, /^Learned: “call sam” is personal, not work, and ranks as "Do first"/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('talking on Home carries on through a pause and saves when the person is done', async () => {
  const api = fakeTodoist();
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Heard it' });
  const speech = `${withKey()}
    window.__say = ['call the plumber', 'about the kitchen tap', ''];
    window.SpeechRecognition = window.webkitSpeechRecognition = class {
      start() {
        setTimeout(() => {
          const words = window.__say.shift();
          if (words === 'BLOCKED') this.onerror({ error: 'not-allowed' });
          else if (words) this.onresult({ results: [[{ transcript: words }]] });
          else this.onerror({ error: 'no-speech' });
          this.onend();
        }, 60);
      }
      stop() {}
      abort() {}
    };`;
  const { ctx, page, errors } = await open(api, { claude, init: speech, view: 'home' });
  await page.click('#dump-talk');
  await page.waitForSelector('.receipt');
  assert.match(asks(claude)[0].body.messages[0].content, /said this out loud[\s\S]*call the plumber about the kitchen tap/);
  assert.equal(asks(claude).length, 1);
  // A phone that will not listen again after a pause: what was said is saved, with no error.
  await page.evaluate(() => { window.__say = ['only this much', 'BLOCKED']; });
  await page.click('#dump-talk');
  await page.waitForFunction(() => document.querySelector('#dump').value === '' && document.querySelector('#dump-talk').getAttribute('aria-pressed') === 'false');
  assert.equal(await page.locator('#dump-error').count(), 0);
  await settle(page);
  assert.match(asks(claude)[1].body.messages[0].content, /only this much/);

  await page.evaluate(() => { window.__say = ['BLOCKED']; });
  await page.click('#dump-talk');
  await page.waitForSelector('#dump-error');
  assert.match(await page.locator('#dump-error').innerText(), /microphone is blocked/);
  assert.equal(await page.locator('#dump-talk').getAttribute('aria-pressed'), 'false');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the first page is one button that says Làm Gì, and a tap or a key opens the box', async () => {
  const api = fakeTodoist();
  const { ctx, page, errors } = await open(api, { view: 'home', start: true });
  assert.equal((await page.locator('body').innerText()).trim(), 'Làm Gì', 'no other words');
  assert.equal(await page.locator('button:visible, a:visible, input:visible, textarea:visible').count(), 1);
  await page.click('#home-open');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'dump', 'ready to type');
  await page.click('.home-list');
  await page.click('.tab[data-view="home"]');
  assert.equal(await page.locator('#home-open').isVisible(), true, 'back to the button');
  await page.keyboard.type('call the bank');
  assert.equal(await page.inputValue('#dump'), 'call the bank', 'no letter is lost');
  await page.fill('#dump', '');
  assert.equal(await page.locator('#dump').isVisible(), true, 'an empty box stays open');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('half a thought is still in the box after the app was closed', async () => {
  const api = fakeTodoist();
  const { ctx, page, errors } = await open(api, { view: 'home' });
  await page.fill('#dump', 'half a thou');
  await page.reload();
  await page.waitForSelector('#dump');
  assert.equal(await page.inputValue('#dump'), 'half a thou');
  await page.press('#dump', 'Enter');
  await settle(page);
  await page.reload();
  await page.click('#home-open');
  assert.equal(await page.inputValue('#dump'), '', 'gone once it is saved');
  assert.deepEqual(api.items.map((t) => t.content), ['half a thou']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('without a key a thought is saved as typed, and connecting Claude from Home sorts it', async () => {
  const api = fakeTodoist();
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Buy a lamp', side: 'personal' });
  const { ctx, page, errors } = await open(api, { claude, view: 'home' });
  await page.fill('#dump', 'lamp');
  await page.press('#dump', 'Enter');
  await settle(page);
  assert.equal(api.items[0].content, 'lamp', 'safe in Todoist already');
  await page.click('[data-act="claude-connect"]');
  await page.fill('#claude-key', claude.key);
  await page.click('#claude-key-form button[type="submit"]');
  await page.waitForSelector('.receipt');
  assert.equal(await page.locator('.sheet').count(), 0);
  await settle(page);
  assert.equal(api.items[0].content, 'Buy a lamp');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('with no connection a thought is kept, survives a reload, and is sorted once back online', async () => {
  const api = fakeTodoist();
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Sorted at last' });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  api.offline = true;
  claude.offline = true;
  await page.fill('#dump', 'an offline thought');
  await page.press('#dump', 'Enter');
  await page.waitForFunction(() => /sorted when you are back online/.test(document.querySelector('#home-after').innerText), null, { timeout: 20000 });
  await page.reload();
  await page.waitForSelector('#home-open');
  api.offline = false;
  claude.offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => !document.querySelector('.home-note'), null, { timeout: 20000 });
  await settle(page);
  assert.deepEqual(api.open().map((t) => t.content), ['Sorted at last']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a thought that is really a change to the list goes to Tell Claude, where nothing changes until it is approved', async () => {
  const api = fakeTodoist();
  const survey = api.add('Fill in the survey', { day: day(0), labels: ['work'] });
  const claude = fakeClaude();
  claude.answer = (body, n) => (n === 1
    ? sorted({ type: 'change', title: 'Mark the survey as done' })
    : { text: 'Finishing it.', calls: [{ name: 'finish_task', input: { task: claude.ref(body, 'Fill in the survey') } }] });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'finished the survey');
  await page.press('#dump', 'Enter');
  await page.click('[data-act="sort-change"]');
  await page.waitForSelector('#claude-apply');
  assert.match(await page.locator('.claude-said').innerText(), /Mark the survey as done/);
  assert.ok(!asks(claude)[1].body.system.some((b) => b.text.includes('finished the survey')), 'the words are not offered as a task to change');
  // Closing without approving changes nothing, and the thought is still there.
  await page.click('.sheet-x');
  await settle(page);
  assert.deepEqual(api.open().map((t) => t.content), ['Fill in the survey', 'finished the survey']);
  await page.click('[data-act="sort-change"]');
  await page.waitForSelector('#claude-apply');
  assert.equal(survey.checked, false);
  await page.click('#claude-apply');
  await settle(page);
  assert.equal(survey.checked, true);
  assert.deepEqual(api.open(), [], 'the note about it is gone too');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a change said on a list screen is waiting on Home, one button for each', async () => {
  const api = fakeTodoist();
  const survey = api.add('Fill in the survey', { day: day(0), labels: ['work'] });
  api.add('See the dentist', { day: day(0), labels: ['personal'] });
  const claude = fakeClaude();
  claude.answer = (body, n) => (n === 1
    ? sorted([{ type: 'change', title: 'Mark the survey as done' }, { type: 'change', title: 'Move the dentist to Friday' }])
    : { text: 'Finishing it.', calls: [{ name: 'finish_task', input: { task: claude.ref(body, 'Fill in the survey') } }] });
  const { ctx, page, errors } = await open(api, { claude, init: withKey() });
  await page.fill('#capture', 'finished the survey, dentist to friday');
  await page.press('#capture', 'Enter');
  await page.waitForFunction(() => /Open Home to see it/.test(document.querySelector('#toast').innerText));
  await page.click('.tab[data-view="home"]');
  assert.equal(await page.locator('[data-act="sort-change"]').count(), 2);
  await page.click('[data-act="sort-change"] >> nth=0');
  await page.click('#claude-apply');
  await settle(page);
  assert.equal(survey.checked, true);
  assert.equal(await page.locator('[data-act="sort-change"]').count(), 1, 'the second one still waits');
  assert.match(await page.locator('#home-after').innerText(), /Move the dentist to Friday/);
  await page.click('[data-act="sort-ignore"]');
  await settle(page);
  assert.deepEqual(api.open().map((t) => t.content), ['See the dentist']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('typing takes over from talking, and half-typed words survive a visit to Home', async () => {
  const api = fakeTodoist();
  const speech = `
    window.SpeechRecognition = window.webkitSpeechRecognition = class {
      start() { window.__rec = this; setTimeout(() => this.onresult({ results: [[{ transcript: 'call lamb' }]] }), 30); }
      stop() {}
      abort() {}
    };`;
  const { ctx, page, errors } = await open(api, { init: speech, view: 'home' });
  await page.click('#dump-talk');
  await page.waitForFunction(() => document.querySelector('#dump').value === 'call lamb');
  await page.fill('#dump', 'call Lan about the invoice');
  await page.evaluate(() => window.__rec.onresult({ results: [[{ transcript: 'call lamb tonight' }]] }));
  assert.equal(await page.inputValue('#dump'), 'call Lan about the invoice');
  assert.equal(await page.locator('#dump-talk').getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('.home-row .primary').isVisible(), true);

  await page.click('.home-list');
  await page.fill('#capture', 'half a thought');
  await page.click('.tab[data-view="home"]');
  await page.click('.home-list');
  assert.equal(await page.inputValue('#capture'), 'half a thought');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a second window open on the same device does not file a thought again', async () => {
  const api = fakeTodoist();
  const claude = fakeClaude();
  claude.delay = 900;
  claude.answer = () => sorted([{ title: 'Buy soap' }, { title: 'Call Dan' }]);
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'soap, dan');
  await page.press('#dump', 'Enter');
  const second = await ctx.newPage();
  await second.goto(base);
  await second.waitForSelector('#home-open');
  await page.waitForSelector('.receipt');
  await settle(page);
  await second.waitForTimeout(1200);
  assert.equal(asks(claude).length, 1);
  assert.deepEqual(api.open().map((t) => t.content), ['Buy soap', 'Call Dan']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a thought comes back on its day, one at a time, to become a task, wait longer or go', async () => {
  const api = fakeTodoist();
  const a = api.add('Write a book', { day: day(0), labels: ['personal', 'thought'] });
  const b = api.add('Learn the cello', { day: day(-1), labels: ['personal', 'thought'] });
  const c = api.add('Paint the door', { day: day(-2), labels: ['personal', 'thought'] });
  const { ctx, page, errors } = await open(api);
  assert.equal(await page.locator('.hero').filter({ hasText: /book|cello|door/ }).count(), 0, 'a thought is not a task for now');
  await page.click('[data-kind="thoughts"]');
  await page.waitForTimeout(400); // a tap that lands the moment the page opens is ignored on purpose
  for (const what of ['task', 'month', 'drop']) {
    await page.click(`[data-act="sweep-do"][data-do="${what}"]`);
    await page.waitForTimeout(350);
  }
  await settle(page);
  const made = [a, b, c].filter((t) => !t.checked && !t.labels.includes('thought'));
  const kept = [a, b, c].filter((t) => !t.checked && t.labels.includes('thought'));
  assert.deepEqual(made.map((t) => t.due.date), [day(0)]);
  assert.deepEqual(kept.map((t) => t.due.date), [day(30)]);
  assert.equal([a, b, c].filter((t) => t.checked && t.labels.includes('dropped')).length, 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

for (const width of [320, 390, 1280]) {
  test(`Home fits a ${width}px screen: nothing scrolls sideways and every button can be tapped`, async () => {
    const api = fakeTodoist();
    const claude = fakeClaude();
    claude.answer = (body, n) => (n === 1 ? sorted({ title: 'A rather long title for one small thing that has to wrap onto lines', why: 'A reason.' }) : sorted({ title: 'X' }, { question: { ask: 'Which one do you mean by that?', options: [{ label: 'The first of the two', means: '' }, { label: 'The second', means: '' }] } }));
    const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home', width });
    const check = async (where) => {
      const r = await page.evaluate(() => {
        const small = [...document.querySelectorAll('.home button, .sheet button, .sheet label')].filter((b) => b.offsetParent && b.getBoundingClientRect().height < 24).map((b) => b.innerText);
        return { wide: document.documentElement.scrollWidth - document.documentElement.clientWidth, small };
      });
      assert.deepEqual(r, { wide: 0, small: [] }, where);
    };
    await check('empty');
    await page.click('.home-list');
    await page.click('.tab[data-view="home"]');
    await check('button');
    await page.click('#home-open');
    await page.fill('#dump', 'averyveryveryveryveryveryveryveryverylongwordwithoutanyspaces and more');
    await check('typing');
    await page.press('#dump', 'Enter');
    await page.waitForSelector('.receipt');
    await check('filed');
    await page.click('[data-act="fix"]');
    await check('change');
    await page.click('.sheet-x');
    await page.fill('#dump', 'x');
    await page.press('#dump', 'Enter');
    await page.waitForSelector('#ask-h');
    await check('question');
    await page.keyboard.press('Escape');
    await page.click('.home-list');
    await page.waitForSelector('.tabs');
    await check('lists');
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}
