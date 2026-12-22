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
  browser = await chromium.launch();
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
  const api = { items, requests: [], offline: false, loseNextReply: false, refuse: null, hideFromQuick: new Set(), token: 'good-token' };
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
              const t = api.add(cmd.args.content, { labels: cmd.args.labels, day: cmd.args.due ? cmd.args.due.date : undefined });
              t.added_at = new Date().toISOString();
              api.tempMap = { ...(api.tempMap || {}), [cmd.temp_id]: t.id };
            } else if (cmd.type === 'item_update') {
              const t = items.find((x) => x.id === cmd.args.id);
              if (t) {
                const { id, ...changes } = cmd.args;
                if (changes.due) changes.due = { string: '', is_recurring: false, lang: 'en', ...changes.due };
                Object.assign(t, changes);
                stamp(t);
              }
            }
          }
          if (cmd.temp_id && api.tempMap && api.tempMap[cmd.temp_id]) out.temp_id_mapping[cmd.temp_id] = api.tempMap[cmd.temp_id];
          out.sync_status[cmd.uuid] = 'ok';
        }
        return json(200, out);
      }
      const full = body.sync_token === '*';
      const since = full ? 0 : Number(body.sync_token);
      const changed = full ? api.open() : items.filter((t) => t._v > since && !api.hideFromQuick.has(t.id));
      return json(200, { full_sync: full, sync_token: String(version), items: changed.map(clean), notes: [] });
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

async function open(api, { signIn = true, gh = null, claude = null, init = null, width = 390 } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height: 844 } });
  await ctx.route('https://api.todoist.com/**', api.handle);
  if (gh) await ctx.route('https://api.github.com/**', gh.handle);
  if (claude) await ctx.route('https://api.anthropic.com/**', claude.handle);
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base);
  if (signIn) {
    await page.fill('#token', api.token);
    await page.click('#signin-form button[type="submit"]');
    await page.waitForSelector('.tabs');
    await page.click('[data-mode="all"]');
  }
  return { ctx, page, errors };
}

const settle = (page) => page.waitForTimeout(700);
const pill = (page) => page.locator('.pill').innerText();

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
  await page.click('[data-do="tomorrow"]');
  await page.click('[data-do="week"]');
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
  assert.match(await page.locator('.over-title').innerText(), /One/);
  await page.click('[data-do="done"]');
  await page.click('[data-do="tomorrow"]');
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
  await page.goto(base);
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
  await page.goto(base);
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
