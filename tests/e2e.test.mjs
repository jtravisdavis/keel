// End-to-end checks in a real browser, against a stand-in for GitHub, where the task sheet lives.
// They prove the promise the app makes: nothing typed or changed here is lost.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { fakeGitHub, fakeTodoist } from './fake-github.mjs';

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
  // (one sent with keepalive while a page reloads can) must fail here, never arrive at a real service.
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
  const [y, m, d] = date.slice(0, 10).split('-').map(Number);
  const last = new Date(y, m + 1, 0).getDate();
  const next = new Date(y, m, Math.min(d, last));
  return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`;
};

const CORS = {
  'access-control-allow-origin': '*',
  // The only headers GitHub lets a web page send that this app uses.
  'access-control-allow-headers': 'Authorization, Content-Type, If-Match, If-None-Match, X-Requested-With, X-GitHub-Api-Version, Accept',
  'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE',
  'access-control-expose-headers': 'ETag',
};

// The stand-in GitHub, wired to the browser. A task that was added can be looked at as it is in the sheet right now.
function fakeSheet(options) {
  const api = fakeGitHub(options);
  const { add } = api;
  api.lag = 0; // a slow connection: how long each read takes
  api.add = (content, o) => {
    const { id } = add(content, o);
    return new Proxy({}, { get: (_, key) => (key === 'id' ? id : (api.rows().get(id) || {})[key]) });
  };
  api.settings = () => JSON.parse(api.files.get('settings.json').text);
  api.route = async (route) => {
    const req = route.request();
    if (api.offline) return route.abort('internetdisconnected');
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    if (api.lag && req.method() === 'GET') await new Promise((done) => setTimeout(done, api.lag));
    const h = req.headers();
    const url = new URL(req.url());
    const answer = await api.handle({ method: req.method(), path: url.pathname, query: url.search, auth: h.authorization, etag: h['if-none-match'], body: req.postData() ? JSON.parse(req.postData()) : null });
    if (!answer) return route.abort('connectionreset');
    return route.fulfill({ status: answer.status, headers: { ...CORS, ...answer.headers, 'content-type': 'application/json' }, body: answer.data ? JSON.stringify(answer.data) : '' });
  };
  return api;
}

// The Todoist account of before. It fails the test when the app tries to change anything there.
function todoistRoute(td) {
  return async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const answer = td.handle({ path: new URL(req.url()).pathname, auth: req.headers().authorization, body: JSON.parse(req.postData()) });
    if (!answer) return route.abort('internetdisconnected');
    return route.fulfill({ status: answer.status, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(answer.data) });
  };
}

const traffic = new WeakMap();

async function open(api, { signIn = true, todoist = null, claude = null, init = null, width = 390, height = 844, view = 'now', all = true, touch = false, mode = null } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, ...(touch ? { isMobile: true, hasTouch: true } : {}) });
  await ctx.route('https://api.github.com/**', api.route);
  if (todoist) await ctx.route('https://api.todoist.com/**', todoistRoute(todoist));
  if (claude) await ctx.route('https://api.anthropic.com/**', claude.handle);
  if (init) await ctx.addInitScript(init);
  // Which side shows would otherwise depend on the hour the tests run.
  if (mode) await ctx.addInitScript(`localStorage.getItem('keel.mode') || localStorage.setItem('keel.mode', JSON.stringify({ mode: '${mode}', until: '2099-01-01' }))`);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Count the requests that are on their way, so settle() can wait for them.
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
    if (view === 'home') {
      await page.waitForSelector('#dump');
    } else {
      await page.waitForSelector('.tabs');
      if (!mode) await page.click('[data-mode="all"]');
      // Now shows one thing. Tests about the lists open the rest of today first.
      if (all && await page.locator('[data-act="all"][aria-expanded="false"]').count()) await showAll(page);
    }
  }
  return { ctx, page, errors };
}

// Now shows one thing; this shows all of today in its place.
const showAll = async (page) => {
  await page.click('[data-act="all"][aria-expanded="false"]');
  await page.waitForTimeout(420); // a tap right after the switch is taken for the second half of a double tap
};
// Finishing a task in a list: open its options, then Done. The first row on Now has its Done in the row.
const doneButton = async (page, id) => {
  const done = `.task [data-act="done"][data-id="${id}"]`;
  if (!(await page.locator(done).count())) await page.click(`[data-row="${id}"] .opens`);
  return done;
};
const finish = async (page, id) => page.click(await doneButton(page, id));
// Put away and opened again. `minutes` is how long it was away.
const flip = (page, to, minutes = 0) => page.evaluate(([state, m]) => {
  const real = Date.now;
  if (m) Date.now = () => real() + m * 60000;
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
  Date.now = real;
}, [to, minutes]);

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
const waiting = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('keel.outbox.v2') || '[]').length);
const tokenOn = (page) => page.evaluate(() => (JSON.parse(localStorage.getItem('keel.gh.v1')) || {}).token);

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
  const api = fakeSheet();
  api.add('Reply to Dana', { day: day(0), labels: ['work'] });
  api.add('Pay rent', { day: day(0), labels: ['personal'] });
  api.add('Carried task', { day: day(-3), labels: ['work'] });
  const parent = api.add('Birthday', { day: day(20), labels: ['personal'] });
  api.add('Gift idea', { parent: parent.id });
  api.add('Loose note');
  api.add('Waiting on Lena', { day: day(2), labels: ['work', 'waiting'] });
  const { ctx, page, errors } = await open(api);
  assert.ok(api.requests.length && api.requests.every((r) => r.auth === 'Bearer github_pat_good'));
  assert.equal(api.writes().length, 0, 'looking at the list writes nothing');
  assert.match(await pill(page), /All 7 in place/);
  await page.click('.tab[data-view="ledger"]');
  assert.equal(await page.locator('.statement .big').innerText(), '7');
  const cells = await page.locator('.sums td').allInnerTexts();
  assert.deepEqual(cells, ['3', '1', '2', '1', '7'], 'due now, waiting, ahead, no date, total');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a wrong token is refused with a plain message and nothing is stored', async () => {
  const api = fakeSheet();
  const { ctx, page } = await open(api, { signIn: false });
  await page.fill('#token', 'wrong');
  await page.click('#signin-form button[type="submit"]');
  await page.waitForSelector('.warn-text');
  assert.match(await page.locator('.warn-text').innerText(), /did not accept that token/);
  assert.equal(await tokenOn(page), undefined);
  await ctx.close();
});

test('finishing a task closes it in the sheet once, and Undo brings it back', async () => {
  const api = fakeSheet();
  const t = api.add('Reply to Dana', { day: day(0), labels: ['work'] });
  api.add('Second task', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click(`[data-row="${t.id}"] .lead-actions [data-act="done"]`);
  await settle(page);
  assert.equal(api.writes().length, 1);
  assert.equal(t.checked, true);
  assert.match(await pill(page), /All 1 in place/);
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(t.checked, false);
  assert.match(await pill(page), /All 2 in place/);
  await ctx.close();
});

test('a captured task reaches the sheet with a side and a date, and survives a reload', async () => {
  const api = fakeSheet();
  api.add('Existing', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click('[data-mode="personal"]');
  await page.fill('#capture', 'Pickup laundry');
  await page.press('#capture', 'Enter');
  await settle(page);
  const added = api.items.find((t) => t.content === 'Pickup laundry');
  assert.ok(added, 'the sheet has the task');
  assert.deepEqual(added.labels, ['personal']);
  assert.equal(added.due.date, day(0), 'it always gets a date so it comes back');
  await page.reload();
  await page.waitForSelector('.tabs');
  await showAll(page);
  assert.equal(await page.locator('.title', { hasText: 'Pickup laundry' }).count(), 1);
  assert.equal(api.items.filter((t) => t.content === 'Pickup laundry').length, 1, 'no duplicate');
  await ctx.close();
});

test('offline: changes wait on the device, survive a reload, then send exactly once', async () => {
  const api = fakeSheet();
  const first = api.add('Finish me offline', { day: day(0), labels: ['work'] });
  api.add('Stay', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  api.offline = true;
  await page.fill('#capture', 'Thought while offline');
  await page.press('#capture', 'Enter');
  await finish(page, first.id);
  await settle(page);
  assert.match(await pill(page), /Offline\. 2 changes saved here/);
  assert.equal(await page.locator('.title', { hasText: 'Thought while offline' }).count(), 1, 'shown at once');

  await page.reload();
  await page.waitForSelector('.tabs');
  await showAll(page);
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
  assert.equal(await waiting(page), 0);
  await ctx.close();
});

test('a token that may read but not write is reported, and the change waits here', async () => {
  const api = fakeSheet();
  api.add('Existing', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  api.readOnly = true;
  await page.fill('#capture', 'Not written yet');
  await page.press('#capture', 'Enter');
  await settle(page);
  assert.match(await pill(page), /GitHub token stopped working/);
  await page.click('.pill');
  assert.match(await page.locator('.trouble').innerText(), /1 change made here is saved[\s\S]*may not change this repository/);
  api.readOnly = false; // the token was given write access on GitHub, so the same one works now
  await page.fill('#rekey-form input[name="token"]', api.token);
  await page.press('#rekey-form input[name="token"]', 'Enter');
  await page.waitForSelector('.trouble', { state: 'detached' });
  assert.equal(api.items.filter((t) => t.content === 'Not written yet').length, 1);
  assert.match(await pill(page), /All 2 in place/);
  await ctx.close();
});

test('"Check again now" reads the sheet afresh and says what it holds', async () => {
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click('.pill');
  assert.match(await page.locator('.ledger-top').innerText(), /Sheet checked just now: 1 open there/);
  api.add('Typed into the sheet by hand', { day: day(0), labels: ['work'] });
  await page.click('[data-act="recount"]');
  await settle(page);
  assert.match(await page.locator('#toast').innerText(), /Checked\./);
  assert.match(await page.locator('.ledger-top').innerText(), /2 open there/);
  assert.match(await pill(page), /All 2 in place/);
  await ctx.close();
});

test('a repeating task is never finished twice when the answer is lost', async () => {
  const api = fakeSheet();
  const rent = api.add('Pay rent', { day: day(0), labels: ['personal'], every: 'every month' });
  api.add('Other', { day: day(0), labels: ['personal'] });
  const { ctx, page } = await open(api);
  await settle(page);
  api.loseNextReply = true;
  await finish(page, rent.id);
  await settle(page);
  const once = rent.due.date;
  assert.equal(once, nextMonth(day(0)), 'the change arrived, only its answer was lost');
  assert.match(await pill(page), /Offline\. 1 change saved here/);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await settle(page);
  assert.equal(rent.due.date, once, 'the retry did not move it a second month');
  assert.equal(await waiting(page), 0);
  await page.click('.tab[data-view="ahead"]');
  assert.equal(await page.locator('.title', { hasText: 'Pay rent' }).count(), 1, 'it shows again on its next date');
  await ctx.close();
});

test('a double tap on Done finishes a repeating task once, and Undo still works', async () => {
  const api = fakeSheet();
  const rent = api.add('Pay rent', { day: day(0), labels: ['personal'], every: 'every month' });
  api.add('Other', { day: day(0), labels: ['personal'] });
  const { ctx, page } = await open(api);
  await page.dblclick(await doneButton(page, rent.id));
  await settle(page);
  assert.equal(api.writes().length, 1, 'one tap counted');
  assert.equal(rent.due.date, nextMonth(day(0)), 'it moved one month, not two');
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(rent.due.date, day(0), 'Undo puts it back on today');
  await ctx.close();
});

test('a double tap on Drop drops it once, and Undo still works', async () => {
  const api = fakeSheet();
  const t = api.add('Maybe someday', { day: day(0), labels: ['work'] });
  api.add('Other', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click(`[data-row="${t.id}"] [data-act="toggle"]`);
  await page.dblclick(`[data-row="${t.id}"] .detail [data-act="drop"]`);
  await settle(page);
  assert.equal(api.writes().length, 1, 'one new version of the sheet');
  assert.equal(t.checked, true);
  assert.equal(t.labels.includes('dropped'), true);
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(t.checked, false);
  assert.equal(t.labels.includes('dropped'), false);
  await ctx.close();
});

test('a task typed while a recount is running stays on the screen and reaches the sheet', async () => {
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click('.pill');
  api.lag = 1200;
  await page.click('[data-act="recount"]');
  await page.click('.tab[data-view="now"]');
  await page.fill('#capture', 'Typed during the recount');
  await page.press('#capture', 'Enter');
  assert.equal(await page.locator('.title', { hasText: 'Typed during the recount' }).count(), 1, 'shown at once');
  assert.equal(api.items.some((t) => t.content === 'Typed during the recount'), false, 'the recount is still running');
  api.lag = 0;
  await page.waitForTimeout(2200);
  assert.equal(await page.locator('.title', { hasText: 'Typed during the recount' }).count(), 1, 'still shown after the recount');
  assert.equal(api.items.filter((t) => t.content === 'Typed during the recount').length, 1, 'sent without waiting for another visit');
  assert.match(await pill(page), /All 2 in place/);
  assert.equal(await waiting(page), 0);
  await ctx.close();
});

test('a sync that fails shows a warning, never "all in place"', async () => {
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  assert.match(await pill(page), /All 1 in place/);
  api.fail = 400;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await settle(page);
  assert.match(await pill(page), /Sync problem\. Showing your saved copy/);
  assert.equal(await page.locator('.title', { hasText: 'Known' }).count(), 1, 'the saved copy is still there');
  // Opened again while the first sync is still on its way: the warning is there from the start.
  api.lag = 1500;
  await page.reload();
  await page.waitForSelector('.tabs');
  assert.match(await pill(page), /Sync problem/, 'no "all in place" after a reload');
  api.lag = 0;
  await page.waitForTimeout(1900);
  assert.match(await pill(page), /Sync problem/);

  await page.click('.pill');
  assert.match(await page.locator('.trouble').innerText(), /Sync problem/);
  assert.match(await page.locator('#trouble-detail').innerText(), /400/);
  await page.click('[data-act="sync-retry"]');
  await settle(page);
  assert.match(await page.locator('#toast').innerText(), /Still not syncing/, 'a retry that fails says so');
  api.fail = 0;
  await page.click('[data-act="sync-retry"]');
  await settle(page);
  assert.match(await pill(page), /All 1 in place/);
  assert.equal(await page.locator('.trouble').count(), 0);
  await ctx.close();
});

test('a key that stops working is replaced without losing what was waiting', async () => {
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  api.token = 'new-token'; // the old key was revoked
  await page.fill('#capture', 'Typed with a dead key');
  await page.press('#capture', 'Enter');
  await settle(page);
  assert.match(await pill(page), /GitHub token stopped working/);
  await page.click('.pill');
  assert.match(await page.locator('.trouble').innerText(), /1 change made here is saved/);

  await page.fill('#rekey-form input[name="token"]', 'wrong');
  await page.click('#rekey-form button[type="submit"]');
  await page.waitForSelector('#rekey-error');
  assert.match(await page.locator('#rekey-error').innerText(), /did not accept that token.*The token was not changed/);
  assert.equal(await waiting(page), 1, 'a wrong token costs nothing');

  await page.fill('#rekey-form input[name="token"]', 'new-token');
  api.lag = 600; // a slow connection, so the check takes a moment
  await page.click('#rekey-form button[type="submit"]');
  await page.waitForTimeout(250);
  assert.match(await page.locator('#rekey-form button[type="submit"]').innerText(), /Checking/, 'the form shows that a check is running');
  assert.equal(await page.locator('#rekey-form button[type="submit"]').isDisabled(), true);
  api.lag = 0;
  await page.waitForTimeout(1500);
  assert.match(await pill(page), /All 2 in place/);
  assert.equal(await page.locator('.trouble').count(), 0);
  assert.equal(api.items.filter((t) => t.content === 'Typed with a dead key').length, 1, 'sent with the new key');
  assert.equal(await tokenOn(page), 'new-token');
  assert.equal(await waiting(page), 0);
  await ctx.close();
});

test('moving a repeating task keeps it repeating', async () => {
  const api = fakeSheet();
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

test('waiting, deep work and work or personal are saved with the task', async () => {
  const api = fakeSheet();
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

test('a day the app picked cannot be carried: only their own day, a time or a repeat can', async () => {
  const api = fakeSheet();
  api.add('Picked A', { day: day(-5), labels: ['work'] });
  api.add('Picked B', { day: day(-4), labels: ['work'] });
  api.add('Picked C', { day: day(-3), labels: ['work'] });
  const { ctx, page, errors } = await open(api);
  const said = async () => page.locator('body').innerText();
  assert.equal(await page.locator('[data-act="sweep"][data-kind="carried"]').count(), 0, 'no line asks to sort them');
  let text = await said();
  assert.doesNotMatch(text, /Carried|carried over|passed (its|their) date|Due (last|yesterday)/i, 'nothing on Now speaks of a day that has gone');
  assert.match(text, /Picked A/, 'and each is still there to be done');
  assert.match(text, /Any time/);
  await page.click('.tab[data-view="ledger"]');
  await settle(page);
  text = await said();
  assert.doesNotMatch(text, /Carried|carried over|passed (its|their) date|last (Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|yesterday/i, 'nor does the Ledger, in any of its lines');
  assert.match(await page.locator('[data-row]').filter({ hasText: 'Picked A' }).first().innerText(), /Any time/);
  assert.match(await page.locator('.statement .big').innerText(), /^3$/, 'all three are counted');
  // Back after four days: the summary of what moved does not count them either.
  await ctx.addInitScript(() => localStorage.setItem('keel.lastOpen', new Date(Date.now() - 4 * 86400000).toISOString()));
  await page.reload();
  await page.click('.home-list');
  await page.waitForSelector('.tabs');
  await settle(page);
  assert.doesNotMatch(await said(), /passed (its|their) date|carried over/i);
  assert.equal(await page.locator('[data-act="away"]').count(), 0, 'with nothing to report, no "Away" line offers to show what moved');
  assert.deepEqual(errors, []);
  await ctx.close();

  // "Today", tapped on a task whose day the app picked, makes that day their own.
  const pick = fakeSheet();
  const p1 = pick.add('Picked D', { day: day(-2), labels: ['work'] });
  pick.add('Other', { day: day(0), labels: ['work'] });
  pick.add('Third', { day: day(0), labels: ['work'] });
  pick.add('Fourth', { day: day(0), labels: ['work'] });
  const third = await open(pick);
  if (!(await third.page.locator(`[data-row="${p1.id}"] .title`).count())) await third.page.click('[data-act="rest"]');
  await third.page.click(`[data-row="${p1.id}"] .title`);
  await third.page.click(`[data-row="${p1.id}"] .detail [data-act="move"][data-days="0"]`);
  await settle(third.page);
  assert.equal(p1.due.date, day(0));
  assert.equal(pick.rows().get(p1.id).fixed, true, 'a day they picked is kept as their own');
  // "Waiting on someone": the app picks the day to check, so the day stops being theirs. Undo gives it back.
  await third.page.click(`[data-row="${p1.id}"] .detail [data-act="waiting"]`);
  await settle(third.page);
  assert.deepEqual([p1.due.date, pick.rows().get(p1.id).fixed], [day(3), false], 'a day the app picks is not a day of their own');
  await third.page.click('[data-act="undo"]');
  await settle(third.page);
  assert.deepEqual([p1.due.date, pick.rows().get(p1.id).fixed], [day(0), true], 'Undo puts their day back');
  assert.deepEqual(third.errors, []);
  await third.ctx.close();

  // Their own days, the same three days back: these are carried, as before.
  const own = fakeSheet();
  own.add('Named A', { day: day(-5), labels: ['work'], fixed: true });
  own.add('Timed B', { day: `${day(-4)}T09:00:00`, labels: ['work'] });
  own.add('Repeats C', { day: day(-3), labels: ['work'], every: 'every month' });
  const second = await open(own);
  assert.match(await second.page.locator('[data-act="sweep"][data-kind="carried"]').innerText(), /3 tasks carried over/);
  // And after four days away, the summary of what moved counts exactly these.
  await second.ctx.addInitScript(() => localStorage.setItem('keel.lastOpen', new Date(Date.now() - 4 * 86400000).toISOString()));
  await second.page.reload();
  await second.page.click('.home-list');
  await second.page.waitForSelector('[data-act="away"]');
  await second.page.click('[data-act="away"]');
  assert.match(await second.page.locator('.overlay-inner').innerText(), /3 tasks passed their date/);
  assert.deepEqual(second.errors, []);
  await second.ctx.close();
});

test('a nudge and a thought made a task: the app\'s day is not theirs, "for today" is, and Undo puts both back', async () => {
  const api = fakeSheet();
  const w = api.add('Waiting on Lee for the figures', { day: day(0), labels: ['work', 'waiting'], fixed: true });
  const idea = api.add('Idea: a shelf by the door', { day: day(20), labels: ['personal', 'thought'] });
  const { ctx, page, errors } = await open(api);
  await page.click('.tab[data-view="waiting"]');
  await page.click('[data-act="nudged"]');
  await settle(page);
  assert.deepEqual([w.due.date, api.rows().get(w.id).fixed], [day(3), false], 'the next check is a day the app picked');
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.deepEqual([w.due.date, api.rows().get(w.id).fixed], [day(0), true], 'Undo gives their day back');
  await page.click('.tab[data-view="ahead"]');
  await page.click(`[data-row="${idea.id}"] [data-act="toggle"]`);
  await page.click(`[data-row="${idea.id}"] .detail [data-act="make-task"]`);
  await settle(page);
  assert.deepEqual([idea.due.date, idea.labels.includes('thought'), api.rows().get(idea.id).fixed], [day(0), false, true], '"a task for today" names the day');
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.deepEqual([idea.due.date, idea.labels.includes('thought'), api.rows().get(idea.id).fixed], [day(20), true, false], 'Undo makes it a thought again, with its old day');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the Ledger and search say what a day means: a day to check, a thought, their own day or any time', async () => {
  const api = fakeSheet();
  const at = (n) => `2026-12-0${n}T03:00:00.000Z`;
  const w = api.add('Waiting on Kim for the draft', { day: day(-2), labels: ['work', 'waiting'], updated_at: at(1) });
  const wo = api.add('Waiting on Lee, checked on a day of their own', { day: day(-1), labels: ['work', 'waiting'], fixed: true, updated_at: at(2) });
  const th = api.add('Idea: paint the fence', { day: day(-4), labels: ['personal', 'thought'], updated_at: at(3) });
  const own = api.add('Named for today', { day: day(0), labels: ['work'], fixed: true, updated_at: at(4) });
  const picked = api.add('Picked for today', { day: day(0), labels: ['work'], updated_at: at(5) });
  const wr = api.add('Waiting on Sam, every week', { day: day(-3), labels: ['work', 'waiting'], every: 'every week' });
  const { ctx, page, errors } = await open(api, { view: 'ledger' });
  const oldest = page.locator('section:has(h3:text-is("Longest untouched"))');
  const line = async (t) => (await oldest.locator(`[data-row="${t.id}"] .meta`).innerText()).trim();
  assert.deepEqual([await line(w), await line(wo), await line(th), await line(own), await line(picked)],
    ['Check today', 'Check today', 'A thought to look at again', 'Due today', 'Any time']);
  assert.doesNotMatch(await page.locator('body').innerText(), /Carried|carried over|Comes up today/i, 'nothing that waits is carried, and today is not "coming up"');

  // Search names the day in a few words, the same way.
  const found = page.locator('section:has(h3:text-is("Find anything"))');
  await page.fill('#search', 'Waiting on');
  for (const t of [w, wo, wr]) assert.match(await found.locator(`[data-row="${t.id}"]`).innerText(), /check today/);
  assert.doesNotMatch(await found.innerText(), /any time|yesterday|last (Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day/i);
  await page.fill('#search', 'paint the fence');
  assert.match(await found.locator(`[data-row="${th.id}"]`).innerText(), /to look at again/);
  await page.fill('#search', 'for today');
  assert.match(await found.locator(`[data-row="${own.id}"]`).innerText(), /today/);
  assert.match(await found.locator(`[data-row="${picked.id}"]`).innerText(), /today/);

  // On Waiting all three are there to be checked today, and Now has nothing carried to sort.
  await page.click('.tab[data-view="waiting"]');
  await settle(page);
  for (const t of [w, wo, wr]) assert.match(await page.locator(`[data-row="${t.id}"]`).first().innerText(), /Check today/);
  assert.doesNotMatch(await page.locator('body').innerText(), /Carried|carried over/i);
  await page.click('.tab[data-view="now"]');
  await settle(page);
  assert.equal(await page.locator('[data-act="sweep"][data-kind="carried"]').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a day to check is never a promise: "Check later" marks nothing, and "Stop waiting" frees a day that has passed', async () => {
  const api = fakeSheet();
  // Titles that do not say "waiting" themselves: the app would take those for waiting by their words alone.
  const later = api.add('Key for the hall, from Lee', { day: day(4), labels: ['work', 'waiting'], fixed: true });
  const gone = api.add('Draft of the report, from Kim', { day: day(-3), labels: ['work', 'waiting'], fixed: true });
  const moved = api.add('Form for the trip, from Sam', { day: day(0), labels: ['personal', 'waiting'], fixed: true });
  const { ctx, page, errors } = await open(api, { view: 'waiting' });
  const fixed = (t) => api.rows().get(t.id).fixed;
  const stop = async (t) => {
    await page.click(`[data-row="${t.id}"] [data-act="toggle"]`);
    await page.click(`[data-row="${t.id}"] .detail [data-act="not-waiting"]`);
    await settle(page);
  };

  // "Check later", Tomorrow: the day to check moves, and it is not a day of their own.
  await page.click(`[data-row="${moved.id}"] [data-act="sheet-later"]`);
  await page.click('.sheet [data-act="move"][data-days="1"]');
  await settle(page);
  assert.deepEqual([moved.due.date, fixed(moved)], [day(1), false], 'a day to check, picked by hand, is not a promise either');
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.deepEqual([moved.due.date, fixed(moved)], [day(0), true], 'Undo puts their day back');

  // "Stop waiting" before the day: nothing about the day changes, so one they named stays theirs.
  await stop(later);
  assert.deepEqual([later.labels.includes('waiting'), later.due.date, fixed(later)], [false, day(4), true]);

  // "Stop waiting" once the day to check has passed: the task comes up today, and nothing is carried.
  await stop(gone);
  assert.deepEqual([gone.labels.includes('waiting'), gone.due.date, fixed(gone)], [false, day(0), false]);
  assert.match(await page.locator('#toast').innerText(), /Not waiting any more\. It comes up today\./);
  await page.click('.tab[data-view="now"]');
  assert.doesNotMatch(await page.locator(`[data-row="${gone.id}"]`).first().innerText(), /Carried|Due /, 'it is on Now, with no late day to its name');
  assert.doesNotMatch(await page.locator('body').innerText(), /Carried|carried over/i);
  assert.equal(await page.locator('[data-act="sweep"][data-kind="carried"]').count(), 0);
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.deepEqual([gone.labels.includes('waiting'), gone.due.date, fixed(gone)], [true, day(-3), true], 'Undo puts the waiting, the day and the mark back');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a day picked by hand is theirs from today on, never a day already gone', async () => {
  const api = fakeSheet();
  const t = api.add('Renew the permit', { day: day(0), labels: ['personal'], fixed: true });
  api.add('Other', { day: day(0), labels: ['personal'] });
  const { ctx, page, errors } = await open(api);
  await page.click(`[data-row="${t.id}"] [data-act="sheet-later"]`);
  await page.fill('#pick-day', day(-2));
  await settle(page);
  assert.deepEqual([t.due.date, api.rows().get(t.id).fixed], [day(-2), false], 'the picker does not offer such a day; if one arrives, it is not marked');
  assert.doesNotMatch(await page.locator('body').innerText(), /Carried|carried over/i);
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.deepEqual([t.due.date, api.rows().get(t.id).fixed], [day(0), true]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('dropping keeps the task in the sheet as dropped, and can be undone', async () => {
  const api = fakeSheet();
  const t = api.add('Maybe never', { day: day(-6), labels: ['work'] });
  api.add('Keep', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click(`[data-row="${t.id}"] [data-act="toggle"]`);
  await page.click(`[data-row="${t.id}"] .detail [data-act="drop"]`);
  await settle(page);
  assert.equal(t.checked, true);
  assert.ok(t.labels.includes('dropped'));
  assert.equal(t.status, 'dropped', 'nothing is ever deleted');
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(t.checked, false);
  assert.equal(t.labels.includes('dropped'), false);
  await ctx.close();
});

test('carried tasks are sorted one at a time and nothing is shown in red', async () => {
  const api = fakeSheet();
  const a = api.add('Old A', { day: day(-5), labels: ['work'], fixed: true });
  const b = api.add('Old B', { day: day(-4), labels: ['work'], fixed: true });
  const c = api.add('Old C', { day: day(-3), labels: ['work'], fixed: true });
  const d = api.add('Old D', { day: day(-2), labels: ['work'], fixed: true });
  const { ctx, page } = await open(api);
  await page.click('[data-act="sweep"][data-kind="carried"]');
  await page.waitForTimeout(400);
  await page.click('[data-do="tomorrow"]');
  await page.waitForTimeout(400);
  await page.click('[data-do="week"]');
  await page.waitForTimeout(400);
  await page.click('[data-do="today"]');
  await page.waitForTimeout(400);
  await page.click('[data-do="waiting"]');
  await settle(page);
  assert.equal(a.due.date, day(1));
  assert.equal(b.due.date, day(7));
  assert.equal(c.due.date, day(0));
  assert.equal(api.rows().get(c.id).fixed, true, 'today, picked by them, is a day of their own');
  assert.deepEqual([d.due.date, d.labels.includes('waiting'), api.rows().get(d.id).fixed], [day(3), true, false], 'the day to check is picked by the app, so it is not their own');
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
  const api = fakeSheet();
  const one = api.add('One', { day: day(0), labels: ['work'], at: { impact: 90 } });
  const two = api.add('Two', { day: day(0), labels: ['work'], at: { impact: 70 } });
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
  const api = fakeSheet();
  api.add('Carried', { day: day(-2), labels: ['work'], fixed: true });
  const { ctx, page } = await open(api);
  // Leaving the page stamps the time, so set the old stamp as the next page starts.
  await ctx.addInitScript(() => localStorage.setItem('keel.lastOpen', new Date(Date.now() - 4 * 86400000).toISOString()));
  await page.reload();
  await page.click('.home-list'); // after days away it opens on Home
  await page.waitForSelector('[data-act="away"]');
  assert.equal(await page.locator('.over-title').count(), 0, 'it waits to be opened');
  await page.click('[data-act="away"]');
  assert.match(await page.locator('.over-title').innerText(), /Nothing was lost/);
  assert.match(await page.locator('.facts').innerText(), /1 task passed its date and moved forward/);
  await ctx.close();
});

test('a Claude session task copies the phrase and opens the thread', async () => {
  const api = fakeSheet();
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
  await ctx.route('https://api.*/**', (route) => {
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

test('settings changed on one device arrive on another, and each key goes only to its own service', async () => {
  const api = fakeSheet();
  const td = fakeTodoist();
  api.add('Something to do', { day: day(0), labels: ['work'] });
  const a = await open(api, { todoist: td, view: 'ledger' });
  await settle(a.page);
  assert.match(await a.page.locator('#sync-line').innerText(), /Settings are saved there too/);
  assert.equal(api.settings().workStart, '08:30', 'the first device creates the file');

  await a.page.fill('#settings-form [name="workStart"]', '07:15');
  await a.page.fill('#settings-form [name="personalWords"]', 'bà ngoại, gym');
  await a.page.click('#settings-form button[type="submit"]');
  await a.page.waitForTimeout(2600);
  assert.equal(api.settings().workStart, '07:15');

  const b = await open(api, { view: 'ledger' });
  await settle(b.page);
  assert.equal(await b.page.inputValue('#settings-form [name="workStart"]'), '07:15', 'signing in is all a new device needs');
  assert.equal(await b.page.inputValue('#settings-form [name="personalWords"]'), 'bà ngoại, gym');
  await b.page.fill('#settings-form [name="workEnd"]', '16:45');
  await b.page.click('#settings-form button[type="submit"]');
  await b.page.waitForTimeout(2600);
  await a.page.click('[data-act="sync-now"]');
  await settle(a.page);
  assert.equal(await a.page.inputValue('#settings-form [name="workEnd"]'), '16:45');
  assert.equal(await a.page.inputValue('#settings-form [name="workStart"]'), '07:15');

  await a.page.reload();
  await a.page.waitForSelector('.tabs');
  await settle(a.page);
  assert.equal(await a.page.inputValue('#settings-form [name="workEnd"]'), '16:45');
  await a.page.click('#todoist-box summary');
  await a.page.fill('#todoist-form input', td.token);
  await a.page.click('#todoist-form button');
  await a.page.waitForSelector('#todoist-box [data-act="todoist-off"]');
  assert.ok(td.requests.length && td.requests.every((r) => r.auth === `Bearer ${td.token}` && !JSON.stringify(r).includes(api.token)), 'the GitHub token never goes to Todoist');
  assert.ok(api.requests.every((r) => r.auth === `Bearer ${api.token}`), 'the Todoist key never goes to GitHub');
  for (const { text } of api.files.values()) assert.ok(!text.includes(api.token) && !text.includes(td.token), 'no key is stored in the repository');
  assert.deepEqual([...a.errors, ...b.errors], []);
  await a.ctx.close();
  await b.ctx.close();
});

test('a settings change made offline uploads when the connection returns', async () => {
  const api = fakeSheet();
  const { ctx, page, errors } = await open(api, { view: 'ledger' });
  await settle(page);
  await ctx.setOffline(true);
  api.offline = true;
  await page.fill('#settings-form [name="workStart"]', '06:40');
  await page.click('#settings-form button[type="submit"]');
  await page.waitForTimeout(2600);
  assert.equal(api.settings().workStart, '08:30');
  assert.match(await page.locator('#sync-line').innerText(), /waiting to upload/);
  await page.reload().catch(() => {});
  api.offline = false;
  await ctx.setOffline(false);
  await page.goto(`${base}#now`);
  await page.waitForSelector('.tabs');
  await settle(page);
  assert.equal(api.settings().workStart, '06:40');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a public repository is refused with a reason, and disconnecting takes the token off the device', async () => {
  const api = fakeSheet({ isPrivate: false });
  api.add('Stay private', { day: day(0), labels: ['work'] });
  const { ctx, page, errors } = await open(api, { signIn: false });
  const connect = async () => {
    await page.fill('#token', api.token);
    await page.click('#signin-form button[type="submit"]');
  };
  await connect();
  await page.waitForSelector('#signin-error');
  assert.match(await page.locator('#signin-error').innerText(), /public repository/);
  assert.equal(await tokenOn(page), undefined);
  assert.equal(await page.locator('#signin-form button[type="submit"]').innerText(), 'Connect', 'ready for another try');
  api.isPrivate = true;
  await connect();
  await page.waitForSelector('.tabs');
  await settle(page);
  await page.click('.tab[data-view="ledger"]');
  assert.match(await page.locator('.syncbox a').first().getAttribute('href'), /^https:\/\/github\.com\/someone\/lam-gi-data\/blob\/main\/tasks\.csv$/);
  page.once('dialog', (d) => d.accept());
  await page.click('[data-act="signout"]');
  await page.waitForSelector('#signin-form');
  assert.equal(await tokenOn(page), undefined);
  assert.deepEqual(api.open().map((t) => t.content), ['Stay private'], 'the sheet is left alone');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('two windows on one device share what is waiting, and disconnecting one disconnects both', async () => {
  const api = fakeSheet();
  const rent = api.add('Pay rent', { day: day(0), every: 'every full moon', labels: ['personal'] });
  const dana = api.add('Reply to Dana', { day: day(0), labels: ['work'] });
  const { ctx, page, errors } = await open(api);
  const second = await ctx.newPage();
  second.on('pageerror', (e) => errors.push(e.message));
  await second.goto(`${base}#now`);
  await second.getByText('Reply to Dana').first().waitFor();
  await showAll(second);
  api.offline = true;
  await finish(page, dana.id);
  await settle(page);
  await second.getByText('Reply to Dana').first().waitFor({ state: 'detached' });
  assert.equal(await waiting(second), 1);
  await page.close();
  api.offline = false;
  await second.evaluate(() => window.dispatchEvent(new Event('online')));
  await second.waitForTimeout(1500);
  assert.equal(api.find('Reply to Dana').status, 'done', 'the window that stayed sent it');
  assert.equal(await waiting(second), 0);
  // A repeat the app cannot read does not promise a next date.
  await finish(second, rent.id);
  await second.getByText('Give it its next date').waitFor();
  await second.waitForTimeout(1200);

  const third = await ctx.newPage();
  await third.goto(`${base}#ledger`);
  await third.getByText('Disconnect', { exact: false }).first().waitFor();
  third.on('dialog', (d) => d.accept());
  await third.click('[data-act="signout"]');
  await second.waitForSelector('#signin-form');
  assert.equal(await tokenOn(second), undefined);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a token that cannot see the repository is refused on the form, and the waiting change stays on the device', async () => {
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page, errors } = await open(api);
  api.token = 'other-token'; // a working token, but one that was not given this repository
  api.visible = false;
  await page.fill('#capture', 'Private thought');
  await page.press('#capture', 'Enter');
  await settle(page);
  assert.match(await pill(page), /GitHub token stopped working/);
  await page.click('.pill');
  await page.fill('#rekey-form input[name="token"]', 'other-token');
  await page.click('#rekey-form button[type="submit"]');
  await page.waitForSelector('#rekey-error');
  assert.match(await page.locator('#rekey-error').innerText(), /cannot see someone\/lam-gi-data/);
  assert.equal(await tokenOn(page), 'github_pat_good', 'the token on the device is unchanged');
  assert.equal(await waiting(page), 1, 'it is still waiting here');
  assert.equal(await page.locator('.statement .big').innerText(), '2', 'and nothing looks lost');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ---------- moving out of Todoist ----------

// What the version that kept its tasks in Todoist left on a device.
const oldDevice = (key, outbox = []) => `if (!localStorage.getItem('keel.moved.test')) {
  localStorage.setItem('keel.moved.test', '1');
  localStorage.setItem('keel.token', ${JSON.stringify(key)});
  localStorage.setItem('keel.outbox.v1', ${JSON.stringify(JSON.stringify(outbox))});
}`;

test('a device that used Todoist is asked for the GitHub token once, and every open task comes over', async () => {
  const api = fakeSheet();
  const td = fakeTodoist();
  const rent = td.add('Pay rent', { day: day(0), labels: ['personal'], every: 'every month', comment: 'Ask about the deposit' });
  const trip = td.add('Plan the trip', { day: day(4), labels: ['personal'], priority: 3 });
  td.add('Book the train', { parent: trip.id });
  const waitingAdd = { uuid: 'w1', kind: 'add', tempId: 'tmp-1', id: 'tmp-1', createdAt: new Date().toISOString(), label: 'Add "Typed just before the update"', args: { content: 'Typed just before the update', labels: ['work'], due: { date: day(0) } } };
  const { ctx, page, errors } = await open(api, { todoist: td, signIn: false, init: oldDevice(td.token, [waitingAdd]) });
  assert.match(await page.locator('.gate-lede').innerText(), /moving out of Todoist.*1 change still waiting on this device comes along/);
  await page.fill('#token', api.token);
  await page.click('#signin-form button[type="submit"]');
  await page.waitForSelector('.tabs');
  await settle(page);
  assert.match(await pill(page), /All 4 in place/);
  assert.deepEqual(api.open().map((t) => t.content).sort(), ['Book the train', 'Pay rent', 'Plan the trip', 'Typed just before the update']);
  assert.equal(api.find('Pay rent').comments.includes('Ask about the deposit'), true);
  assert.equal(api.find('Book the train').parent_id, api.find('Plan the trip').id);

  // The rent is finished here. The next look at Todoist, where it is still open, must not bring it back.
  await page.click('[data-mode="all"]');
  await showAll(page);
  await finish(page, rent.id);
  await settle(page);
  td.add('Added by a helper', { day: day(0), labels: ['work'], added_at: new Date().toISOString() });
  await page.click('.tab[data-view="ledger"]');
  await page.click('[data-act="recount"]');
  await settle(page);
  assert.equal(api.find('Pay rent').due.date, nextMonth(day(0)));
  assert.equal(api.items.filter((t) => t.content === 'Added by a helper').length, 1, 'a new task that still lands in Todoist comes over');
  assert.equal(api.open().length, 5);

  page.once('dialog', (d) => d.accept());
  await page.click('[data-act="todoist-off"]');
  await settle(page);
  const looks = td.requests.length;
  await page.click('[data-act="recount"]');
  await settle(page);
  assert.equal(td.requests.length, looks, 'Todoist is left alone after that');
  assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes(td.token), 'and its key is off the device');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('when Todoist cannot be read the app says the tasks are not copied yet, and a new key copies them', async () => {
  const api = fakeSheet();
  const td = fakeTodoist();
  td.add('Still in Todoist', { day: day(0), labels: ['work'] });
  const { ctx, page, errors } = await open(api, { todoist: td, signIn: false, init: oldDevice('a dead key'.replace(/ /g, '-')) });
  await page.fill('#token', api.token);
  await page.click('#signin-form button[type="submit"]');
  await page.waitForSelector('.tabs');
  await settle(page);
  assert.doesNotMatch(await pill(page), /in place/, 'an empty list is not called complete');
  await page.click('.pill');
  assert.match(await page.locator('.trouble').innerText(), /not copied yet[\s\S]*safe in Todoist/);
  assert.match(await page.locator('.statement').innerText(), /have not been loaded yet/);
  await page.fill('.trouble #todoist-form input', td.token);
  await page.click('.trouble #todoist-form button');
  await page.waitForSelector('.trouble', { state: 'detached' });
  await settle(page);
  assert.match(await pill(page), /All 1 in place/);
  assert.deepEqual(api.open().map((t) => t.content), ['Still in Todoist']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a double tap on "Done, next" in a burst finishes one task, not two', async () => {
  const api = fakeSheet();
  const one = api.add('One', { day: day(0), labels: ['work'], at: { impact: 90 } });
  const two = api.add('Two', { day: day(0), labels: ['work'], at: { impact: 70 }, every: 'every month' });
  api.add('Three', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click('[data-act="burst"]');
  await page.waitForTimeout(400);
  await page.dblclick('[data-act="burst-do"][data-do="done"]');
  await settle(page);
  assert.equal(api.writes().length, 1, 'one tap counted');
  assert.equal(one.checked, true);
  assert.equal(two.due.date, day(0), 'the next task was not finished by the second tap');
  assert.match(await page.locator('.over-title').innerText(), /Two/);
  await ctx.close();
});

test('a double tap on "Drop it" in a sweep drops one task, not two', async () => {
  const api = fakeSheet();
  const a = api.add('Old A', { day: day(-5), labels: ['work'], fixed: true });
  const b = api.add('Old B', { day: day(-4), labels: ['work'], fixed: true });
  api.add('Old C', { day: day(-3), labels: ['work'], fixed: true });
  const { ctx, page } = await open(api);
  await page.click('[data-act="sweep"][data-kind="carried"]');
  await page.waitForTimeout(400);
  const first = await page.locator('.over-title').innerText();
  await page.dblclick('[data-act="sweep-do"][data-do="drop"]');
  await settle(page);
  assert.equal(api.writes().length, 1, 'one task dropped');
  assert.equal([a, b].filter((t) => t.checked).length, 1);
  assert.notEqual(await page.locator('.over-title').innerText(), first, 'and the sweep moved on by one');
  await ctx.close();
});

test('welcome back waits for a sync that worked before it says nothing was lost', async () => {
  const api = fakeSheet();
  api.add('Carried', { day: day(-2), labels: ['work'], fixed: true });
  const { ctx, page } = await open(api);
  await ctx.addInitScript(() => localStorage.setItem('keel.lastOpen', new Date(Date.now() - 4 * 86400000).toISOString()));
  // While away two tasks were added on the phone. Then the first sync back fails.
  api.add('New while away', { day: day(-1), labels: ['work'] });
  api.add('Also new', { day: day(0), labels: ['work'] });
  api.fail = 400;
  await page.reload();
  await page.click('.home-list');
  await page.waitForSelector('.tabs');
  await settle(page);
  assert.match(await pill(page), /Sync problem/);
  assert.equal(await page.locator('[data-act="away"]').count(), 0, 'no "nothing was lost" over a copy that could not be checked');
  // Leaving the app now must not use up the welcome.
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });
  api.fail = 0;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await welcomed(page);
  assert.match(await page.locator('.overlay-inner').innerText(), /All 3 open tasks are accounted for/);
  await ctx.close();
});

test('a double tap on the button that opens a sweep or a burst changes no task', async () => {
  for (const width of [390, 820, 1280]) {
    const api = fakeSheet();
    api.add('Old A', { day: day(-5), labels: ['work'], fixed: true });
    api.add('Old B', { day: day(-4), labels: ['work'], fixed: true });
    api.add('Old C', { day: day(-3), labels: ['work'], fixed: true });
    api.add('Today D', { day: day(0), labels: ['work'], every: 'every month' });
    const { ctx, page } = await open(api);
    await page.setViewportSize({ width, height: 900 });
    const writes = () => api.writes().length;
    await page.dblclick('[data-act="burst"]');
    await settle(page);
    assert.match(await page.locator('.over-kicker').innerText(), /Burst, task 1 of 4/, `the burst is on its first task (${width} wide)`);
    await page.click('[data-act="burst-close"]');
    await page.dblclick('[data-act="sweep"][data-kind="carried"]');
    await settle(page);
    assert.match(await page.locator('.over-kicker').innerText(), /Carried over, 1 of 3/, `the sweep is on its first task (${width} wide)`);
    assert.equal(writes(), 0, `nothing was changed (${width} wide)`);
    await ctx.close();
  }
});

// ---------- the new-key form and the wording while the sync is in trouble ----------

async function deadKey(api, page) {
  api.token = 'new-token'; // the old token was revoked
  await page.fill('#capture', 'Typed with a dead key');
  await page.press('#capture', 'Enter');
  await settle(page);
  await page.click('.pill');
}

const field = '#rekey-form input[name="token"]';

test('a sync in the background does not wipe a key that is being typed', async () => {
  const api = fakeSheet();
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

test('a new token entered with no connection is not taken, and one taken while GitHub has trouble says the sync is not finished', async () => {
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  await page.fill(field, 'new-token');
  api.offline = true;
  await page.press(field, 'Enter');
  await page.waitForSelector('#rekey-error');
  assert.match(await page.locator('#rekey-error').innerText(), /No connection to GitHub.*The token was not changed/);
  assert.equal(await tokenOn(page), 'github_pat_good');
  api.offline = false;
  api.fail = 400;
  await page.fill(field, 'new-token');
  await page.press(field, 'Enter');
  await page.waitForFunction(() => /New token accepted\. The sync has not finished yet/.test(document.getElementById('toast').innerText));
  assert.equal(await tokenOn(page), 'new-token');
  assert.match(await page.locator('.trouble').innerText(), /Sync problem[\s\S]*1 change made here is saved[\s\S]*\(400\)/);
  api.fail = 0;
  await page.click('[data-act="sync-retry"]');
  await page.waitForSelector('.trouble', { state: 'detached' });
  assert.ok(api.find('Typed with a dead key'));
  await ctx.close();
});

test('while the sync is failing the Ledger speaks of the saved copy, and a recount that fails says so', async () => {
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await page.click('.pill');
  assert.match(await page.locator('.statement').innerText(), /open task in your sheet/);
  api.fail = 400;
  await page.click('[data-act="recount"]');
  await settle(page);
  assert.match(await page.locator('#toast').innerText(), /The sheet could not be checked/);
  assert.match(await page.locator('.statement').innerText(), /open task in the copy saved on this device/);
  assert.doesNotMatch(await page.locator('.statement').innerText(), /in your sheet/);
  await ctx.close();
});

test('a first connection that cannot load the list says nothing has been loaded yet', async () => {
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  api.fail = 400;
  const { ctx, page } = await open(api, { signIn: false });
  await page.fill('#token', api.token);
  await page.click('#signin-form button[type="submit"]');
  await page.waitForSelector('.tabs');
  await page.click('.pill');
  assert.match(await page.locator('.trouble').innerText(), /nothing has been loaded on this device yet/);
  assert.doesNotMatch(await page.locator('.trouble').innerText(), /never/);
  assert.match(await pill(page), /Sync problem\. Nothing loaded yet\./, 'no saved copy is claimed');
  assert.match(await page.locator('.statement').innerText(), /have not been loaded yet/);
  assert.doesNotMatch(await page.locator('.statement').innerText(), /have a place here/);
  await ctx.close();
});

test('the reason for a refused key is taken down while the next key is checked', async () => {
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  await page.fill(field, 'wrong');
  await page.press(field, 'Enter');
  await page.waitForSelector('#rekey-error');
  api.lag = 600; // a slow connection, so the check takes a moment
  await page.fill(field, 'new-token');
  await page.press(field, 'Enter');
  await page.waitForTimeout(250);
  assert.match(await page.locator('#rekey-form button[type="submit"]').innerText(), /Checking/);
  assert.equal(await page.locator('#rekey-error').count(), 0, 'the old reason is not shown beside "Checking…"');
  api.lag = 0;
  await page.waitForSelector('.trouble', { state: 'detached' });
  await ctx.close();
});

test('a new key entered after the connection dropped says the token was not changed, and the reason does not come back later', async () => {
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  await page.click(field);
  await page.keyboard.type('new-token');
  api.offline = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online'))); // a background sync finds the connection gone
  await settle(page);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /The token was not changed/.test(document.getElementById('toast').innerText));
  assert.equal(await page.locator('#rekey-form').count(), 0, 'offline: the box is not shown');
  assert.equal(await tokenOn(page), 'github_pat_good');
  api.offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await settle(page);
  assert.equal(await page.locator('#rekey-form').count(), 1, 'the key is still the dead one, so the box is back');
  assert.equal(await page.locator('#rekey-error').count(), 0, 'without a reason left over from the earlier try');
  await ctx.close();
});

test('a busy GitHub while the new token is checked is not called a lost connection', async () => {
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  await ctx.unroute('https://api.github.com/**');
  await ctx.route('https://api.github.com/**', (route) => (route.request().url().endsWith('/repos/someone/lam-gi-data')
    ? route.fulfill({ status: 503, headers: CORS, body: 'busy' })
    : api.route(route)));
  await page.fill(field, 'new-token');
  await page.press(field, 'Enter');
  await page.waitForSelector('#rekey-error');
  const text = await page.locator('#rekey-error').innerText();
  assert.match(text, /GitHub is busy \(503\).*The token was not changed/);
  assert.doesNotMatch(text, /No connection|online/);
  assert.equal(await tokenOn(page), 'github_pat_good');
  await ctx.close();
});

test('a refused key puts the cursor back in the field and ties the reason to it', async () => {
  const api = fakeSheet();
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
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page, errors } = await open(api);
  assert.match(await pill(page), /All 1 in place/);
  api.lag = 1200; // a sync that is still on its way when the page is reloaded
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForTimeout(200);
  await page.reload();
  await page.waitForSelector('.tabs');
  await page.waitForTimeout(200); // the first sync after the reload is still running
  assert.equal(await page.evaluate(() => navigator.onLine), true);
  assert.doesNotMatch(await pill(page), /Offline/, 'the page going away is not a lost connection');
  assert.notEqual(await page.evaluate(() => (JSON.parse(localStorage.getItem('keel.sheet.v2')).lastEnd || {}).state), 'offline');
  api.lag = 0;
  await page.waitForTimeout(1600);
  assert.match(await pill(page), /All 1 in place/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a double tap on "Start a burst" changes no task at any screen size', async () => {
  const hits = [];
  for (const [width, height] of [[360, 640], [820, 900], [1920, 1080]]) {
    const api = fakeSheet();
    api.add('Old A', { day: day(-5), labels: ['work'] });
    api.add('Today D', { day: day(0), labels: ['work'], every: 'every month' });
    api.add('Today E', { day: day(0), labels: ['work'] });
    const { ctx, page } = await open(api);
    await page.setViewportSize({ width, height });
    await page.dblclick('[data-act="burst"]');
    await settle(page);
    const writes = api.writes().length;
    const kicker = (await page.locator('.over-kicker').count()) ? await page.locator('.over-kicker').innerText() : '(no burst)';
    if (writes || !/task 1 of/.test(kicker)) hits.push(`${width}x${height}: ${writes} writes, ${kicker}`);
    await ctx.close();
  }
  assert.deepEqual(hits, []);
});

// ---------- pieces of the last round that no browser test held in place ----------

// Back after four days, with a first sync that cannot work. Returns once the warning is on the screen.
async function backAfterFourDays(api, breakIt) {
  api.add('Carried', { day: day(-2), labels: ['work'], fixed: true });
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
  await page.click('.home-list');
  await page.waitForSelector('.tabs');
  await settle(page);
  assert.equal(await page.locator('[data-act="away"]').count(), 0, 'no "nothing was lost" over a copy that could not be checked');
  return { ctx, page };
}
const welcomed = async (page, timeout = 6000) => {
  await page.click('.tab[data-view="now"]');
  await page.click('[data-act="away"]', { timeout });
  assert.match(await page.locator('.overlay-inner').innerText(), /Away 4 days/);
};

test('the held welcome back is shown as soon as "Try again" has synced', async () => {
  const api = fakeSheet();
  const { ctx, page } = await backAfterFourDays(api, () => { api.fail = 400; });
  assert.match(await pill(page), /Sync problem/);
  api.fail = 0;
  await page.click('.pill');
  await page.click('[data-act="sync-retry"]');
  await welcomed(page);
  await ctx.close();
});

test('the held welcome back is shown as soon as a new key has synced', async () => {
  const api = fakeSheet();
  const { ctx, page } = await backAfterFourDays(api, () => { api.token = 'new-token'; }); // the key was revoked while away
  assert.match(await pill(page), /GitHub token stopped working/);
  await page.click('.pill');
  await page.fill(field, 'new-token');
  await page.press(field, 'Enter');
  await welcomed(page);
  await ctx.close();
});

test('the held welcome back is shown when the once-a-minute check is the first sync that works', async () => {
  const api = fakeSheet();
  const { ctx, page } = await backAfterFourDays(api, () => { api.fail = 400; });
  assert.match(await pill(page), /Sync problem/);
  api.fail = 0;
  await page.evaluate(() => window.everyMinute.forEach((ring) => ring()));
  await welcomed(page);
  await ctx.close();
});

test('the reason for a refused key is gone when the box comes back after the connection dropped', async () => {
  const api = fakeSheet();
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
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  page.on('dialog', (d) => d.accept());
  api.lag = 900; // the check takes a moment
  await page.fill(field, 'new-token');
  await page.press(field, 'Enter');
  await page.waitForTimeout(200);
  await page.click('[data-act="signout"]');
  await page.waitForSelector('#signin-form');
  api.lag = 0;
  await page.waitForTimeout(1500); // the answer to the check has come back by now
  assert.doesNotMatch(await page.locator('#toast').innerText(), /key/i, 'no word about a key on a device that has none');
  assert.equal(await tokenOn(page), undefined);
  await ctx.close();
});

test('a new token that GitHub takes and then turns away on the next request is not reported as accepted', async () => {
  const api = fakeSheet();
  api.add('Known', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api);
  await deadKey(api, page);
  // GitHub says yes to the check of the new token, and the token is revoked before the next request.
  await ctx.unroute('https://api.github.com/**');
  await ctx.route('https://api.github.com/**', async (route) => {
    const check = route.request().url().endsWith('/repos/someone/lam-gi-data');
    await api.route(route);
    if (check) api.token = 'revoked-meanwhile';
  });
  await page.fill(field, 'new-token');
  await page.press(field, 'Enter');
  await page.waitForSelector('#rekey-error', { timeout: 6000 });
  assert.match(await page.locator('#rekey-error').innerText(), /no longer accepts the access token.*Nothing here is lost/);
  assert.doesNotMatch(await page.locator('#toast').innerText(), /New token accepted/);
  assert.equal(await waiting(page), 1, 'the waiting change is still here');
  await ctx.close();
});

// ---------- Tell Claude ----------

// A stand-in for the Claude API. `answer` gets each request and says what Claude replies.
function fakeClaude() {
  // `placing` holds the quiet requests for a place on the map, apart from what the person asked for.
  const claude = { requests: [], placing: [], places: () => [], key: 'sk-ant-good-key', offline: false, delay: 0, answer: () => ({ text: 'Nothing to change.' }) };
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
    const quiet = body && body.output_config && body.output_config.format && body.output_config.format.schema.properties.places;
    (quiet ? claude.placing : claude.requests).push({ method: req.method(), path: url.pathname, headers, body, raw: req.postData() || '' });
    const json = (status, data) => route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    if (headers.authorization !== `Bearer ${claude.key}` && headers['x-api-key'] !== claude.key) {
      return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
    }
    if (url.pathname.startsWith('/v1/models/')) return json(200, { id: url.pathname.split('/').pop(), type: 'model', display_name: 'Claude Sonnet', created_at: '2026-01-01T00:00:00Z' });
    if (url.pathname !== '/v1/messages') return json(404, { type: 'error', error: { type: 'not_found_error', message: 'not found' } });
    if (claude.delay) await new Promise((r) => setTimeout(r, claude.delay));
    const a = quiet ? { text: JSON.stringify({ places: claude.places(body) }) } : claude.answer(body, claude.requests.filter((r) => r.path === '/v1/messages').length);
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

const KEEP = { title: null, day: null, own_day: false, time: null, repeat: null, side: null, waiting: null, deep: null, minutes: null, deadline: null, note: null, impact: null, urgent: null, step: '', bundle: '' };
const withKey = (key = 'sk-ant-good-key') => `localStorage.setItem('keel.claude.key', ${JSON.stringify(key)});`;
test('Tell Claude: set up the key, type a change, approve it, and the sheet gets exactly that', async () => {
  const api = fakeSheet();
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
  const before = api.writes().length;
  await page.fill('#claude-text', 'move the dentist call to friday morning, and I sent the budget');
  await page.press('#claude-text', 'Enter');
  await page.waitForSelector('.claude-steps');
  const plan = await page.locator('.claude-sheet').innerText();
  assert.match(plan, /move the dentist call to friday morning/);
  assert.match(plan, /Call the dentist\s+Day: today → .* at 09:30/);
  assert.match(plan, /Send the budget to Pete\s+Finish/);
  assert.equal(await page.locator('#claude-apply').innerText(), 'Make 2 changes');
  assert.equal(api.writes().length, before, 'nothing is changed before the person says yes');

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
  assert.ok(!ask.raw.includes(api.token) && !Object.values(ask.headers).join(' ').includes(api.token), 'the GitHub token never goes to Anthropic');
  assert.ok(api.requests.every((r) => r.auth === `Bearer ${api.token}` && !JSON.stringify(r.body || '').includes(claude.key)), 'the Claude key never goes to GitHub');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Tell Claude: a question from Claude continues the conversation, and a change can be left out', async () => {
  const api = fakeSheet();
  const a = api.add('Dentist: book the cleaning', { day: day(0), labels: ['personal'] });
  const b = api.add('Dentist: pay the invoice', { day: day(0), labels: ['personal'] });
  const claude = fakeClaude();
  claude.answer = (body, n) => (n === 1
    ? { text: 'Two tasks mention the dentist. Which one do you mean?' }
    : {
      text: 'Marking the invoice as waiting and adding the reminder.',
      calls: [
        { name: 'edit_task', input: { task: claude.ref(body, 'Dentist: pay the invoice'), ...KEEP, waiting: true, day: day(2) } },
        { name: 'add_task', input: { title: 'Email Sarah the report', day: day(1), own_day: true, time: '10:00', repeat: '', side: 'work', waiting: false, deep: true, minutes: 45, deadline: day(4), note: 'Use the Q4 numbers' } },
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
  const added = api.find('Email Sarah the report');
  assert.deepEqual([added.description, added.labels, added.due.date, added.duration.amount, added.deadline.date], ['Use the Q4 numbers', ['work', 'deep'], `${day(1)}T10:00:00`, 45, day(4)]);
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

test('Tell Claude: a day Claude chose is never theirs, and a day they name is, today included', async () => {
  const api = fakeSheet();
  const a = api.add('Chase the invoice', { day: day(0), labels: ['work'] });
  const b = api.add('Book the hall', { day: day(0), labels: ['work'], fixed: true });
  const c = api.add('Call the plumber', { day: day(0), labels: ['personal'] });
  const claude = fakeClaude();
  const blank = { time: null, repeat: '', side: 'work', waiting: false, deep: false, minutes: null, deadline: null, note: '', step: '', bundle: '' };
  claude.answer = (body) => ({
    text: 'Here is what I would change.',
    calls: [
      { name: 'edit_task', input: { task: claude.ref(body, 'Chase the invoice'), ...KEEP, waiting: true, day: day(3) } },
      { name: 'edit_task', input: { task: claude.ref(body, 'Book the hall'), ...KEEP, waiting: true, day: day(3) } },
      { name: 'edit_task', input: { task: claude.ref(body, 'Call the plumber'), ...KEEP, day: day(0), own_day: true } },
      { name: 'add_task', input: { ...blank, title: 'Look into the grant', day: day(5), own_day: false } },
      { name: 'add_task', input: { ...blank, title: 'Send the form', day: day(5), own_day: true } },
    ],
  });
  const { ctx, page, errors } = await open(api, { claude, init: withKey() });
  await page.fill('#capture', 'waiting on the invoice and the hall, the plumber is for today, look into the grant some time, send the form on the day I said');
  await page.click('.cap-claude');
  await page.waitForSelector('.claude-steps');
  const plan = await page.locator('.claude-steps').innerText();
  assert.match(plan, /Call the plumber\s+Day: today, as the day you chose/, 'claiming today is a change, and it says so');
  assert.equal(await page.locator('#claude-apply').innerText(), 'Make 5 changes');
  await page.click('#claude-apply');
  await settle(page);
  const fixed = (t) => api.rows().get(t.id).fixed;
  assert.deepEqual([a.due.date, fixed(a)], [day(3), false], 'the day to check is one Claude chose');
  assert.deepEqual([b.due.date, fixed(b)], [day(3), false], 'also where the day before was theirs');
  assert.deepEqual([c.due.date, fixed(c)], [day(0), true], 'today, named, is theirs');
  assert.deepEqual([api.find('Look into the grant').due.date, api.find('Look into the grant').fixed], [day(5), false], 'a later day Claude picked is not theirs');
  assert.deepEqual([api.find('Send the form').due.date, api.find('Send the form').fixed], [day(5), true]);
  // The request tells Claude the rule, and the tool asks for a plain yes or no.
  const ask = claude.requests.find((r) => r.path === '/v1/messages').body;
  assert.match(ask.system.map((s) => s.text).join('\n'), /own_day, in a tool call: true only when the person named the day you pass/);
  assert.equal(ask.tools.find((t) => t.name === 'edit_task').input_schema.properties.own_day.type, 'boolean');
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.deepEqual([b.due.date, fixed(b), fixed(c), fixed(a)], [day(0), true, false, false], 'Undo gives each day back as it was');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Tell Claude: a day that has passed is never theirs, and "stop waiting" frees a day to check that has passed', async () => {
  const api = fakeSheet();
  const a = api.add('Renew the permit', { day: day(0), labels: ['personal'], fixed: true });
  const w = api.add('Draft of the report, from Kim', { day: day(-3), labels: ['work', 'waiting'], fixed: true });
  const k = api.add('Key for the hall, from Lee', { day: day(4), labels: ['work', 'waiting'], fixed: true });
  const claude = fakeClaude();
  const blank = { time: null, repeat: '', side: 'work', waiting: false, deep: false, minutes: null, deadline: null, note: '', step: '', bundle: '' };
  claude.answer = (body) => ({
    text: 'Here is what I would change.',
    calls: [
      { name: 'edit_task', input: { task: claude.ref(body, 'Renew the permit'), ...KEEP, day: day(-1), own_day: true } },
      { name: 'add_task', input: { ...blank, title: 'Post the letter', day: day(-1), own_day: true } },
      { name: 'edit_task', input: { task: claude.ref(body, 'Draft of the report, from Kim'), ...KEEP, waiting: false } },
      { name: 'edit_task', input: { task: claude.ref(body, 'Key for the hall, from Lee'), ...KEEP, waiting: false } },
    ],
  });
  const { ctx, page, errors } = await open(api, { claude, init: withKey() });
  await page.fill('#capture', 'the permit was for yesterday, so was posting the letter, and I am not waiting on Kim or Lee any more');
  await page.click('.cap-claude');
  await page.waitForSelector('.claude-steps');
  assert.match(await page.locator('.claude-steps').innerText(), /Draft of the report, from Kim\s+Stop waiting\s+Day: .* → today/, 'the day that moves is shown before it is approved');
  await page.click('#claude-apply');
  await settle(page);
  const fixed = (t) => api.rows().get(t.id).fixed;
  assert.deepEqual([a.due.date, fixed(a)], [day(-1), false], 'yesterday, even named, is not marked, and the mark it had comes off');
  assert.deepEqual([api.find('Post the letter').due.date, api.find('Post the letter').fixed], [day(-1), false], 'the same for a new task');
  assert.deepEqual([w.labels.includes('waiting'), w.due.date, fixed(w)], [false, day(0), false], 'the day to check had passed: it comes up today');
  assert.deepEqual([k.labels.includes('waiting'), k.due.date, fixed(k)], [false, day(4), true], 'a day still to come stays theirs');
  assert.doesNotMatch(await page.locator('body').innerText(), /Carried|carried over/i, 'nothing is carried the moment it is saved');
  assert.equal(await page.locator('[data-act="sweep"][data-kind="carried"]').count(), 0);
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.deepEqual([a.due.date, fixed(a), w.labels.includes('waiting'), w.due.date, fixed(w)], [day(0), true, true, day(-3), true], 'Undo gives each back as it was');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Tell Claude: talking sends what was heard, and a blocked microphone is explained', async () => {
  const api = fakeSheet();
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
  const api = fakeSheet();
  const t = api.add('Call the dentist', { day: day(0), labels: ['personal'] });
  const claude = fakeClaude();
  claude.answer = (body) => ({ calls: [{ name: 'drop_task', input: { task: claude.ref(body, 'Call the dentist') } }] });
  const { ctx, page, errors } = await open(api, { claude, init: withKey() });
  const before = api.writes().length;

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
  assert.match(await page.locator('.claude-steps').innerText(), /Call the dentist\s+Drop\. It stays in your history\./);

  // Closing without approving changes nothing.
  await page.click('.sheet-x');
  await settle(page);
  assert.equal(api.writes().length, before);
  assert.equal(t.checked, false);

  // The shortcut on the app icon opens the sheet.
  await page.goto(`${base}?claude=1`);
  await page.waitForSelector('#claude-text');
  assert.equal(new URL(page.url()).search, '');
  await page.keyboard.press('Escape');

  // The key can be removed from the device in Settings.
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
  const api = fakeSheet();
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

// ---- Keeping in step with the sheet without being asked ----

// Record every request the page makes about the task sheet: when, and whether it can outlive the page.
const watchSends = () => {
  const real = window.fetch;
  window.sent = [];
  window.fetch = (url, init = {}) => {
    if (String(url).includes('/contents/tasks.csv')) {
      window.sent.push({ path: new URL(url).pathname, keepalive: init.keepalive === true, at: performance.now(), writes: init.method === 'PUT' });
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
  const api = fakeSheet();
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
  assert.equal(await waiting(page), 0);
  await ctx.close();
});

test('putting the app away right after a tap sends the change at once, in a way that outlives the page', async () => {
  const api = fakeSheet();
  const first = api.add('Finish then pocket the phone', { day: day(0), labels: ['work'] });
  const second = api.add('Finish then close the app', { day: day(0), labels: ['work'] });
  api.add('Stay', { day: day(0), labels: ['work'] });
  const { ctx, page, errors } = await open(api, { init: watchSends });

  // Tap done and put the phone away in the same breath: no time for the slide or the short pause.
  const hid = await page.evaluate(
    ([done, away]) => {
      const before = window.sent.length;
      const tapped = performance.now();
      document.querySelector(done).click();
      new Function(`(${away})()`)();
      return { before, tapped };
    },
    [await doneButton(page, first.id), putAway.toString()],
  );
  await settle(page);
  let sent = (await page.evaluate(() => window.sent)).slice(hid.before).filter((r) => r.writes);
  assert.equal(sent.length, 1, 'one request carried the change');
  assert.ok(sent[0].at - hid.tapped < 150, `sent at once (${Math.round(sent[0].at - hid.tapped)} ms after the tap), not after the 410 ms a tap normally waits`);
  assert.equal(sent[0].keepalive, true, 'and marked to outlive the page');
  assert.equal(first.checked, true, 'the sheet has it');

  // Back in sight: the list is checked again and ordinary sending is as before.
  await page.evaluate((back) => new Function(`(${back})()`)(), bringBack.toString());
  await settle(page);
  assert.equal(await page.locator('.title', { hasText: 'Finish then pocket the phone' }).count(), 0);
  assert.match(await pill(page), /All 2 in place/);

  // Some phones close an app with a pagehide and nothing else.
  const closed = await page.evaluate((done) => {
    const before = window.sent.length;
    const tapped = performance.now();
    document.querySelector(done).click();
    window.dispatchEvent(new Event('pagehide'));
    return { before, tapped };
  }, await doneButton(page, second.id));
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
  const api = fakeSheet();
  const t = api.add('Finish in plain sight', { day: day(0), labels: ['work'] });
  api.add('Stay', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api, { init: watchSends });
  await finish(page, t.id);
  await settle(page);
  const sent = await page.evaluate(() => window.sent);
  assert.ok(sent.some((r) => r.writes), 'the change was sent');
  assert.ok(sent.every((r) => r.keepalive === false), 'nothing is marked to outlive the page while it is open');
  assert.equal(t.checked, true);
  await ctx.close();
});

test('the once-a-minute check shows a task added elsewhere, and leaves the page alone when nothing changed', async () => {
  const api = fakeSheet();
  api.add('Already here', { day: day(0), labels: ['work'] });
  const { ctx, page } = await open(api, { init: watchSends });
  await settle(page);
  assert.equal(await page.evaluate(() => window.everyMinute.length > 0), true, 'a once-a-minute timer is running');

  // Nothing changed in the sheet: the check runs, and what is on the page is not rebuilt.
  await page.evaluate(() => {
    window.kept = document.querySelector('[data-row]');
  });
  const asked = api.requests.length;
  await page.evaluate(() => window.everyMinute.forEach((ring) => ring()));
  await settle(page);
  assert.ok(api.requests.length > asked, 'GitHub was asked');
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
  const api = fakeSheet();
  const { ctx, page } = await backAfterFourDays(api, () => { api.offline = true; });
  assert.match(await pill(page), /Offline/);
  api.offline = false; // nothing is tapped and the phone never says the signal is back
  await welcomed(page, 9000);
  await ctx.close();
});

// ---------- Home: put it down, and it gets sorted ----------

const ITEM = { change: false, title: '', urgent: 42, impact: 38, focus: 27, act: 86, work: 84, weight: 25, sure: 72, loss: 20, clock: 'flat', step: '', step_minutes: 0, bundle: '', fixed_day: false, bundle_with: [], steps: [], day: null, time: null, deadline: null, minutes: null, waiting: false, repeat: null, note: '', why: '', already: null };
const sorted = (items, more = {}) => ({ text: JSON.stringify({ items: [].concat(items).map((i) => ({ ...ITEM, day: day(1), ...i })), question: null, lesson: null, ...more }) });
const asks = (claude) => claude.requests.filter((r) => r.path === '/v1/messages');

test('Home is one box and one button, and what is typed is filed with its side, place, day and steps', async () => {
  const api = fakeSheet();
  api.add('Send the budget', { day: day(0), labels: ['work'] });
  const claude = fakeClaude();
  claude.answer = () => sorted([
    { title: 'Plan the team retreat', urgent: 48, impact: 77, why: 'Rooms go early.', steps: ['Call two venues', 'Set the budget'].map((title) => ({ title, minutes: 15, focus: 20, day: null })) },
    { title: 'Learn to bake', act: 14, work: 6, day: day(20) },
  ]);
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home', mode: 'personal' });
  assert.equal(await page.locator('.tabs').count(), 0);
  assert.equal(await page.locator('.pill').count(), 0, 'nothing else asks for attention');
  assert.equal(await page.locator('.home button:visible').count(), 2, 'the round button and the way to the lists: with nothing to do on this side there is no card');

  await page.fill('#dump', 'plan the team retreat, rooms go early. also learn to bake someday');
  await page.press('#dump', 'Enter');
  assert.equal(await page.inputValue('#dump'), '', 'ready for the next one at once');
  await page.waitForSelector('.receipt');
  const receipt = await page.locator('.receipt').innerText();
  assert.match(receipt, /Plan the team retreat\s+Work · tomorrow · 2 steps\s+Rooms go early\.\s+Change/);
  assert.match(receipt, /Learn to bake\s+Personal · A thought · back/);
  await settle(page);
  const parent = api.items.find((t) => t.content === 'Plan the team retreat');
  assert.deepEqual([parent.at.urgent, parent.at.impact, parent.at.on], [48, 77, day(0)], 'its exact place is in the sheet');
  assert.doesNotMatch(receipt, /\b(48|77|38|42)\b/, 'and its scores are not on the screen');
  assert.deepEqual(api.items.filter((t) => t.parent_id === parent.id).map((t) => t.content), ['Call two venues', 'Set the budget']);
  assert.equal(parent.why, 'Rooms go early.');
  assert.deepEqual(api.items.find((t) => t.content === 'Learn to bake').labels.sort(), ['personal', 'thought']);

  // The lists show it where it belongs.
  await page.click('.home-list');
  await page.click('[data-mode="all"]');
  await page.click('.tab[data-view="ahead"]');
  assert.match(await page.locator('.thoughts').innerText(), /Thoughts kept for later[\s\S]*Learn to bake/);
  await page.goBack();
  await page.goBack();
  await page.waitForSelector('#dump');
  assert.equal(await page.locator('.receipt').count(), 0, 'Home is empty again');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a thought that repeats one on the list hides nothing: the new words go into its notes', async () => {
  const api = fakeSheet();
  api.add('Idea: garden tools for small balconies', { day: day(20), labels: ['personal', 'thought'] });
  const claude = fakeClaude();
  claude.answer = (body) => sorted({ title: 'Garden tools', already: claude.ref(body, 'Idea: garden tools for small balconies') });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  const said = 'Idea. Garden tools that fold flat for people without a shed';
  await page.fill('#dump', said);
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.receipt');
  assert.match(await page.locator('.receipt').innerText(), /Already on your list, and your words are in its notes\./);
  await settle(page);
  assert.deepEqual(api.open().map((t) => [t.content, t.description]), [['Idea: garden tools for small balconies', `Also: ${said}`]]);
  await page.click('[data-act="sort-undo"]');
  await settle(page);
  assert.deepEqual(api.open().map((t) => [t.content, t.description]).sort(), [['Idea: garden tools for small balconies', ''], [said, '']].sort());
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Undo on Home puts the thought back as typed and takes its steps away', async () => {
  const api = fakeSheet();
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Plan it', steps: ['One', 'Two'].map((title) => ({ title, minutes: null, focus: 20, day: null })) });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'my own words');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.receipt');
  await settle(page);
  await page.click('.receipt [data-act="fix"]');
  await page.waitForTimeout(450);
  await page.click('[data-act="sort-undo"]');
  await settle(page);
  assert.deepEqual(api.open().map((t) => t.content), ['my own words']);
  assert.ok(api.items.filter((t) => t.checked).every((t) => t.labels.includes('dropped')));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('when Claude is unsure a question pops up, the answer files it, and the next thought is sorted knowing it', async () => {
  const api = fakeSheet();
  const claude = fakeClaude();
  const question = { ask: 'Which pass?', options: [{ label: 'The gym pass', means: 'For a trip.' }, { label: 'The train pass', means: 'Apply for it.' }] };
  claude.answer = (body, n) => [
    sorted({ title: 'Pass' }, { question }),
    sorted({ title: 'Renew the train pass', work: 12 }, { lesson: 'A pass is the train pass.' }),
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
  assert.deepEqual(api.open().map((t) => t.content).sort(), ['Renew the train pass']);
  assert.deepEqual(api.lessons(), ['A pass is the train pass.']);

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
  assert.deepEqual(api.lessons(), []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a question never pops up over words being typed, and a redraw never touches the box', async () => {
  const api = fakeSheet();
  const claude = fakeClaude();
  claude.delay = 500;
  claude.answer = () => sorted({ title: 'Pass' }, { question: { ask: 'Which?', options: [{ label: 'A', means: '' }, { label: 'B', means: '' }] } });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'pass');
  await page.press('#dump', 'Enter');
  await page.evaluate(() => { document.querySelector('#dump').dataset.same = 'yes'; });
  await page.type('#dump', 'the next thing');
  await page.waitForSelector('[data-act="ask"]', { state: 'attached' });
  await settle(page);
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.equal(await page.locator('[data-act="ask"]').isVisible(), false, 'nothing but the words while writing');
  assert.equal(await page.inputValue('#dump'), 'the next thing');
  assert.equal(await page.evaluate(() => `${document.activeElement.id} ${document.activeElement.dataset.same}`), 'dump yes', 'the same box, still in use');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Change puts a filed thought right at once, and closing the sheet teaches Claude', async () => {
  const api = fakeSheet();
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Call Sam' });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'call sam');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.receipt');
  await settle(page);
  await page.click('[data-act="fix"]');
  await page.click('#fix-form label:has([name="side"][value="personal"])');
  await page.locator('#fix-form [name="impact"]').fill('91');
  assert.equal(await page.evaluate(() => document.activeElement.name), 'impact', 'the slider can be moved on from where it is');
  await page.click('#fix-form label:has([name="day"][value="0"])');
  await page.click('.sheet-x');
  assert.match(await page.locator('.receipt').innerText(), /Personal · today/);
  await settle(page);
  const t = api.items.find((x) => x.content === 'Call Sam');
  assert.deepEqual([t.labels.join(), t.at.impact, t.at.sure, t.due.date], ['personal', 91, 95, day(0)]);
  assert.match(api.lessons().pop(), /^“call sam” is personal, not work, and matters more than it was put \(impact 91, not 38\)/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('talking on Home carries on through a pause and saves when the person is done', async () => {
  const api = fakeSheet();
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
  await page.click('#home-go');
  await page.waitForSelector('.receipt');
  assert.match(asks(claude)[0].body.messages[0].content, /said this out loud[\s\S]*call the plumber about the kitchen tap/);
  assert.equal(asks(claude).length, 1);
  // A phone that will not listen again after a pause: what was said is saved, with no error.
  await page.waitForTimeout(420);
  await page.evaluate(() => { window.__say = ['only this much', 'BLOCKED']; });
  await page.click('#home-go');
  await page.waitForFunction(() => document.querySelector('#dump').value === '' && document.querySelector('#home-go').dataset.state === 'talk');
  assert.equal(await page.locator('#dump-error').count(), 0);
  await settle(page);
  assert.match(asks(claude)[1].body.messages[0].content, /only this much/);

  await page.evaluate(() => { window.__say = ['BLOCKED']; });
  await page.click('#home-go');
  await page.waitForSelector('#dump-error');
  assert.match(await page.locator('#dump-error').innerText(), /microphone is blocked/);
  assert.equal(await page.locator('#home-go').getAttribute('data-state'), 'talk');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('every box to type in can be talked to, and only the ones for keys cannot', async () => {
  const api = fakeSheet();
  const venue = api.add('Book the venue', { day: day(0), labels: ['work'], step: 'Find the number', stepMinutes: 5, at: AT });
  api.add('Order lunch', { day: day(0), labels: ['work'], at: { ...AT, impact: 20 } });
  const claude = fakeClaude();
  claude.answer = (body, n) => (n === 1 ? sorted({ title: 'Pass' }, { question: { ask: 'Which pass?', options: [{ label: 'Gym', means: '' }, { label: 'Train', means: '' }] } }) : sorted({ title: `Sorted ${n}` }));
  const speech = `${withKey()}
    window.__say = [];
    window.SpeechRecognition = window.webkitSpeechRecognition = class {
      start() {
        this.timer = setTimeout(() => {
          const words = window.__say.shift();
          if (words) this.onresult({ results: [[{ transcript: words }]] });
          else this.onerror({ error: 'no-speech' });
          this.onend();
        }, 80);
      }
      stop() {}
      abort() { clearTimeout(this.timer); }
    };`;
  const { ctx, page, errors } = await open(api, { claude, init: speech, view: 'now', all: false, mode: 'work' });
  const say = (...words) => page.evaluate((w) => { window.__say = [...w, '']; }, words);
  const mic = (id) => page.locator(`[data-talk="${id}"]`);
  const quiet = (id) => page.waitForFunction((x) => document.querySelector(`[data-talk="${x}"]`).dataset.state !== 'on', id);
  // No box is left out, now or when one is added later.
  const deaf = () => page.evaluate(() => [...document.querySelectorAll('textarea, input:not([type]), input[type="text"], input[type="search"]')]
    .filter((el) => el.offsetParent && !['dump', 'claude-text'].includes(el.id) && !document.querySelector(`[data-talk="${el.id}"]`)).map((el) => el.name || el.id));
  const last = () => asks(claude).at(-1).body.messages[0].content;

  // Add: a microphone while it is empty, Add once there are words.
  assert.deepEqual(await deaf(), []);
  assert.equal(await mic('capture').getAttribute('aria-label'), 'Talk: add a task');
  await page.fill('#capture', 'x');
  assert.equal(await mic('capture').innerText(), 'Add');
  await page.fill('#capture', '');
  await say('get a pass', 'for next week');
  await mic('capture').click();
  assert.equal(await mic('capture').getAttribute('aria-label'), 'Stop listening: add a task');
  assert.equal(await page.locator('#capture').getAttribute('placeholder'), 'Listening');
  await page.waitForSelector('#ask-h');
  assert.match(last(), /said this out loud[\s\S]*get a pass for next week/);
  assert.match(await page.locator('#capture').getAttribute('placeholder'), /^Add anything/);

  // The question it asks can be answered out loud.
  assert.deepEqual(await deaf(), []);
  await say('the train one');
  await mic('ask-text').click();
  await page.waitForSelector('#ask-h', { state: 'detached' });
  await settle(page);
  assert.match(last(), /the train one/);

  // A first step: new words take the place of the old ones, and Save is still yours to press.
  await page.click('.card-step');
  assert.deepEqual(await deaf(), []);
  await say('ask Priya');
  await mic('step-text').click();
  await quiet('step-text');
  assert.equal(await page.inputValue('#step-text'), 'ask Priya');
  assert.equal(api.rows().get(venue.id).step, 'Find the number', 'nothing is saved yet');
  await say();
  await mic('step-text').click();
  await quiet('step-text');
  assert.equal(await page.inputValue('#step-text'), 'ask Priya', 'when nothing is heard, what was there stays');
  await page.click('#step-form button[type="submit"]');
  await settle(page);
  assert.equal(api.rows().get(venue.id).step, 'ask Priya');

  // Search, teach, and the words that mean personal.
  await page.click('.tab[data-view="ledger"]');
  assert.deepEqual(await deaf(), []);
  await say('lunch');
  await mic('search').click();
  await quiet('search');
  assert.equal(await page.inputValue('#search'), 'lunch');
  assert.equal(await page.locator('.title', { hasText: 'Order lunch' }).count() > 0, true);
  await say('Dana is my sister');
  await mic('teach-text').click();
  await settle(page);
  assert.ok(api.lessons().includes('Dana is my sister'));
  await page.fill('#personal-words', 'guitar');
  await say('garden');
  await mic('personal-words').click();
  await quiet('personal-words');
  assert.equal(await page.inputValue('#personal-words'), 'guitar, garden');

  // Typing takes over from talking.
  await say('spoken');
  await mic('teach-text').click();
  await page.fill('#teach-text', 'typed');
  await page.waitForTimeout(250);
  assert.equal(await page.inputValue('#teach-text'), 'typed');
  assert.equal(await mic('teach-text').innerText(), 'Add');
  assert.deepEqual(errors, []);
  await ctx.close();
});

const TALKS = `
  window.__say = []; window.__started = 0;
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() {
      window.__started += 1;
      this.timer = setTimeout(() => {
        const words = window.__say.shift();
        if (words) this.onresult({ results: [[{ transcript: words }]] });
        else this.onerror({ error: 'no-speech' });
        this.onend();
      }, window.__slow || 80);
    }
    stop() {}
    abort() { clearTimeout(this.timer); }
  };`;

test('a double tap where the page changes under the finger does one thing', async () => {
  const api = fakeSheet();
  ['One', 'Two', 'Three', 'Four', 'Five'].forEach((n, i) => api.add(n, { day: day(0), labels: ['work'], at: { ...AT, impact: 90 - i * 10 } }));
  const { ctx, page, errors } = await open(api, { view: 'now', all: false, mode: 'work', init: TALKS });
  for (const gap of [80, 200, 330]) {
    const at = await page.locator('[data-act="all"]').boundingBox();
    const tap = () => page.mouse.click(at.x + 20, at.y + at.height / 2);
    await tap();
    await page.waitForTimeout(gap);
    await tap();
    await settle(page);
    assert.equal(api.open().length, 5, `nothing was finished with ${gap} ms between the taps`);
    await page.click('[data-act="all"]');
    await page.waitForTimeout(420);
  }
  // The button that has just added a task is a microphone now. The second tap must not start it.
  await page.fill('#capture', 'Six');
  await page.locator('[data-talk="capture"]').dblclick();
  await settle(page);
  assert.equal(await page.evaluate(() => window.__started), 0);
  assert.equal(api.open().length, 6);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('words waiting for Save outlive a sync, and listening ends when its box is covered or gone', async () => {
  const api = fakeSheet();
  api.add('Book the venue', { day: day(0), labels: ['work'], step: 'Find the number', stepMinutes: 5, at: AT });
  const { ctx, page, errors } = await open(api, { view: 'now', all: false, mode: 'work', init: TALKS });
  const sync = async (name) => {
    api.add(name, { day: day(0), labels: ['work'] });
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await settle(page);
  };
  await page.click('.card-step');
  await page.evaluate(() => { window.__say = ['ask Priya', '']; });
  await page.click('[data-talk="step-text"]');
  await page.waitForFunction(() => document.querySelector('[data-talk="step-text"]').dataset.state === 'talk' && document.querySelector('#step-text').value === 'ask Priya');
  await page.evaluate(() => document.activeElement.blur());
  await sync('From elsewhere');
  assert.equal(await page.inputValue('#step-text'), 'ask Priya');
  await page.keyboard.press('Escape');
  await page.click('.card-step');
  assert.equal(await page.inputValue('#step-text'), 'Find the number', 'not saved, so it is not there the next time');
  await page.keyboard.press('Escape');

  // A sheet opens over the box that listens.
  await page.evaluate(() => { window.__slow = 600; window.__say = ['call the bank', '']; });
  await page.waitForTimeout(420);
  await page.click('[data-talk="capture"]');
  await page.click('.card-step');
  await page.waitForTimeout(1500);
  assert.equal(await page.evaluate(() => window.__started), 3, 'it did not start again');
  assert.equal(api.open().some((t) => /bank/.test(t.content)), false);
  await page.keyboard.press('Escape');

  // With a keyboard: the button that stops the listening keeps the cursor through a redraw.
  await page.focus('[data-talk="capture"]');
  await page.keyboard.press('Enter');
  await sync('And another');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.talk), 'capture');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Home is empty after a refused microphone, a missing key, or a question nobody answered', async () => {
  const api = fakeSheet();
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Pass' }, { question: { ask: 'Which pass?', options: [{ label: 'Gym', means: '' }, { label: 'Train', means: '' }] } });
  const blocked = 'window.SpeechRecognition = window.webkitSpeechRecognition = class { start() { setTimeout(() => { this.onerror({ error: "not-allowed" }); this.onend(); }, 50); } stop() {} abort() {} };';
  const empty = async (page, why) => {
    await flip(page, 'hidden');
    await flip(page, 'visible');
    assert.equal((await page.locator('.home').innerText()).trim(), '', why);
    assert.equal(await page.locator('.sheet').count(), 0, why);
  };
  const plain = await open(api, { view: 'home', init: blocked });
  await plain.page.click('#home-go');
  await plain.page.waitForSelector('#dump-error');
  await empty(plain.page, 'refused microphone');
  await plain.page.fill('#dump', 'no key here');
  await plain.page.press('#dump', 'Enter');
  await plain.page.waitForSelector('.home-note');
  await empty(plain.page, 'no key');
  await plain.ctx.close();

  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'pass');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('#ask-h');
  await empty(page, 'a question');
  await page.click('.home-list');
  assert.match(await page.locator('#main').innerText(), /quick question/, 'it waits on Now');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a browser that cannot listen shows no microphones, and every box still has its button', async () => {
  const api = fakeSheet();
  const { ctx, page, errors } = await open(api, { view: 'ledger', init: 'window.SpeechRecognition = window.webkitSpeechRecognition = undefined;' });
  assert.equal(await page.locator('.mic:visible').count(), 0);
  assert.equal(await page.locator('[data-talk="capture"]').innerText(), 'Add');
  assert.equal(await page.locator('[data-talk="teach-text"]').innerText(), 'Add');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the first page asks only Làm gì?: typing needs no tap, and one tap listens and saves when the talking stops', async () => {
  const api = fakeSheet();
  const speech = `
    window.__say = ['call the bank', ''];
    window.SpeechRecognition = window.webkitSpeechRecognition = class {
      start() {
        setTimeout(() => {
          const words = window.__say.shift();
          if (words) this.onresult({ results: [[{ transcript: words }]] });
          else this.onerror({ error: 'no-speech' });
          this.onend();
        }, 60);
      }
      stop() {}
      abort() {}
    };`;
  const { ctx, page, errors } = await open(api, { init: speech, view: 'home' });
  assert.equal((await page.locator('body').innerText()).trim(), '', 'no other words');
  assert.equal(await page.locator('#dump').getAttribute('placeholder'), 'Làm gì?');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'dump', 'ready to type');

  // One tap, talk, stop talking: saved. There is no second tap.
  await page.click('#home-go');
  await page.waitForSelector('.home-note');
  await settle(page);
  assert.deepEqual(api.items.map((t) => t.content), ['call the bank']);

  // Typing goes onto the page wherever the cursor was, with no letter lost, and the button turns into Save.
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.type('buy soap');
  assert.equal(await page.inputValue('#dump'), 'buy soap');
  assert.equal(await page.locator('#home-go').innerText(), 'Save');
  await page.click('#home-go');
  await settle(page);
  assert.deepEqual(api.items.map((t) => t.content), ['call the bank', 'buy soap']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// A phone that lays its keyboard over the page, as an iPhone does, and brings it up only for a touch.
const PHONE_KEYBOARD = `
  const seen = new EventTarget();
  Object.assign(seen, { height: 844, width: 390, offsetTop: 0, scale: 1 });
  Object.defineProperty(window, 'visualViewport', { value: seen });
  let touched = false;
  const set = (h) => { if (seen.height !== h) { seen.height = h; seen.dispatchEvent(new Event('resize')); } };
  addEventListener('pointerdown', () => { touched = true; setTimeout(() => { touched = false; }, 400); }, true);
  addEventListener('focusin', (e) => { if (touched && e.target.id === 'dump') set(508); });
  addEventListener('focusout', () => set(844));`;

test('on a phone the first touch anywhere brings the keyboard, and the button sits right above it', async () => {
  const api = fakeSheet();
  const speech = `window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() { window.__starts = (window.__starts || 0) + 1; }
    stop() { this.onend(); }
    abort() {}
  };`;
  const { ctx, page, errors } = await open(api, { init: PHONE_KEYBOARD + speech, view: 'home', touch: true });
  const focus = () => page.evaluate(() => document.activeElement.id);
  const button = () => page.evaluate(() => Math.round(document.querySelector('#home-go').getBoundingClientRect().bottom));
  const keyboard = () => page.evaluate(() => window.visualViewport.height === 508);
  await page.reload(); // opened again: nothing has been touched yet
  await page.waitForSelector('#dump');
  assert.equal(await focus(), 'dump');
  assert.equal(await keyboard(), false);
  await page.touchscreen.tap(200, 420); // the empty middle of the page
  assert.equal(await keyboard(), true);
  assert.equal(await focus(), 'dump');
  const at = await button();
  assert.ok(at <= 508 && at > 470, `right above the keyboard: ${at}`);
  await page.keyboard.type('buy soap');
  await page.tap('#home-go');
  await settle(page);
  assert.deepEqual(api.items.map((t) => t.content), ['buy soap']);
  assert.equal(await page.inputValue('#dump'), '');
  assert.equal(await keyboard(), true, 'ready for the next one');
  // The button listens, and the keyboard makes way.
  await page.tap('#home-go');
  assert.equal(await page.evaluate(() => window.__starts), 1);
  assert.equal(await keyboard(), false);
  assert.ok(await button() > 700);
  await page.tap('#home-go');
  await page.tap('#dump');
  await page.tap('[data-act="claude-connect"]');
  await page.waitForSelector('#overlay .sheet');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a long thought stays in sight above the button while it is written', async () => {
  const api = fakeSheet();
  const { ctx, page, errors } = await open(api, { init: PHONE_KEYBOARD, view: 'home', touch: true });
  await page.tap('#dump');
  await page.keyboard.type('one more thing about the retreat '.repeat(16));
  const r = await page.evaluate(() => {
    const box = document.querySelector('#dump').getBoundingClientRect();
    const main = document.querySelector('.home main').getBoundingClientRect();
    return { below: Math.round(box.bottom - main.bottom), scrolled: document.querySelector('.home main').scrollTop > 0, foot: Math.round(document.querySelector('#home-go').getBoundingClientRect().bottom) };
  });
  assert.ok(r.below <= 0, `the last line is in sight: ${r.below}`);
  assert.equal(r.scrolled, true);
  assert.ok(r.foot <= 508);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('where the browser cannot listen, there is no button until there is something to save', async () => {
  const api = fakeSheet();
  const refuses = `window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() { window.__starts = (window.__starts || 0) + 1; setTimeout(() => { this.onerror({ error: 'service-not-allowed' }); this.onend(); }, 30); }
    stop() {}
    abort() {}
  };`;
  for (const init of ['window.SpeechRecognition = window.webkitSpeechRecognition = undefined;', refuses]) {
    const { ctx, page, errors } = await open(api, { init, view: 'home' });
    if (init === refuses) {
      await page.click('#home-go');
      assert.match(await page.locator('#dump-error').innerText(), /not available in this browser/);
    }
    assert.equal(await page.locator('#home-go').isVisible(), false);
    await page.reload();
    await page.waitForSelector('#dump');
    assert.equal(await page.locator('#home-go').isVisible(), false, 'it is remembered');
    await page.keyboard.type('x');
    assert.equal(await page.locator('#home-go').innerText(), 'Save');
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('half a thought is still in the box after the app was closed', async () => {
  const api = fakeSheet();
  const { ctx, page, errors } = await open(api, { view: 'home' });
  await page.fill('#dump', 'half a thou');
  await page.reload();
  await page.waitForSelector('#dump');
  assert.equal(await page.inputValue('#dump'), 'half a thou');
  await page.press('#dump', 'Enter');
  await settle(page);
  await page.reload();
  await page.waitForSelector('#dump');
  assert.equal(await page.inputValue('#dump'), '', 'gone once it is saved');
  assert.deepEqual(api.items.map((t) => t.content), ['half a thou']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('without a key a thought is saved as typed, and connecting Claude from Home sorts it', async () => {
  const api = fakeSheet();
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Buy a lamp', work: 9 });
  const { ctx, page, errors } = await open(api, { claude, view: 'home' });
  await page.fill('#dump', 'lamp');
  await page.press('#dump', 'Enter');
  await settle(page);
  assert.equal(api.items[0].content, 'lamp', 'safe in the sheet already');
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
  const api = fakeSheet();
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Sorted at last' });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  api.offline = true;
  claude.offline = true;
  await page.fill('#dump', 'an offline thought');
  await page.press('#dump', 'Enter');
  await page.waitForFunction(() => /sorted when you are back online/.test(document.querySelector('#home-after').innerText), null, { timeout: 20000 });
  await page.reload();
  await page.waitForSelector('#dump');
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
  const api = fakeSheet();
  const survey = api.add('Fill in the survey', { day: day(0), labels: ['work'] });
  const claude = fakeClaude();
  claude.answer = (body, n) => (n === 1
    ? sorted({ change: true, title: 'Mark the survey as done' })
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

test('a change said on a list screen waits on Now, one button for each', async () => {
  const api = fakeSheet();
  const survey = api.add('Fill in the survey', { day: day(0), labels: ['work'] });
  api.add('See the dentist', { day: day(0), labels: ['personal'] });
  const claude = fakeClaude();
  claude.answer = (body, n) => (n === 1
    ? sorted([{ change: true, title: 'Mark the survey as done' }, { change: true, title: 'Move the dentist to Friday' }])
    : { text: 'Finishing it.', calls: [{ name: 'finish_task', input: { task: claude.ref(body, 'Fill in the survey') } }] });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'ahead' });
  await page.fill('#capture', 'finished the survey, dentist to friday');
  await page.press('#capture', 'Enter');
  await page.waitForFunction(() => /It waits on Now/.test(document.querySelector('#toast').innerText));
  await page.click('.tab[data-view="now"]');
  assert.equal(await page.locator('[data-act="sort-change"]').count(), 2);
  await page.click('[data-act="sort-change"] >> nth=0');
  await page.click('#claude-apply');
  await settle(page);
  assert.equal(survey.checked, true);
  assert.equal(await page.locator('[data-act="sort-change"]').count(), 1, 'the second one still waits');
  assert.match(await page.locator('#main').innerText(), /Move the dentist to Friday/);
  await page.click('[data-act="sort-ignore"]');
  await settle(page);
  assert.deepEqual(api.open().map((t) => t.content), ['See the dentist']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('typing takes over from talking, and half-typed words survive a visit to Home', async () => {
  const api = fakeSheet();
  const speech = `
    window.SpeechRecognition = window.webkitSpeechRecognition = class {
      start() { window.__rec = this; setTimeout(() => this.onresult({ results: [[{ transcript: 'call lamb' }]] }), 30); }
      stop() {}
      abort() {}
    };`;
  const { ctx, page, errors } = await open(api, { init: speech, view: 'home' });
  await page.click('#home-go');
  await page.waitForFunction(() => document.querySelector('#dump').value === 'call lamb');
  await page.fill('#dump', 'call Lan about the invoice');
  await page.evaluate(() => window.__rec.onresult({ results: [[{ transcript: 'call lamb tonight' }]] }));
  assert.equal(await page.inputValue('#dump'), 'call Lan about the invoice');
  assert.equal(await page.locator('#home-go').innerText(), 'Save');

  await page.click('.home-list');
  await page.fill('#capture', 'half a thought');
  await page.click('.tab[data-view="home"]');
  await page.click('.home-list');
  assert.equal(await page.inputValue('#capture'), 'half a thought');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a second window open on the same device does not file a thought again', async () => {
  const api = fakeSheet();
  const claude = fakeClaude();
  claude.delay = 900;
  claude.answer = () => sorted([{ title: 'Buy soap' }, { title: 'Call Dan' }]);
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'soap, dan');
  await page.press('#dump', 'Enter');
  const second = await ctx.newPage();
  await second.goto(base);
  await second.waitForSelector('#dump');
  await page.waitForSelector('.receipt');
  await settle(page);
  await second.waitForTimeout(1200);
  assert.equal(asks(claude).length, 1);
  assert.deepEqual(api.open().map((t) => t.content), ['Buy soap', 'Call Dan']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a thought comes back on its day, one at a time, to become a task, wait longer or go', async () => {
  const api = fakeSheet();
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
  assert.equal(api.rows().get(made[0].id).fixed, true, '"a task for today" names the day, so today is their own');
  assert.deepEqual(kept.map((t) => t.due.date), [day(30)]);
  assert.equal([a, b, c].filter((t) => t.checked && t.labels.includes('dropped')).length, 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ---------- the card on Now, first steps and bundles ----------

const AT = { urgent: 50, impact: 50, focus: 25, act: 90, work: 90, weight: 20, sure: 80, loss: 10, clock: 'flat', on: day(0) };
const card = (page) => page.locator('.card').innerText();
const beat = (page) => page.waitForTimeout(450); // a tap that lands the moment something appears is ignored on purpose

test('a double tap on the card finishes or puts aside one task, never the next one too', async () => {
  const api = fakeSheet();
  ['One', 'Two', 'Three', 'Four'].forEach((n, i) => api.add(n, { day: day(0), labels: ['work'], at: { ...AT, impact: 90 - i * 10 } }));
  api.add('Close the month', { day: day(0), every: 'every month', labels: ['work'], step: 'Open the bank', at: { ...AT, impact: 20 } });
  const { ctx, page, errors } = await open(api, { view: 'now', all: false, mode: 'work' });
  for (const gap of [40, 120, 320]) {
    await page.evaluate((ms) => {
      const tap = () => document.querySelector('[data-act="card-done"]').click();
      tap();
      setTimeout(tap, ms);
    }, gap);
    await settle(page);
  }
  assert.deepEqual(api.open().map((t) => t.content).sort(), ['Close the month', 'Four']);
  await page.dblclick('[data-act="card-rest"]');
  await settle(page);
  assert.match(await card(page), /Close the month/, 'only the first of the two rests');

  // What repeats: its first step done is not this month done, and next month begins with that step again.
  await page.click('[data-act="card-done"]');
  await beat(page);
  await page.click('[data-act="part-more"]');
  await settle(page);
  assert.equal(await page.locator('.card-step').innerText(), 'Close the month');
  const month = () => api.find('Close the month');
  assert.deepEqual([month().step, month().due.date, month().description], ['Open the bank', day(0), '']);
  await page.click('[data-act="card-done"]');
  await settle(page);
  assert.ok(month().due.date > day(0));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the card shows one thing with its first step; Done, Undo and Not now each do only that', async () => {
  const api = fakeSheet();
  const dana = api.add('Reply to Dana', { day: day(0), labels: ['work'], step: 'Look at the calendar', stepMinutes: 3, minutes: 5, at: { ...AT, impact: 90 } });
  const venue = api.add('Book the venue', { day: day(0), labels: ['work'], at: { ...AT, impact: 70 } });
  api.add('Buy soap', { day: day(0), labels: ['personal'], at: { ...AT, work: 10, impact: 99 } });
  const { ctx, page, errors } = await open(api, { view: 'now', all: false, mode: 'work' });
  assert.equal(await page.locator('.card').count(), 1);
  assert.match(await page.locator('.card-step').innerText(), /^Look at the calendar$/);
  assert.match(await card(page), /Reply to Dana/);
  assert.match(await card(page), /3 min/);
  assert.doesNotMatch(await card(page), /venue|soap/i, 'one thing, and only from the side that shows');

  await page.click('[data-act="card-done"]');
  await settle(page);
  assert.equal(api.rows().get(dana.id).checked, true);
  assert.match(await page.locator('#toast').innerText(), /Done: Reply to Dana/, 'the big words were only the step, so it says what was finished');
  assert.match(await card(page), /Book the venue/);
  await page.click('#toast button');
  await settle(page);
  assert.equal(api.rows().get(dana.id).checked, false);
  assert.match(await card(page), /Reply to Dana/, 'the same card is back');

  const before = JSON.stringify(api.rows().get(dana.id));
  await page.click('[data-act="card-rest"]');
  await settle(page);
  assert.match(await card(page), /Book the venue/);
  assert.equal(JSON.stringify(api.rows().get(dana.id)), before, 'resting changes nothing about the task');
  await page.reload();
  await page.waitForSelector('.card');
  assert.match(await card(page), /Book the venue/, 'it goes on resting when the app is opened again');
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.card', { state: 'detached' });
  await page.click('#toast button');
  assert.match(await card(page), /Book the venue/);
  assert.equal(api.rows().get(venue.id).checked, false);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Home opens empty, whatever is due or still open, and one tap leads to one thing', async () => {
  const api = fakeSheet();
  api.add('Book the venue', { day: day(0), labels: ['work'], at: { ...AT, impact: 80 } });
  api.add('Order lunch', { day: day(0), labels: ['work'], at: AT });
  api.add('Pay the late bill', { day: day(-3), labels: ['work'], at: { ...AT, impact: 40 } });
  const claude = fakeClaude();
  claude.answer = (body, n) => (n === 1
    ? sorted({ title: 'Pass' }, { question: { ask: 'Which pass?', options: [{ label: 'Gym', means: '' }, { label: 'Train', means: '' }] } })
    : n === 2 ? sorted({ change: true, title: 'Mark lunch as done' }) : sorted({ title: 'Buy a lamp' }));
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home', mode: 'work' });
  const empty = async (why) => {
    assert.equal((await page.locator('.home').innerText()).trim(), '', why);
    assert.equal(await page.locator('.home button:visible').count(), 2, `${why}: the round button and the way to the lists`);
  };
  await settle(page);
  await empty('with things due');

  await page.fill('#dump', 'pass');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('#ask-h');
  await page.click('[data-act="ask-close"] >> nth=-1');
  await page.fill('#dump', 'did lunch');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('[data-act="sort-change"]');
  await settle(page);
  assert.match(await page.locator('.home').innerText(), /1 quick question/, 'right after the thought it is there');
  await flip(page, 'hidden');
  await flip(page, 'visible');
  await empty('after closing and opening it');
  // Some phones close and open an app with a pagehide and a pageshow, and say nothing else.
  await page.fill('#dump', 'lamp');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.receipt, .home-note, [data-act="sort-change"]');
  await settle(page);
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await empty('after a pagehide');
  await page.reload();
  await page.waitForSelector('#dump');
  await settle(page);
  await empty('after starting it again');
  await ctx.addInitScript(() => sessionStorage.getItem('back') || (sessionStorage.setItem('back', '1'), localStorage.setItem('keel.lastOpen', new Date(Date.now() - 4 * 86400000).toISOString())));
  await page.reload();
  await page.waitForSelector('#dump');
  await settle(page);
  await empty('after four days away');
  assert.equal(await page.locator('.over-title').count(), 0);

  await page.click('.home-list');
  assert.match(await card(page), /Book the venue/);
  assert.doesNotMatch(await page.locator('#main').innerText(), /Order lunch|late bill/, 'one thing, not the pile');
  assert.match(await page.locator('#main').innerText(), /Away 4 days[\s\S]*1 quick question[\s\S]*Mark lunch as done/, 'what was left open waits here');
  await page.click('[data-act="all"]');
  assert.match(await page.locator('.all').innerText(), /Show one thing[\s\S]*Order lunch/);
  assert.equal(await page.locator('.card').count(), 0, 'one or the other, so nothing is there twice');
  await page.waitForTimeout(420);
  await page.click('.tab[data-view="home"]');
  await page.click('.home-list');
  assert.doesNotMatch(await page.locator('#main').innerText(), /Order lunch/, 'folded again the next time');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a thought still being sorted when the app is closed is told about when it opens again', async () => {
  const api = fakeSheet();
  const claude = fakeClaude();
  claude.delay = 900;
  claude.answer = () => sorted({ title: 'Buy a lamp' });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home', mode: 'work' });
  await page.fill('#dump', 'lamp');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.home-note');
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForSelector('.receipt');
  assert.match(await page.locator('.receipt').innerText(), /Buy a lamp/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// The pages in the one order they have: in the tab row, and under a finger that swipes.
const PAGES = ['home', 'one', 'now', 'waiting', 'deep', 'ahead', 'ledger'];
const TAB_NAMES = ['Home', 'One step', 'Now', 'Waiting', 'Deep', 'Ahead', 'Ledger'];
const PHONES = [[390, 844], [320, 568]];
// A finger on the screen. dx below zero: it moves left.
const finger = async (ctx, page) => {
  const cdp = await ctx.newCDPSession(page);
  const { width, height } = page.viewportSize();
  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  const swipe = async (dx, { dy = 0, x = dx > 0 ? 60 : width - 60, y = Math.round(height / 2), rest = 0 } = {}) => {
    await touch('touchStart', x, y);
    if (rest) await page.waitForTimeout(rest);
    for (let i = 1; i <= 6; i += 1) {
      await touch('touchMove', x + (dx * i) / 6, y + (dy * i) / 6);
      await page.waitForTimeout(16);
    }
    await touch('touchEnd');
    await page.waitForTimeout(420);
  };
  return { swipe, left: (more) => swipe(-180, more), right: (more) => swipe(180, more) };
};
const pageNow = (page) => page.evaluate(() => location.hash.slice(1) || 'home');
const askedTimes = (page) => page.evaluate(() => (JSON.parse(localStorage.getItem('keel.use')) || {}).asked || 0);
const sprungBack = (page) => page.evaluate(() => {
  const el = document.querySelector('.home') || document.querySelector('.one') || document.querySelector('#main');
  return new DOMMatrix(getComputedStyle(el).transform).e;
});

test('a swipe goes through the pages in the order of the tab row: Home on the far left, then the one step, then the lists', async () => {
  for (const [width, height] of PHONES) {
    const api = fakeSheet();
    api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
    const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', touch: true, width, height, init: TALKS });
    const { swipe, left, right } = await finger(ctx, page);
    const size = `${width}x${height}`;
    await settle(page);

    // Home is the far left page. A finger that moves right has nowhere to go, and the page springs back.
    await page.fill('#dump', 'half a thought');
    await right();
    assert.equal(await pageNow(page), 'home', `nothing lies left of Home, ${size}`);
    assert.equal(await page.locator('.home').count(), 1);
    assert.equal(await sprungBack(page), 0, 'it sprang back');
    assert.equal(await askedTimes(page), 0, 'and nothing was asked');
    assert.equal(await page.inputValue('#dump'), 'half a thought');

    // A finger that moves left brings the next page: the one step.
    await left();
    assert.equal(await pageNow(page), 'one', `one swipe from Home, ${size}`);
    assert.match(await page.locator('.one').innerText(), /^Làm gì\?\s+Book the venue\s+Done\s+Not now\s+I’m stuck$/);
    assert.equal(await askedTimes(page), 1, 'the swipe asked for it');
    await right();
    assert.equal(await pageNow(page), 'home', `from the one step a finger that moves right leads to Home, ${size}`);
    assert.equal(await page.inputValue('#dump'), 'half a thought');

    // On through all of them, and the last one springs back.
    await left();
    for (const next of ['now', 'waiting', 'deep', 'ahead', 'ledger', 'ledger']) {
      await left();
      assert.equal(await pageNow(page), next, `left from the page before leads to ${next}, ${size}`);
    }
    assert.equal(await sprungBack(page), 0, 'nothing lies right of the Ledger');
    assert.equal(await page.locator('.tab[aria-current="page"]').getAttribute('data-view'), 'ledger');
    // And back the same way. From Now the page before is the one step: it is shown, and that is not asking for it.
    for (const next of ['ahead', 'deep', 'waiting', 'now', 'one', 'home', 'home']) {
      await right();
      assert.equal(await pageNow(page), next, `right from the page after leads to ${next}, ${size}`);
    }
    assert.equal(await askedTimes(page), 2, 'the two swipes from Home asked, and passing through on the way back from Now did not');
    assert.equal(await page.inputValue('#dump'), 'half a thought', 'what was written on Home waited there');
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('a swipe presses nothing on its way, and scrolling, a rested finger and the edge of the screen are not swipes', async () => {
  const api = fakeSheet();
  api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', touch: true, init: TALKS });
  const { swipe } = await finger(ctx, page);
  await settle(page);
  await swipe(-200);
  await swipe(-200);
  assert.equal(await pageNow(page), 'now');

  await swipe(60, { dy: -200 });
  assert.equal(await pageNow(page), 'now', 'scrolling is not a swipe');
  await swipe(-200, { rest: 600 });
  assert.equal(await pageNow(page), 'now', 'nor is a finger that rested first');
  await swipe(200, { x: 5 });
  assert.equal(await pageNow(page), 'now', 'the edge belongs to the phone');
  await swipe(-200, { x: 385 });
  assert.equal(await pageNow(page), 'now', 'the other edge too');
  const done = await page.locator('[data-act="card-done"]').boundingBox();
  await swipe(-24, { x: done.x + 40, y: done.y + 10 });
  assert.equal(await pageNow(page), 'now', 'too short');
  assert.equal(await page.evaluate(() => document.querySelector('#main').style.transform), '');
  await swipe(-200, { x: done.x + 40, y: done.y + 10 });
  assert.equal(await pageNow(page), 'waiting');
  await settle(page);
  assert.equal(api.open().length, 1, 'the button under the finger was not pressed');

  // The page of the one step lies between two pages now, and keeps the same rule at its edges: there the phone's own
  // way back leads to Home already, and both at once would turn two pages.
  await page.click('.tab[data-view="one"]');
  await page.waitForTimeout(450);
  await swipe(200, { x: 5 });
  assert.equal(await pageNow(page), 'one', 'the left edge of the one step belongs to the phone');
  await swipe(-200, { x: 385 });
  assert.equal(await pageNow(page), 'one', 'and its right edge');
  const first = await page.locator('.one [data-act="card-done"]').boundingBox();
  await swipe(-200, { x: first.x + first.width + 100, y: first.y + 10 });
  assert.equal(await pageNow(page), 'now', 'a swipe that begins further in counts');
  await swipe(200, { x: 60, y: first.y + 10 });
  assert.equal(await pageNow(page), 'one');
  await swipe(200, { x: first.x + 10, y: first.y + 10 });
  assert.equal(await pageNow(page), 'home');
  await settle(page);
  assert.equal(api.open().length, 1, 'Done under the finger was not pressed');

  await page.evaluate(() => { window.__slow = 5000; });
  await page.tap('#home-go');
  await swipe(-200);
  assert.equal(await pageNow(page), 'home', 'not while it listens');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('which way was once learned from the first swipes is not read any more: a stored keel.onward changes nothing', async () => {
  const seen = [];
  for (const onward of [null, -1, 1]) {
    const api = fakeSheet();
    api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
    const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', touch: true, init: onward === null ? null : `localStorage.setItem('keel.onward', '${onward}')` });
    const { left, right } = await finger(ctx, page);
    await settle(page);
    const went = [];
    const arrow = await page.locator('.swipe-hint').evaluateAll((els) => els.map((el) => {
      const { x, width } = el.getBoundingClientRect();
      return [Math.round(x), width, new DOMMatrix(getComputedStyle(el).transform).a];
    }));
    for (const move of [right, left, left, left, right, right, right, right]) {
      await move();
      went.push(await pageNow(page));
    }
    assert.deepEqual(went, ['home', 'one', 'now', 'waiting', 'now', 'one', 'home', 'home'], `with keel.onward ${onward}`);
    seen.push(JSON.stringify([went, arrow]));
    assert.deepEqual(errors, []);
    await ctx.close();
  }
  assert.equal(new Set(seen).size, 1, 'the same pages and the same arrow, whatever is stored');
});

test('one small arrow at the right edge of Home points the way the finger goes to the next page, and is only a sign', async () => {
  for (const [width, height] of PHONES) {
    const api = fakeSheet();
    api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
    const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', touch: true, width, height, init: TALKS });
    await settle(page);
    const arrows = page.locator('.swipe-hint');
    assert.equal(await arrows.count(), 1, 'one, not two');
    assert.equal(await arrows.isVisible(), true);
    assert.equal(await arrows.getAttribute('aria-hidden'), 'true');
    assert.equal(await page.locator('.tabs, .count, .pill').count(), 0, 'Home has nothing else: no row of pages, no count');

    // At the right edge and pointing left, low on the screen, also with a keyboard of 300 px laid over the page.
    const lies = async (bottom, wide = width, on = page) => {
      const a = await on.locator('.swipe-hint').evaluate((el) => {
        const { x, y, width: w, height: h } = el.getBoundingClientRect();
        // The barbs reach furthest up and down, and lie on the side it points to.
        const path = el.querySelector('path');
        const at = path.getScreenCTM();
        const drawn = Array.from({ length: 101 }, (_, i) => path.getPointAtLength((path.getTotalLength() * i) / 100).matrixTransform(at));
        const barb = drawn.reduce((top, point) => (point.y < top.y ? point : top));
        return { x, y, width: w, height: h, way: Math.sign(barb.x - x - w / 2) };
      });
      assert.equal(a.way, -1, 'it points left');
      const gap = wide - a.x - a.width;
      assert.ok(gap >= 4 && gap <= 16, `at the right edge of ${wide}: ${gap}`);
      assert.ok(a.width <= 24, 'small');
      assert.ok(a.y + a.height <= bottom - 4 && a.y + a.height > bottom - 30, `just above ${bottom}`);
      return a;
    };
    await lies(height);
    // On its side Home is narrower than the screen. A page of its own, because turning this one would put its keyboard away.
    const side = await open(fakeSheet(), { view: 'home', mode: 'work', touch: true, width: height, height: width, init: TALKS });
    assert.equal(await side.page.locator('.swipe-hint').count(), 1);
    await lies(width, height, side.page);
    await side.ctx.close();
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--kb', '300px');
      document.documentElement.classList.add('kb-up');
    });
    const a = await lies(height - 300);

    // A tap on it is a tap on the empty page: the box is ready, and nothing opens.
    await page.evaluate(() => document.activeElement.blur());
    await page.touchscreen.tap(a.x + a.width / 2, a.y + a.height / 2);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'dump');
    assert.equal(await page.locator('.home').count(), 1);
    // Where the other arrow was there is nothing: a tap there is a tap on the page too.
    assert.equal(await page.evaluate(([x, y]) => Boolean(document.elementFromPoint(x, y).closest('.swipe-hint')), [width - a.x - a.width / 2, a.y + a.height / 2]), false);

    // Nothing else is on the page while something is written or said, and nothing moves when it goes.
    const before = await page.locator('#home-go').boundingBox();
    await page.fill('#dump', 'half a thought');
    assert.equal(await arrows.isVisible(), false, 'not while something is written');
    assert.deepEqual(await page.locator('#home-go').boundingBox(), before);
    await page.fill('#dump', '');
    assert.equal(await arrows.isVisible(), true);
    await page.evaluate(() => { window.__slow = 5000; });
    await page.tap('#home-go');
    assert.equal(await arrows.isVisible(), false, 'not while it listens');
    await page.tap('#home-go');
    await page.waitForSelector('#home-go[data-state="talk"]');

    // A finger that goes the way it points brings the next page. The other way there is nothing.
    const { swipe } = await finger(ctx, page);
    await swipe(a.way * -170, { x: width / 2, y: a.y });
    assert.equal(await pageNow(page), 'home');
    assert.equal(await arrows.count(), 1);
    await swipe(a.way * 170, { x: width / 2, y: a.y });
    assert.equal(await pageNow(page), 'one');
    assert.equal(await arrows.count(), 0, 'on Home only');
    assert.deepEqual(errors, []);
    await ctx.close();
  }

  const { ctx, page } = await open(fakeSheet(), { view: 'home', mode: 'work' });
  const shown = await page.locator('.swipe-hint').evaluateAll((els) => els.map((el) => getComputedStyle(el).display));
  assert.deepEqual(shown, ['none'], 'nor where there is no finger to swipe with');
  await ctx.close();
});

// The words of each tab, as they lie on the screen.
const tabWords = (page) => page.evaluate(() => {
  const nav = document.querySelector('.tabs').getBoundingClientRect();
  return {
    nav: { left: nav.left, right: nav.right, top: nav.top, bottom: nav.bottom },
    wide: document.documentElement.scrollWidth,
    tabs: [...document.querySelectorAll('.tabs .tab')].map((t) => {
      const range = document.createRange();
      range.selectNodeContents(t);
      const words = range.getBoundingClientRect();
      const box = t.getBoundingClientRect();
      return {
        view: t.dataset.view,
        name: t.firstChild.textContent,
        on: t.getAttribute('aria-current') === 'page' && t.classList.contains('is-on'),
        letters: parseFloat(getComputedStyle(t).fontSize),
        left: words.left, right: words.right, top: words.top, bottom: words.bottom,
        box: { left: box.left, right: box.right, width: box.width, height: box.height },
        cut: t.scrollWidth > t.clientWidth || words.left < box.left - 0.5 || words.right > box.right + 0.5,
      };
    }),
  };
});

test('the row of pages has "One step" second, in the same order on every page that shows it, with that page marked; seven fit 320 px', async () => {
  for (const [width, height] of PHONES) {
    const api = fakeSheet();
    api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
    // A count on Waiting and on Deep, of two digits: the widest the row gets.
    for (let i = 0; i < 11; i += 1) {
      api.add(`Waiting on shop ${i} for a quote`, { day: day(-1), labels: ['work', 'waiting'] });
      api.add(`Write chapter ${i}`, { day: day(0), labels: ['work', 'deep'], minutes: 120, at: AT });
    }
    const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', touch: true, width, height });
    await settle(page);
    assert.equal(await page.locator('.tabs').count(), 0, 'Home has no row');
    await page.tap('.home-list');
    await page.waitForSelector('.tabs');
    for (const view of ['one', 'now', 'waiting', 'deep', 'ahead', 'ledger']) {
      await page.waitForTimeout(450);
      await page.tap(`.tab[data-view="${view}"]`);
      await page.waitForFunction((v) => document.body.dataset.view === v, view);
      const at = `on ${view} at ${width}x${height}`;
      assert.equal(await page.locator('.tabs').count(), 1, `one row ${at}`);
      const row = await tabWords(page);
      assert.deepEqual(row.tabs.map((t) => t.view), PAGES, `the order ${at}`);
      assert.deepEqual(row.tabs.map((t) => t.name), TAB_NAMES, `the names ${at}`);
      assert.deepEqual(row.tabs.filter((t) => t.on).map((t) => t.view), [view], `this page is the one marked ${at}`);
      assert.equal(await page.locator('.tabs [aria-current]').count(), 1);
      assert.equal(await page.locator('.tabs .count').count(), view === 'one' ? 0 : 2, 'the page of the one step shows no counts');
      // No word over another, none cut off, none outside the row, and the page no wider than the screen.
      assert.ok(row.wide <= width, `nothing sticks out ${at}`);
      assert.ok(row.tabs.every((t) => !t.cut), `no word cut off ${at}`);
      assert.ok(row.tabs.every((t) => t.letters >= 14.4 - 0.01), `the letters are as large as they were ${at}`);
      assert.ok(row.tabs[0].left >= row.nav.left + 2 && row.tabs.at(-1).right <= row.nav.right - 2, `inside the row ${at}`);
      assert.ok(row.tabs.every((t) => t.top >= row.nav.top && t.bottom <= row.nav.bottom), `not taller than the row ${at}`);
      row.tabs.slice(1).forEach((t, i) => assert.ok(t.left - row.tabs[i].right >= 4, `${row.tabs[i].name} and ${t.name} keep ${(t.left - row.tabs[i].right).toFixed(1)} px between them ${at}`));
      // Each is large enough for a finger, 44 px wide and high, and none lies over the next or outside the screen.
      row.tabs.forEach((t) => assert.ok(t.box.width >= 44 && t.box.height >= 44, `${t.name} is ${t.box.width.toFixed(1)} by ${t.box.height.toFixed(1)} px ${at}`));
      row.tabs.slice(1).forEach((t, i) => assert.ok(t.box.left >= row.tabs[i].box.right - 0.01, `${row.tabs[i].name} and ${t.name} do not lie over each other ${at}`));
      assert.ok(row.tabs[0].box.left >= 0 && row.tabs.at(-1).box.right <= width + 0.01, `the row ends at ${row.tabs.at(-1).box.right.toFixed(2)} px ${at}`);
    }

    // On the page of the one step the row lies under the page, and nothing of the page under the row.
    await page.waitForTimeout(450);
    await page.tap('.tab[data-view="one"]');
    await page.waitForSelector('.one');
    const one = await page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const o = document.querySelector('.one');
      return {
        page: box('.one').bottom, row: box('.tabs').top, rowEnd: box('.tabs').bottom,
        buttons: [...document.querySelectorAll('.one-do > button')].map((b) => b.getBoundingClientRect().bottom),
        scrolls: o.scrollHeight > o.clientHeight,
        hit: [...document.querySelectorAll('.one-step, .one-do > button')].every((b) => { const r = b.getBoundingClientRect(); return b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); }),
      };
    });
    assert.ok(one.page <= one.row + 0.5, 'the page ends where the row begins');
    assert.equal(Math.round(one.rowEnd), height, 'the row is at the bottom');
    assert.ok(one.buttons.every((b) => b <= one.row - 8), 'the buttons stand clear of it');
    assert.equal(one.scrolls, false, `nothing to scroll for at ${width}x${height}`);
    assert.equal(one.hit, true, 'the step and its buttons are not covered');
    assert.deepEqual(errors, []);
    await ctx.close();
  }

  // With letters twice as large the seven are still on the screen, on the lists and on the page of the one step.
  // And with a count on Waiting and on Deep, of two digits, which is the widest the row gets.
  const api = fakeSheet();
  api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
  for (let i = 0; i < 11; i += 1) {
    api.add(`Waiting on shop ${i} for a quote`, { day: day(-1), labels: ['work', 'waiting'] });
    api.add(`Write chapter ${i}`, { day: day(0), labels: ['work', 'deep'], minutes: 120, at: AT });
  }
  const { ctx, page } = await open(api, { view: 'now', mode: 'work', width: 320, height: 568 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
  for (const view of ['now', 'waiting', 'deep', 'ahead', 'ledger', 'one']) {
    await page.click(`.tab[data-view="${view}"]`);
    await page.waitForTimeout(450);
    const row = await tabWords(page);
    assert.deepEqual(await page.locator('.tabs .count').allInnerTexts(), view === 'one' ? [] : ['11', '11'], `the counts are shown with large letters on ${view}`);
    assert.ok(row.tabs[0].left >= 0 && row.tabs.at(-1).right <= 320 && row.tabs.every((t) => !t.cut), `every tab can be reached with large letters on ${view}`);
    assert.ok(row.tabs[0].box.left >= 0 && row.tabs.at(-1).box.right <= 320.01 && row.wide <= 320, `the row ends at ${row.tabs.at(-1).box.right.toFixed(2)} px with large letters on ${view}`);
    row.tabs.forEach((t) => assert.ok(t.box.width >= 44 && t.box.height >= 44, `${t.name} is ${t.box.width.toFixed(1)} px wide with large letters on ${view}`));
    const counts = await page.locator('.tabs .count').evaluateAll((all) => all.map((c) => { const r = c.getBoundingClientRect(); const b = c.closest('.tab').getBoundingClientRect(); return r.left >= b.left && r.right <= b.right && r.top >= b.top && r.bottom <= b.bottom; }));
    assert.ok(counts.every(Boolean), `each count is inside its tab with large letters on ${view}`);
    row.tabs.slice(1).forEach((t, i) => assert.ok(t.left - row.tabs[i].right >= 4, `${row.tabs[i].name} and ${t.name} apart with large letters on ${view}`));
  }
  for (const act of ['card-done', 'card-rest', 'one-stuck']) {
    const clear = await page.locator(`.one [data-act="${act}"]`).evaluate((b) => {
      b.scrollIntoView({ block: 'nearest' });
      const r = b.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= document.querySelector('.tabs').getBoundingClientRect().top + 1 && b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    });
    assert.equal(clear, true, `${act} can be reached above the row with large letters`);
  }
  await ctx.close();
});

test('the tab "One step" asks for the one step as the swipe does, and the row leads away from it', async () => {
  const USED = { asked: 4, taken: 1, ignored: 3, offered: 5, day: day(-1) };
  const begin = `localStorage.getItem('keel.use') || localStorage.setItem('keel.use', ${JSON.stringify(JSON.stringify(USED))})`;
  const used = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('keel.use')));
  const state = (page) => page.evaluate(() => ({ hash: location.hash, spare: Boolean(history.state && history.state.spare), view: document.body.dataset.view }));

  // By the swipe, for comparison.
  const a = fakeSheet();
  a.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
  const swiped = await open(a, { view: 'home', mode: 'work', touch: true, init: begin });
  await settle(swiped.page);
  await (await finger(swiped.ctx, swiped.page)).left();
  assert.equal(await pageNow(swiped.page), 'one');
  const bySwipe = await used(swiped.page);
  assert.deepEqual([bySwipe.asked, bySwipe.taken, bySwipe.ignored], [5, 1, 3], 'a swipe counts as asking, and says nothing about the line on Home');
  await swiped.ctx.close();

  // By the tab, from a list.
  const api = fakeSheet();
  const task = api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
  api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 10 } });
  const { ctx, page, errors } = await open(api, { view: 'waiting', mode: 'work', init: begin });
  await page.click('.tab[data-view="one"]');
  await page.waitForSelector('.one');
  assert.deepEqual(await state(page), { hash: '#one', spare: false, view: 'one' });
  assert.match(await page.locator('.one').innerText(), /^Làm gì\?\s+Book the venue\s+Done\s+Not now\s+I’m stuck$/);
  assert.deepEqual(await used(page), bySwipe, 'the tab counts exactly as the swipe does');
  await page.waitForTimeout(450);
  await page.click('.tab[data-view="one"]');
  assert.equal((await used(page)).asked, 5, 'a tap on the tab of the page that is open asks nothing');
  assert.match(await stepText(page), /Book the venue/);

  // The row leads on to a list, and back here the same step is asked for again.
  await page.click('.tab[data-view="ahead"]');
  await page.waitForSelector('.view-ahead');
  assert.equal(await page.locator('.one').count(), 0);
  await page.waitForTimeout(450);
  await page.click('.tab[data-view="one"]');
  await page.waitForSelector('.one');
  assert.equal((await used(page)).asked, 6);

  // Home from here is as empty as when the app opens, as after a swipe back or the words at the top.
  await page.waitForTimeout(450);
  await page.click('.tab[data-view="home"]');
  await page.waitForSelector('.home');
  assert.deepEqual(await state(page), { hash: '', spare: true, view: 'home' });
  assert.equal(await page.locator('.tabs').count(), 0);
  await page.goBack();
  await page.waitForSelector('.view-ahead');
  assert.equal(await page.locator('.one').count(), 0, 'Back never brings up the one step');

  // Done there leaves as it did: the task is finished, and the page is Home.
  await page.waitForTimeout(450);
  await page.click('.tab[data-view="one"]');
  await page.waitForSelector('.one');
  await page.waitForTimeout(450);
  await page.click('.one [data-act="card-done"]');
  await page.waitForSelector('.home');
  assert.equal(await onHome(page), true);
  await settle(page);
  assert.deepEqual(api.open().map((t) => t.id).includes(task.id), false, 'Done finished it');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('once a thought is saved a line offers to ask, and leads to one thing on an empty page', async () => {
  const api = fakeSheet();
  const first = api.add('Book the venue for the spring party', { day: day(0), labels: ['work'], at: AT, step: 'Open the booking page of the hall' });
  api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 10 } });
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Water the plants', day: day(3) });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', claude, init: withKey() });
  await settle(page);
  assert.equal((await page.locator('.home').innerText()).trim(), '', 'the page opens empty');
  await page.fill('#dump', 'water the plants');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.what-now');
  assert.equal(await page.locator('.what-now').innerText(), 'Show me one step');
  assert.doesNotMatch(await page.locator('.home').innerText(), /venue|chairs/, 'it names nothing');

  await page.type('#dump', 'a');
  assert.equal(await page.locator('.what-now').isVisible(), false, 'the first letter takes it away');
  await page.fill('#dump', '');
  assert.equal(await page.locator('.what-now').isVisible(), true);

  await page.click('.what-now');
  await page.waitForSelector('.one');
  assert.equal(await page.locator('.one-step').innerText(), 'Open the booking page of the hall');
  assert.doesNotMatch(await page.locator('body').innerText(), /spring party|chairs|\d/, 'no task name, no other task and no number');
  await page.waitForTimeout(450);
  await page.click('.one-step');
  assert.match(await page.locator('.one-about').innerText(), /Book the venue for the spring party/);

  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  assert.equal((await page.locator('.home').innerText()).trim(), '', 'Not now leads back to the empty page');
  assert.match(await page.locator('.toast').innerText(), /^It rests for 3 hours\.\s*Undo$/, 'and says so, without a word of what');
  assert.equal(first.checked, false);
  await page.waitForTimeout(450);
  await page.click('[data-act="undo"]');
  await page.waitForSelector('.one');
  assert.equal(await page.locator('.one-step').innerText(), 'Open the booking page of the hall', 'Undo brings it back');
  await page.waitForTimeout(450);
  await page.click('.one-write');
  await page.waitForSelector('#dump');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'dump', 'a thought that comes up has a place to go, in one tap');
  assert.equal((await page.locator('.home').innerText()).trim(), '');
  await page.goBack().catch(() => {});
  assert.equal(await page.locator('.one').count(), 0, 'Back does not bring it up again');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the page asks "Làm gì?" and it can be asked back, typed or at the end of a thought', async () => {
  const api = fakeSheet();
  const venue = api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  await settle(page);
  await page.fill('#dump', 'làm gì?');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.one');
  assert.equal(await page.locator('.one-step').innerText(), 'Book the venue');
  assert.equal(api.open().length, 1, 'the question is not kept as a thought');
  await page.keyboard.press('b'); // a thought comes up while it is open
  await page.waitForSelector('#dump');
  assert.equal(await page.inputValue('#dump'), 'b', 'it starts on the empty page, first letter included');

  await page.fill('#dump', 'Buy oat milk, that’s all, what now?');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.one');
  await settle(page);
  assert.deepEqual(api.open().map((t) => t.content).sort(), ['Book the venue', 'Buy oat milk']);

  await page.click('[data-act="card-done"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(venue.checked, true);
  assert.doesNotMatch(await page.locator('.home').innerText(), /what now|oat milk/i, 'finishing brings no new offer');
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(venue.checked, false);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"Make it smaller" gives a smaller way in for today, and Done then finishes only that', async () => {
  const api = fakeSheet();
  const letter = api.add('Answer the letter from the council', { day: day(0), labels: ['personal'], at: AT, step: 'Write the first paragraph' });
  const claude = fakeClaude();
  const steps = ['Open the letter on the desk', 'Open the letter on the desk.']; // the second time it has nothing better
  claude.answer = () => ({ text: JSON.stringify({ step: steps.shift() }) });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', claude, init: withKey() });
  await settle(page);
  const before = api.writes().length;
  await page.fill('#dump', 'what now?');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.one');
  await page.waitForTimeout(450);
  await makeSmaller(page);
  await page.waitForFunction(() => /Open the letter/.test(document.querySelector('.one-step').innerText));
  await page.waitForTimeout(450);
  await makeSmaller(page);
  await page.waitForFunction(() => /^Two minutes, then stop: Open the letter on the desk$/.test(document.querySelector('.one-step').innerText), null, { timeout: 5000 });
  // It never gets bigger again, and there it ends: "Get it moving" does not offer it any more.
  await page.waitForTimeout(450);
  await page.click('[data-act="one-stuck"]');
  await page.waitForSelector('.sheet.moving');
  assert.deepEqual(await whyTexts(page), ['Pass it to someone', 'More ways', 'Not today']);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  assert.match(await stepText(page), /^Two minutes, then stop: /, '"I’m stuck", closed again, changed nothing');
  await settle(page);
  assert.equal(api.writes().length, before, 'nothing on the list changes');

  await page.waitForTimeout(450);
  await page.click('[data-act="card-done"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(letter.checked, false, 'one tap, no question, and only the small bit is done');
  assert.equal(api.writes().length, before);
  assert.match(await page.locator('.toast').innerText(), /The rest stays on your list/);
  await page.click('[data-act="toast-more"]');
  await settle(page);
  assert.equal(letter.checked, true, 'when that was all of it, one more tap says so');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('one step of something long, alone on its page: Done is one tap, and Undo puts it back', async () => {
  const api = fakeSheet();
  const t = api.add('Write the report', { day: day(0), labels: ['work', 'deep'], minutes: 120, step: 'Open the old one', stepMinutes: 5, at: { ...AT, focus: 80 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  await settle(page);
  const ask = async () => {
    await page.fill('#dump', 'show me one step');
    await page.press('#dump', 'Enter');
    await page.waitForSelector('.one');
    await page.waitForTimeout(450);
  };
  await ask();
  await page.click('[data-act="card-done"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.equal(t.checked, false);
  assert.equal(api.rows().get(t.id).step, '', 'the step is done');
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(api.rows().get(t.id).step, 'Open the old one');
  await ask();
  await page.click('[data-act="card-done"]');
  await page.waitForSelector('.toast');
  await page.waitForTimeout(450);
  await page.click('[data-act="toast-more"]');
  await settle(page);
  assert.equal(t.checked, true);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"That’s all" is answered and not kept as a thought', async () => {
  const api = fakeSheet();
  api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  await settle(page);
  await page.fill('#dump', 'That’s all.');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.home-note');
  await settle(page);
  assert.equal(api.open().length, 1);
  assert.match(await page.locator('.home').innerText(), /^It’s all kept\.\s+Show me one step$/);
  await page.type('#dump', 'x');
  assert.equal(await page.locator('.home-note').isVisible(), false);
  await page.fill('#dump', '');
  await flip(page, 'hidden');
  await flip(page, 'visible', 3);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// What the one thing must never do. Each of these went wrong once.
const askNow = async (page) => {
  await page.fill('#dump', 'what now?');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.one');
  await page.waitForTimeout(450);
};
const stepText = (page) => page.locator('.one-step').innerText();
const onHome = (page) => page.evaluate(() => document.body.dataset.view === 'home' && !document.querySelector('.one'));
const elsewhere = async (page, api, t, change) => {
  api.change(t.id, change);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await settle(page);
};

// Another day: what was put aside is back and the day's run of cards starts again. What "Not now" was said to is still counted.
// counts: how often "Not now" has been said by then to the step a task shows, { task id: times }
const restOver = (page, counts = {}) => page.evaluate((said) => {
  const m = JSON.parse(localStorage.getItem('keel.card'));
  const skips = { ...m.skips };
  for (const [id, n] of Object.entries(said)) skips[id] = { ...skips[id], n, day: m.day };
  localStorage.setItem('keel.card', JSON.stringify({ ...m, rest: {}, last: [], skips }));
}, counts);
// Only this one is back, as when its 3 hours are over.
const awake = (page, id) => page.evaluate((task) => {
  const m = JSON.parse(localStorage.getItem('keel.card'));
  const rest = { ...m.rest };
  delete rest[task];
  localStorage.setItem('keel.card', JSON.stringify({ ...m, rest, last: [] }));
}, id);
const saidNotNow = (page, id) => page.evaluate((task) => (((JSON.parse(localStorage.getItem('keel.card')) || {}).skips || {})[task] || { n: 0 }).n, id);
// The step those were said to.
const countedFor = (page, id) => page.evaluate((task) => (((JSON.parse(localStorage.getItem('keel.card')) || {}).skips || {})[task] || {}).step, id);
const resting = (page, id) => page.evaluate((task) => Boolean(((JSON.parse(localStorage.getItem('keel.card')) || {}).rest || {})[task]), id);
const restsUntil = (page, id) => page.evaluate((task) => Date.parse(JSON.parse(localStorage.getItem('keel.card')).rest[task]), id);
const whyTexts = (page) => page.locator('.sheet button').allInnerTexts();
// How often "Get it moving" came up after a second "Not now", and what was chosen, for the answers it had before it
// got its name: made smaller, waiting, dropped, skipped this time, another day, just not now.
const whyCounts = (page) => page.evaluate(() => {
  const u = JSON.parse(localStorage.getItem('keel.use')) || {};
  return ['why', 'whyBig', 'whyWaiting', 'whyDropped', 'whySkipped', 'whyDay', 'whyNotNow'].map((k) => u[k] || 0);
});
// What the Ledger calls "put aside".
const putAside = (page) => page.evaluate(() => (JSON.parse(localStorage.getItem('keel.use')) || {}).rested || 0);
// "Not now" was said once before to the step each of these shows, so the next one asks.
const saidOnce = (...tasks) => `localStorage.getItem('keel.card') || localStorage.setItem('keel.card', JSON.stringify({ day: '${day(0)}', skips: ${JSON.stringify(Object.fromEntries(tasks.map((t) => [t.id, { n: 1, day: day(0), step: t.step || t.content }])))} }))`;
// For a second after it comes up, a sheet of "Get it moving" takes no tap.
const quiet = (page) => page.waitForTimeout(1100);
// The four answers of "Not today" are one row further in: from "Get it moving" once it takes taps, or as soon as it is up.
const toNotToday = async (page) => {
  await page.click('.sheet [data-act="move-nottoday"]');
  await page.waitForFunction(() => document.querySelector('.sheet h2').innerText === 'Not today');
  await quiet(page);
};
const notToday = async (page) => {
  await quiet(page);
  await toNotToday(page);
};
// "Make it smaller" left the row of buttons: it is "I'm stuck", and then that row.
const makeSmaller = async (page) => {
  await page.click('[data-act="one-stuck"]');
  await page.waitForSelector('.sheet.moving');
  await quiet(page);
  await page.click('.sheet [data-act="move-smaller"]');
};
const sheetHead = (page) => page.locator('.sheet h2').innerText();
const inert = (page) => page.evaluate(() => document.querySelector('#app').inert);

test('the second "Not now" to the same step brings up "Get it moving", and no choice there is just "Not now"', async () => {
  const api = fakeSheet();
  const venue = api.add('Book the venue for the spring party', { day: day(0), labels: ['work'], step: 'Open the booking page of the hall', stepMinutes: 3, minutes: 30, at: { ...AT, impact: 90 } });
  api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 20 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  await settle(page);
  const before = api.writes().length;

  await askNow(page);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  assert.equal(await page.locator('.sheet').count(), 0, 'the first time it only rests');
  assert.match(await page.locator('.toast').innerText(), /^It rests for 3 hours\.\s*Undo$/);
  assert.deepEqual([await saidNotNow(page, venue.id), await countedFor(page, venue.id)], [1, 'Open the booking page of the hall'], 'counted for the step it showed');

  await restOver(page);
  await askNow(page);
  assert.equal(await stepText(page), 'Open the booking page of the hall');
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet');
  assert.equal(await sheetHead(page), 'Get it moving');
  assert.equal(await page.locator('.toast').count(), 0, 'the Undo of the "Not now" before is gone: it would put that one back under the sheet');
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Book the venue for the spring party');
  assert.deepEqual(await whyTexts(page), ['Pass it to someone', 'Make it smaller', 'More ways', 'Not today']);
  assert.doesNotMatch(await page.locator('.sheet').innerText(), /chairs|\d/, 'no other task and no number');
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'one', 'the step is still behind it');
  // "Not now" has taken effect by now. The question is an extra on top of it.
  assert.equal(await resting(page, venue.id), true);
  assert.equal(await saidNotNow(page, venue.id), 2);
  assert.equal(await putAside(page), 2);
  assert.deepEqual(await whyCounts(page), [1, 0, 0, 0, 0, 0, 1], 'until a choice takes its place, it stands as "just not now"');

  // "Not today" holds what the question had before: waiting, dropping, another day, and just not now.
  await notToday(page);
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Book the venue for the spring party');
  assert.deepEqual(await whyTexts(page), ['I am waiting on someone for this', 'Drop it. I will not do this.', 'It’s for another day', 'Just not now']);
  assert.doesNotMatch(await page.locator('.sheet').innerText(), /chairs|\d/);
  assert.deepEqual(await whyCounts(page), [1, 0, 0, 0, 0, 0, 1], 'looking at the answers is not one');
  await page.click('.sheet [data-act="close-sheet"]');
  await page.waitForSelector('#dump');
  assert.equal(await onHome(page), true);
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.match(await page.locator('.toast').innerText(), /^It rests for 3 hours\.\s*Undo$/);
  await settle(page);
  assert.equal(api.writes().length, before, 'nothing on the list changed');
  assert.equal(await putAside(page), 2, 'closing it adds nothing: it rested already');
  assert.deepEqual(await whyCounts(page), [1, 0, 0, 0, 0, 0, 1]);

  // The third time it does not ask, and no later time does: it asks once.
  await restOver(page);
  await askNow(page);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  assert.equal(await page.locator('.sheet').count(), 0, 'not every time');
  for (const times of [3, 4, 5, 6, 12]) {
    await restOver(page, { [venue.id]: times });
    await askNow(page);
    await page.click('[data-act="card-rest"]');
    await page.waitForSelector('#dump');
    assert.equal(await page.locator('.sheet').count(), 0, `said ${times} times before`);
  }

  // The count is at one again, as after a step done and one more "Not now": the next one asks.
  // Escape or a tap beside the question is "Just not now" too.
  await restOver(page, { [venue.id]: 1 });
  const aside = await putAside(page);
  await askNow(page);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');
  assert.equal(await onHome(page), true);
  assert.match(await page.locator('.toast').innerText(), /^It rests for 3 hours/);
  assert.equal(await saidNotNow(page, venue.id), 2);
  assert.equal(await putAside(page), aside + 1);

  // Undo puts back the step, and takes that "Not now" back: it does not rest, it is not counted as put aside, and
  // said again it is the second one again, and asks.
  await page.waitForTimeout(450);
  await page.click('[data-act="undo"]');
  await page.waitForSelector('.one');
  assert.equal(await stepText(page), 'Open the booking page of the hall');
  assert.equal(await saidNotNow(page, venue.id), 1);
  assert.equal(await resting(page, venue.id), false);
  assert.equal(await putAside(page), aside);
  await page.waitForTimeout(450);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet');
  await quiet(page);
  await page.click('.scrim', { position: { x: 5, y: 5 } });
  await page.waitForSelector('#dump');
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.equal(venue.checked, false);

  // That one stands, so the count is past the question once more.
  assert.equal(await saidNotNow(page, venue.id), 2);
  await restOver(page);
  await askNow(page);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  assert.equal(await page.locator('.sheet').count(), 0);
  await settle(page);
  assert.equal(api.writes().length, before);
  assert.deepEqual(await whyCounts(page), [3, 0, 0, 0, 0, 0, 3], 'asked three times, and each time left without an answer');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving: "Not now" has taken effect before any answer: left by Back, put away, reloaded, another list opened or closed, the step rests and is not asked about again', async () => {
  const api = fakeSheet();
  const titles = ['Book the venue', 'Order the chairs', 'Buy soap', 'Water the plants', 'Sweep the yard'];
  const [venue, chairs, soap, plants, yard] = titles.map((t, i) => api.add(t, { day: day(0), labels: ['work'], at: { ...AT, impact: 90 - 15 * i } }));
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: saidOnce(venue, chairs, soap, plants, yard) });
  await settle(page);
  const before = api.writes().length;
  let aside = 0;
  let came = 0;
  // Says "Not now" for the second time. As soon as the question shows, the step rests: for 3 hours from the tap,
  // counted as put aside, and as "just not now" until an answer takes that place.
  const ask = async (t) => {
    await askNow(page);
    assert.equal(await stepText(page), t.content);
    const from = await page.evaluate(() => Date.now());
    await page.click('[data-act="card-rest"]');
    await page.waitForSelector('.sheet.moving');
    const to = await page.evaluate(() => Date.now());
    aside += 1;
    came += 1;
    const until = await restsUntil(page, t.id);
    assert.ok(until >= from + 3 * 3600000 && until <= to + 3 * 3600000, `${t.content}: it rests 3 hours from the tap`);
    assert.equal(await saidNotNow(page, t.id), 2);
    assert.equal(await putAside(page), aside, `${t.content}: put aside, whatever becomes of the question`);
    assert.deepEqual(await whyCounts(page), [came, 0, 0, 0, 0, 0, came]);
    return until;
  };
  // Its 3 hours over, the next "Not now" to the same step only rests it: the question does not come again.
  const notAgain = async (t) => {
    assert.equal(await resting(page, t.id), true, `${t.content} rests`);
    assert.equal(await saidNotNow(page, t.id), 2);
    assert.equal(await putAside(page), aside, `${t.content}: leaving the question added nothing`);
    await awake(page, t.id);
    await askNow(page);
    assert.equal(await stepText(page), t.content);
    await page.click('[data-act="card-rest"]');
    await page.waitForSelector('#dump');
    aside += 1;
    assert.equal(await page.locator('.sheet').count(), 0, `${t.content}: not asked about again`);
    assert.equal(await saidNotNow(page, t.id), 3);
  };

  // The phone's Back button.
  await ask(venue);
  await page.goBack();
  await page.waitForSelector('#dump');
  assert.equal(await onHome(page), true);
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.equal(await page.locator('.toast').count(), 0, 'without a word about it');
  assert.equal(await inert(page), false);
  await notAgain(venue);

  // The phone put away for some minutes with the question open.
  const until = await ask(chairs);
  await page.waitForTimeout(1500);
  await flip(page, 'hidden');
  await flip(page, 'visible', 5);
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(await onHome(page), true);
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.equal(await restsUntil(page, chairs.id), until, 'the time away changed nothing about it');
  await notAgain(chairs);

  // The page thrown away while the phone was in a pocket, and loaded anew.
  await ask(soap);
  await flip(page, 'hidden');
  await page.reload();
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(await onHome(page), true);
  assert.deepEqual(await whyCounts(page), [came, 0, 0, 0, 0, 0, came]);
  await notAgain(soap);

  // Another list opened by its address.
  await ask(plants);
  await page.evaluate(() => {
    location.hash = '#ledger';
  });
  await page.waitForFunction(() => document.body.dataset.view === 'ledger');
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.equal(await inert(page), false);
  await toHome(page);
  await notAgain(plants);

  // "It's for another day", and then no day: closed, it is "Just not now", with the Undo of that "Not now".
  await ask(yard);
  await notToday(page);
  await page.click('.sheet [data-act="why-day"]');
  await page.waitForFunction(() => document.querySelector('.sheet h2').innerText === 'Which day?');
  assert.deepEqual(await whyCounts(page), [came, 0, 0, 0, 0, 0, came], 'not "for another day" before a day is given');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');
  assert.equal(await onHome(page), true);
  assert.match(await page.locator('.toast').innerText(), /^It rests for 3 hours\.\s*Undo$/);
  assert.equal(await resting(page, yard.id), true);
  assert.equal(await saidNotNow(page, yard.id), 2);
  assert.equal(yard.due.date, day(0), 'no day was given');
  await page.waitForTimeout(450);
  await page.click('[data-act="undo"]');
  await page.waitForSelector('.one');
  aside -= 1;
  assert.equal(await stepText(page), 'Sweep the yard');
  assert.equal(await resting(page, yard.id), false);
  assert.equal(await saidNotNow(page, yard.id), 1);
  assert.equal(await putAside(page), aside, 'Undo takes it out of what was put aside');

  assert.deepEqual(await whyCounts(page), [5, 0, 0, 0, 0, 0, 5], 'each of the five is "just not now"');
  await settle(page);
  assert.equal(api.writes().length, before, 'nothing on the list changed');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving: for one second after it comes up nothing in it takes a tap, and the same goes for "Not today" and the day sheet behind it', async () => {
  const api = fakeSheet();
  const venue = api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: saidOnce(venue) });
  await settle(page);
  await askNow(page);
  // The page's clock is held, so that the test says exactly how long ago something came up.
  await page.evaluate(() => {
    const t = Date.now();
    window.clockAt = (ms) => {
      Date.now = () => t + ms;
    };
    window.clockAt(0);
  });
  const clockAt = (ms) => page.evaluate((to) => window.clockAt(to), ms);
  const tapAll = async (buttons) => {
    for (const b of buttons) await page.click(`.sheet ${b}`);
    await page.click('.scrim', { position: { x: 5, y: 5 } });
  };
  const untouched = async (head, ms) => {
    assert.equal(await sheetHead(page), head, `${ms} ms`);
    assert.equal(await stepText(page), 'Book the venue', `${ms} ms: nothing was made smaller`);
    assert.deepEqual([venue.checked, venue.labels.includes('waiting'), venue.due.date], [false, false, day(0)], `${ms} ms`);
    assert.deepEqual(await whyCounts(page), [1, 0, 0, 0, 0, 0, 1], `${ms} ms`);
  };

  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet.moving');
  // A double tap is over within half a second. 400 ms is what the app's other sheets wait.
  for (const ms of [0, 400, 999]) {
    await clockAt(ms);
    await tapAll(['[data-act="move-pass"]', '[data-act="move-smaller"]', '[data-act="move-ways"]', '[data-act="move-nottoday"]']);
    await untouched('Get it moving', ms);
  }
  await clockAt(1000);
  await page.click('.sheet [data-act="move-nottoday"]');
  await page.waitForFunction(() => document.querySelector('.sheet h2').innerText === 'Not today');
  // "Not today" came up under the same finger, a second after "Get it moving".
  for (const ms of [1000, 1400, 1999]) {
    await clockAt(ms);
    await tapAll(['[data-act="waiting"]', '[data-act="drop"]', '[data-act="why-day"]', '[data-act="close-sheet"]']);
    await untouched('Not today', ms);
  }
  await clockAt(2000);
  await page.click('.sheet [data-act="why-day"]');
  await page.waitForFunction(() => document.querySelector('.sheet h2').innerText === 'Which day?');
  // And the day sheet a second after that.
  for (const ms of [2000, 2400, 2999]) {
    await clockAt(ms);
    await tapAll(['[data-days="1"]', '[data-days="3"]', '[data-days="7"]']);
    await untouched('Which day?', ms);
  }
  await clockAt(3000);
  await page.click('.sheet [data-days="1"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(venue.due.date, day(1));
  assert.deepEqual(await whyCounts(page), [1, 0, 0, 0, 0, 1, 0]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving: nothing that changes the task lies where "Not now" was, on a small, a low or a wide screen, and tapping there again changes nothing', async () => {
  for (const [width, height] of [[390, 844], [320, 568], [300, 440], [240, 480], [800, 360], [1280, 400]]) {
    const size = `${width}x${height}`;
    const api = fakeSheet();
    const hall = api.add('Book the hall', { day: day(0), labels: ['work'], at: AT });
    const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', width, height, init: saidOnce(hall) });
    await settle(page);
    const before = api.writes().length;
    await askNow(page);
    const spot = await page.locator('[data-act="card-rest"]').boundingBox();
    const [x, y] = [spot.x + spot.width / 2, spot.y + spot.height / 2];
    await page.mouse.dblclick(x, y);
    await page.waitForSelector('.sheet.moving');
    assert.equal(await sheetHead(page), 'Get it moving', `${size}: the second half of the double tap did nothing`);
    // What a finger on that spot reaches now.
    const under = await page.evaluate((b) => {
      const acts = new Set();
      for (let i = 0; i <= 8; i += 1) {
        for (let j = 0; j <= 4; j += 1) {
          const el = document.elementFromPoint(b.x + 1 + ((b.width - 2) * i) / 8, b.y + 1 + ((b.height - 2) * j) / 4);
          const hit = el && el.closest('[data-act]');
          acts.add(hit ? hit.dataset.act : '');
        }
      }
      return [...acts];
    }, spot);
    // Beside the sheet, on a wide screen, a tap closes it: that is "Just not now", which the step is already.
    assert.deepEqual(under.filter((a) => !['', 'close-sheet', 'move-ways', 'move-nottoday'].includes(a)), [], `${size}: only what leads on or closes, and changes nothing`);
    // That is so by the order of the rows alone: the last two only lead on, and nothing had to move.
    const lifted = await page.evaluate(() => document.querySelector('.sheet.moving').style.getPropertyValue('--lift') !== '');
    assert.equal(lifted, false, `${size}: the last two rows are where "Not now" was, or nothing is`);
    const last = await page.locator('.sheet [data-act="move-nottoday"]').boundingBox();
    assert.ok(last.y >= 0 && last.y + last.height <= height, `${size}: "Not today" is in sight without scrolling`);
    const head = await page.locator('.sheet h2').boundingBox();
    assert.ok(head.y + head.height > 0, `${size}: the question can be read`);
    // Once the question takes taps, a tap on the spot still changes nothing about the task.
    await quiet(page);
    await page.mouse.click(x, y);
    await settle(page);
    assert.equal(api.writes().length, before, `${size}: nothing on the list changed`);
    assert.deepEqual([hall.checked, hall.labels.includes('waiting'), hall.due.date], [false, false, day(0)], size);
    assert.deepEqual((await whyCounts(page)).slice(1, 5), [0, 0, 0, 0], `${size}: not made smaller, not waiting, not dropped, not skipped`);
    assert.deepEqual(errors, [], size);
    await ctx.close();
  }
});

test('get it moving: while it is open, keys and the page behind it do nothing, and the keyboard is in the question and then back where it was', async () => {
  const api = fakeSheet();
  const rent = api.add('Pay the rent', { day: day(0), labels: ['work'], every: 'every month', at: { ...AT, impact: 90 } });
  const letter = api.add('Answer the letter', { day: day(0), labels: ['work'], step: 'Write the first paragraph', at: { ...AT, impact: 50 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: saidOnce(rent, letter) });
  const logged = [];
  page.on('console', (m) => {
    if (m.type() === 'error') logged.push(m.text());
  });
  await settle(page);
  const before = api.writes().length;
  const focusOn = () => page.evaluate(() => {
    const el = document.activeElement;
    return el.dataset.act || (el.classList.contains('sheet') ? 'the question' : el.id || el.tagName);
  });

  await askNow(page);
  assert.equal(await stepText(page), 'Pay the rent');
  await page.focus('[data-act="card-rest"]');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.sheet.moving');
  assert.equal(await focusOn(), 'the question');
  assert.equal(await inert(page), true);
  assert.equal(await page.evaluate(() => {
    const s = document.querySelector('.sheet');
    return `${s.getAttribute('role')}, ${s.getAttribute('aria-modal')}, ${document.getElementById(s.getAttribute('aria-labelledby')).innerText}`;
  }), 'dialog, true, Get it moving');

  // Done, behind it, cannot be reached with the keyboard.
  await page.evaluate(() => document.querySelector('[data-act="card-done"]').focus());
  assert.equal(await focusOn(), 'the question');
  await page.keyboard.press('Enter');
  // The page's own keys: a new thought, Tell Claude, and a letter, which elsewhere goes to the empty page.
  for (const key of ['n', '/', 'c', 'x']) {
    await page.keyboard.press(key);
    assert.equal(await page.locator('.sheet.moving').count(), 1, `the key ${key}`);
    assert.equal(await page.locator('#claude-key-form, #claude-text, .claude-sheet').count(), 0, `the key ${key}`);
    assert.equal(await page.evaluate(() => document.body.dataset.view), 'one', `the key ${key}`);
    assert.equal(await focusOn(), 'the question', `the key ${key}`);
  }
  // Tab goes through the answers and never to the page behind.
  const stops = [];
  for (let i = 0; i < 8; i += 1) {
    await page.keyboard.press('Tab');
    stops.push(await page.evaluate(() => (document.activeElement.closest('#app') ? 'the page behind' : document.activeElement.innerText || '')));
  }
  assert.equal(stops.includes('the page behind'), false);
  assert.deepEqual(stops.slice(0, 4), ['Pass it to someone', 'Make it smaller', 'More ways', 'Not today']);
  await settle(page);
  assert.deepEqual([rent.checked, rent.due.date], [false, day(0)], 'nothing was done to it');
  assert.equal(api.writes().length, before);
  assert.equal(await page.locator('.toast').count(), 0);
  assert.equal(await page.locator('.sheet.moving').count(), 1);

  // Escape closes it as "Just not now", and the empty page has the keyboard as it always does.
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');
  assert.match(await page.locator('.toast').innerText(), /^It rests for 3 hours\.\s*Undo$/);
  assert.equal(await inert(page), false);
  assert.equal(await focusOn(), 'dump');

  // An answer that stays on the page gives the keyboard back to "Not now", where it was.
  await askNow(page);
  assert.equal(await stepText(page), 'Write the first paragraph');
  await page.focus('[data-act="card-rest"]');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.sheet.moving');
  await quiet(page);
  await page.keyboard.press('Tab');
  assert.equal(await focusOn(), 'move-pass');
  await page.keyboard.press('Tab');
  assert.equal(await focusOn(), 'move-smaller');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /^Two minutes, then stop: Write the first paragraph$/.test(document.querySelector('.one-step').innerText), null, { timeout: 5000 });
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.equal(await inert(page), false);
  assert.equal(await focusOn(), 'card-rest');
  assert.deepEqual(logged.filter((l) => !/Failed to load resource/.test(l)), [], 'nothing in the console');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving: the count is for the step: rewritten with "Change it" or on another device it starts anew, and a smaller one made of it does not', async () => {
  const api = fakeSheet();
  const letter = api.add('Answer the letter from the council', { day: day(0), labels: ['personal'], at: AT, step: 'Find the letter' });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', init: saidOnce(letter) });
  await settle(page);
  // "Not now", said to a step for the first time and then for the second.
  const firstThenSecond = async (step) => {
    await askNow(page);
    assert.equal(await stepText(page), step);
    await page.click('[data-act="card-rest"]');
    await page.waitForSelector('#dump');
    assert.equal(await page.locator('.sheet').count(), 0, `${step}: a new step, so the first "Not now" to it only rests it`);
    assert.deepEqual([await saidNotNow(page, letter.id), await countedFor(page, letter.id)], [1, step]);
    await restOver(page);
    await askNow(page);
    await page.click('[data-act="card-rest"]');
    await page.waitForSelector('.sheet.moving');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#dump');
    await restOver(page);
  };

  // "Change it", on the page of the one step.
  await askNow(page);
  assert.equal(await stepText(page), 'Find the letter');
  await page.click('.one-step');
  await page.click('.one-about [data-act="sheet-step"]');
  await page.waitForTimeout(450);
  await page.fill('#step-text', 'Ask Dana where the letter is');
  await page.press('#step-text', 'Enter');
  await settle(page);
  await page.waitForTimeout(450);
  assert.equal(await stepText(page), 'Ask Dana where the letter is');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');
  await firstThenSecond('Ask Dana where the letter is');

  // Rewritten on another device.
  await elsewhere(page, api, letter, { step: 'Look in the blue folder' });
  await firstThenSecond('Look in the blue folder');

  // A smaller one made of it for today is still that step: "Not now" was said to it twice, so this one does not ask.
  await askNow(page);
  await makeSmaller(page);
  await page.waitForFunction(() => /^Two minutes, then stop: Look in the blue folder$/.test(document.querySelector('.one-step').innerText), null, { timeout: 5000 });
  await page.waitForTimeout(450);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.deepEqual([await saidNotNow(page, letter.id), await countedFor(page, letter.id)], [3, 'Look in the blue folder']);
  // And at one, the next "Not now" to the smaller one is the second to that step, and asks.
  await restOver(page, { [letter.id]: 1 });
  await askNow(page);
  assert.match(await stepText(page), /^Two minutes, then stop: /);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet.moving');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving: a step that Tell Claude rewrote starts its count anew', async () => {
  const api = fakeSheet();
  const letter = api.add('Answer the letter from the council', { day: day(0), labels: ['personal'], at: AT, step: 'Find the letter' });
  const claude = fakeClaude();
  claude.answer = (body) => ({
    text: 'Changing how it begins.',
    calls: [{ name: 'edit_task', input: { task: claude.ref(body, 'Answer the letter from the council'), ...KEEP, step: 'Call the council office' } }],
  });
  const { ctx, page, errors } = await open(api, { claude, mode: 'personal', init: `${withKey()}${saidOnce(letter)}` });
  await page.click('.cap-claude');
  await page.waitForSelector('#claude-text');
  await page.fill('#claude-text', 'the letter should begin with a call to the council office');
  await page.press('#claude-text', 'Enter');
  await page.waitForSelector('.claude-steps');
  await page.click('#claude-apply');
  await settle(page);
  assert.equal(letter.step, 'Call the council office');

  await toHome(page);
  await askNow(page);
  assert.equal(await stepText(page), 'Call the council office');
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  assert.equal(await page.locator('.sheet').count(), 0, 'the first "Not now" to the new step');
  assert.deepEqual([await saidNotNow(page, letter.id), await countedFor(page, letter.id)], [1, 'Call the council office']);
  await restOver(page);
  await askNow(page);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet.moving');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving: while it is open the step is rewritten or finished on another device: "Make it smaller" then makes nothing smaller, and nothing breaks', async () => {
  const api = fakeSheet();
  const chairs = api.add('Order the chairs', { day: day(0), labels: ['work'], step: 'Count the guests', stepMinutes: 2, minutes: 40, at: { ...AT, impact: 90 } });
  const venue = api.add('Book the venue', { day: day(0), labels: ['work'], at: { ...AT, impact: 60 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: saidOnce(chairs, venue) });
  await settle(page);

  // Rewritten elsewhere. "Make it smaller" was about the step before, so it does nothing: the sheet closes as "Just not now".
  await askNow(page);
  assert.equal(await stepText(page), 'Count the guests');
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet.moving');
  await quiet(page);
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('Tab');
  await elsewhere(page, api, chairs, { step: 'Ask Dana how many are coming' });
  assert.equal(await page.locator('.sheet.moving').count(), 1, 'the question stays');
  assert.equal(await stepText(page), 'Ask Dana how many are coming', 'the page behind it is drawn anew');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.act), 'move-ways', 'and the keyboard is on the row it was on');
  await page.click('.sheet [data-act="move-smaller"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(await onHome(page), true);
  assert.match(await page.locator('.toast').innerText(), /^It rests for 3 hours\.\s*Undo$/);
  assert.equal(await resting(page, chairs.id), true);
  assert.equal(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('keel.card')).tiny || {}).length), 0, 'nothing was made smaller');
  assert.equal(chairs.step, 'Ask Dana how many are coming');
  assert.deepEqual(await whyCounts(page), [1, 0, 0, 0, 0, 0, 1]);
  // "Not now" was said to the step it was then. The new one has its own count.
  await awake(page, chairs.id);
  await askNow(page);
  assert.equal(await stepText(page), 'Ask Dana how many are coming');
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.deepEqual([await saidNotNow(page, chairs.id), await countedFor(page, chairs.id)], [1, 'Ask Dana how many are coming']);

  // Finished elsewhere while the question is open: the page is empty, and the question went with it.
  await askNow(page);
  assert.equal(await stepText(page), 'Book the venue');
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet.moving');
  await elsewhere(page, api, venue, { checked: true, status: 'done', finished_at: new Date().toISOString() });
  assert.equal(await onHome(page), true);
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.equal(await inert(page), false);
  assert.deepEqual(await whyCounts(page), [2, 0, 0, 0, 0, 0, 2]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving: a new day, Waiting or a drop given from a list starts the count again too', async () => {
  const api = fakeSheet();
  const rent = api.add('Pay rent', { day: day(0), labels: ['personal'], at: AT });
  const soap = api.add('Buy soap', { day: day(0), labels: ['personal'], at: AT });
  const mop = api.add('Mop the hall', { day: day(0), labels: ['personal'], at: AT });
  const bin = api.add('Empty the bin', { day: day(0), labels: ['personal'], at: AT });
  const { ctx, page, errors } = await open(api, { init: saidOnce(rent, soap) });
  await restOver(page, { [soap.id]: 4 });
  await page.click(`[data-row="${rent.id}"] [data-act="sheet-later"]`);
  await page.click('.sheet [data-act="move"][data-days="1"]');
  await settle(page);
  assert.equal(rent.due.date, day(1));
  assert.equal(await saidNotNow(page, rent.id), 0);
  assert.equal(await saidNotNow(page, soap.id), 4, 'only the one that was moved');
  await page.click(`[data-row="${soap.id}"] [data-act="sheet-later"]`);
  await page.click('.sheet [data-act="waiting"]');
  await settle(page);
  assert.ok(soap.labels.includes('waiting'));
  assert.equal(await saidNotNow(page, soap.id), 0);
  await page.click(`[data-row="${mop.id}"] [data-act="sheet-later"]`);
  await page.fill('#pick-day', day(5));
  await settle(page);
  assert.equal(mop.due.date, day(5));
  await page.click(`[data-row="${bin.id}"] [data-act="sheet-later"]`);
  await page.click('.sheet [data-act="drop"]');
  await settle(page);
  assert.equal(bin.checked, true);
  assert.deepEqual(await whyCounts(page), [0, 0, 0, 0, 0, 0, 0], 'nothing here was an answer to the question');
  assert.equal(await inert(page), false, 'a sheet opened from a list leaves the page as it is');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving: a step done, or a smaller one made of it done, starts the count of "Not now" again', async () => {
  const api = fakeSheet();
  const letter = api.add('Answer the letter from the council', { day: day(0), labels: ['personal'], at: AT, step: 'Find the letter', stepMinutes: 2, minutes: 40 });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', init: saidOnce(letter) });
  await settle(page);
  await askNow(page);
  assert.equal(await stepText(page), 'Find the letter');
  await page.click('[data-act="card-done"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.match(await page.locator('.toast').innerText(), /^Step done\./);
  assert.equal(await saidNotNow(page, letter.id), 0, 'something was done about it');
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(await saidNotNow(page, letter.id), 1, 'Undo puts the count back with the step');

  // Made smaller, and that little bit done: the step is still there, and something was done about it.
  await askNow(page);
  assert.equal(await stepText(page), 'Find the letter');
  await makeSmaller(page);
  await page.waitForFunction(() => /^Two minutes, then stop: Find the letter$/.test(document.querySelector('.one-step').innerText), null, { timeout: 5000 });
  assert.equal(await saidNotNow(page, letter.id), 1, 'making it smaller is not doing it');
  await page.waitForTimeout(450);
  await page.click('[data-act="card-done"]');
  await page.waitForSelector('#dump');
  assert.match(await page.locator('.toast').innerText(), /^Good\. The rest stays on your list\./);
  assert.equal(await saidNotNow(page, letter.id), 0);
  assert.equal(letter.step, 'Find the letter');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving: a step done on Now starts the count again as well, also the step of something that repeats', async () => {
  const api = fakeSheet();
  const report = api.add('Write the report', { day: day(0), labels: ['work'], minutes: 120, step: 'Open the old one', stepMinutes: 5, at: { ...AT, impact: 90 } });
  const month = api.add('Close the month', { day: day(0), every: 'every month', labels: ['work'], minutes: 60, step: 'Open the bank', stepMinutes: 5, at: { ...AT, impact: 20 } });
  const { ctx, page, errors } = await open(api, { view: 'now', all: false, mode: 'work', init: saidOnce(report, month) });
  assert.match(await card(page), /Open the old one/);
  await beat(page);
  await page.click('[data-act="card-done"]');
  assert.match(await page.locator('.sheet').innerText(), /Is all of “Write the report” done\?/);
  await beat(page);
  await page.click('[data-act="part-more"]');
  await settle(page);
  assert.equal(report.step, '');
  assert.equal(await saidNotNow(page, report.id), 0, 'something was done about it');
  await page.keyboard.press('Escape');
  await page.click('#toast button');
  await settle(page);
  assert.equal(report.step, 'Open the old one');
  assert.equal(await saidNotNow(page, report.id), 1, 'Undo puts the count back with the step');

  // Put aside, so that the one that repeats is the card.
  await beat(page);
  await page.click('[data-act="card-rest"]');
  await page.waitForFunction(() => /Open the bank/.test(document.querySelector('.card').innerText));
  assert.equal(await page.locator('.sheet').count(), 0);
  await beat(page);
  await page.click('[data-act="card-done"]');
  assert.match(await page.locator('.sheet').innerText(), /Is all of “Close the month” done\?/);
  await beat(page);
  await page.click('[data-act="part-more"]');
  await page.waitForFunction(() => /^Step done\./.test((document.querySelector('.toast') || {}).innerText || ''));
  assert.equal(await saidNotNow(page, month.id), 0);
  assert.equal(month.step, 'Open the bank', 'next month it begins with the same step');
  await page.click('#toast button');
  await page.waitForTimeout(100);
  assert.equal(await saidNotNow(page, month.id), 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving: waiting, another day and dropping each do that on top of "Not now", lead back to the empty page and have their own Undo', async () => {
  const api = fakeSheet();
  const venue = api.add('Book the venue', { day: day(0), labels: ['work'], at: { ...AT, impact: 90 } });
  const chairs = api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 60 } });
  const soap = api.add('Buy soap', { day: day(0), labels: ['work'], at: { ...AT, impact: 30 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: saidOnce(venue, chairs, soap) });
  await settle(page);
  const ask = async () => {
    await askNow(page);
    await page.click('[data-act="card-rest"]');
    await page.waitForSelector('.sheet.moving');
    await notToday(page);
  };
  const counted = () => page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('keel.card')).skips).length);

  await ask();
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Book the venue');
  await page.click('.sheet [data-act="waiting"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(await onHome(page), true, 'no other one is offered in its place');
  assert.equal((await page.locator('.home').innerText()).trim(), '');
  assert.match(await page.locator('.toast').innerText(), /^In Waiting\. It comes back \S+ if nothing arrives\.\s*Undo$/);
  assert.ok(venue.labels.includes('waiting'));
  assert.equal(venue.due.date, day(3));
  assert.equal(await counted(), 2, 'its count of "Not now" starts again');
  assert.equal(await putAside(page), 1, 'it was put aside by "Not now", and then answered');

  await ask();
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Order the chairs');
  await page.click('.sheet [data-act="why-day"]');
  await page.waitForFunction(() => document.querySelector('.sheet h2').innerText === 'Which day?');
  // The second half of a double tap lands where "Next week" now is.
  await page.evaluate(() => document.querySelector('.sheet [data-days="7"]').click());
  assert.equal(chairs.due.date, day(0));
  await quiet(page);
  await page.click('.sheet [data-days="7"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(await onHome(page), true);
  assert.match(await page.locator('.toast').innerText(), /^Moved to .+\.\s*Undo$/);
  assert.equal(chairs.due.date, day(7));
  assert.equal(chairs.fixed, true, 'a day they chose');

  await ask();
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Buy soap');
  await page.click('.sheet [data-act="drop"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(await onHome(page), true);
  assert.match(await page.locator('.toast').innerText(), /^Dropped\. It stays in your history\.\s*Undo$/);
  assert.equal(soap.checked, true);
  assert.ok(soap.labels.includes('dropped'));
  assert.equal(await counted(), 0);
  await page.waitForTimeout(450);
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(soap.checked, false);
  assert.equal(soap.labels.includes('dropped'), false);

  // Undo took the answer back, and not the "Not now" before it: the soap is on the list again, and rests.
  assert.equal(await resting(page, soap.id), true);
  await askNow(page);
  assert.equal(await page.locator('.one-none').innerText(), 'Nothing needs you right now.');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');
  // Its 3 hours over, it has no count: "Not now" only rests it.
  await awake(page, soap.id);
  await askNow(page);
  assert.equal(await stepText(page), 'Buy soap');
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.deepEqual(await whyCounts(page), [3, 0, 1, 1, 0, 1, 0]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving: "Make it smaller" makes the step smaller and stays, so it does not rest after all, and the next "Not now" does not ask again', async () => {
  const api = fakeSheet();
  const letter = api.add('Answer the letter from the council', { day: day(0), labels: ['personal'], at: AT, step: 'Write the first paragraph' });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', init: saidOnce(letter) });
  await settle(page);
  const before = api.writes().length;
  await askNow(page);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet.moving');
  assert.deepEqual([await resting(page, letter.id), await putAside(page)], [true, 1]);
  await quiet(page);
  await page.click('.sheet [data-act="move-smaller"]');
  await page.waitForFunction(() => /^Two minutes, then stop: Write the first paragraph$/.test(document.querySelector('.one-step').innerText), null, { timeout: 5000 });
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'one');
  assert.equal(await page.locator('.toast').count(), 0, 'this answer has no Undo');
  assert.deepEqual([await resting(page, letter.id), await putAside(page)], [false, 0], 'it is being worked on, so it was not put aside');
  assert.equal(await saidNotNow(page, letter.id), 2, 'what was counted for the step stays');
  assert.deepEqual(await whyCounts(page), [1, 1, 0, 0, 0, 0, 0]);

  // Smaller cannot go further now, so the sheet no longer offers it.
  await page.waitForTimeout(450);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  assert.equal(await page.locator('.sheet').count(), 0, 'asked a moment ago');
  assert.deepEqual([await resting(page, letter.id), await putAside(page)], [true, 1]);
  await restOver(page, { [letter.id]: 1 }); // as after a step done and one more "Not now"
  await askNow(page);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet.moving');
  assert.deepEqual(await whyTexts(page), ['Pass it to someone', 'More ways', 'Not today']);
  await settle(page);
  assert.equal(api.writes().length, before, 'nothing on the list changed');
  assert.deepEqual(await whyCounts(page), [2, 1, 0, 0, 0, 0, 1]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

const oneThing = (page) => page.locator('section', { has: page.locator('h3', { hasText: /^The one thing$/ }) });
const toLedger = async (page) => {
  await page.click('.home-list');
  await page.waitForSelector('.tabs');
  await page.click('.tab[data-view="ledger"]');
  await page.waitForFunction(() => document.body.dataset.view === 'ledger');
};
const toHome = async (page) => {
  await page.click('.tab[data-view="home"]');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);
};

test('get it moving: the Ledger says how often it came up and what was answered, in numbers only, and Home says nothing', async () => {
  const api = fakeSheet();
  const titles = ['Book the venue', 'Order the chairs', 'Buy soap', 'Answer the letter', 'Pay the rent', 'Water the plants'];
  const tasks = titles.map((t, i) => api.add(t, { day: day(0), labels: ['work'], at: { ...AT, impact: 90 - 10 * i }, ...(t === 'Pay the rent' ? { every: 'every month' } : {}) }));
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: saidOnce(...tasks) });
  await settle(page);

  // Before it has ever come up, the Ledger has no line for it.
  await toLedger(page);
  assert.doesNotMatch(await oneThing(page).innerText(), /Get it moving|came up|Handed/);
  assert.equal(await oneThing(page).locator('p').count(), 1);
  await toHome(page);

  const ask = async (title) => {
    await askNow(page);
    await page.click('[data-act="card-rest"]');
    await page.waitForSelector('.sheet.moving');
    assert.equal(await page.locator('.sheet .sheet-title').innerText(), title);
    await quiet(page);
  };
  // Made smaller: it stays on the page, so "Not now" then puts it aside without asking again.
  await ask('Book the venue');
  assert.deepEqual(await whyCounts(page), [1, 0, 0, 0, 0, 0, 1], 'counted when it comes up, and as "just not now" until a choice takes that place');
  await page.click('.sheet [data-act="move-smaller"]');
  await page.waitForFunction(() => /^Two minutes, then stop: /.test(document.querySelector('.one-step').innerText), null, { timeout: 5000 });
  assert.deepEqual(await whyCounts(page), [1, 1, 0, 0, 0, 0, 0]);
  await page.waitForTimeout(450);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  assert.deepEqual(await whyCounts(page), [1, 1, 0, 0, 0, 0, 0], 'a "Not now" that does not ask is not counted here');

  await ask('Order the chairs');
  await toNotToday(page);
  await page.click('.sheet [data-act="waiting"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.deepEqual(await whyCounts(page), [2, 1, 1, 0, 0, 0, 0]);

  await ask('Buy soap');
  await toNotToday(page);
  await page.click('.sheet [data-act="why-day"]');
  await page.waitForFunction(() => document.querySelector('.sheet h2').innerText === 'Which day?');
  assert.deepEqual(await whyCounts(page), [3, 1, 1, 0, 0, 0, 1], 'not before a day is given');
  await quiet(page);
  await page.click('.sheet [data-days="1"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.deepEqual(await whyCounts(page), [3, 1, 1, 0, 0, 1, 0]);

  await ask('Answer the letter');
  await toNotToday(page);
  await page.click('.sheet [data-act="drop"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.deepEqual(await whyCounts(page), [4, 1, 1, 1, 0, 1, 0]);

  // What repeats is not dropped: this time is skipped, and the sheet and the Ledger say so.
  await ask('Pay the rent');
  await toNotToday(page);
  assert.deepEqual(await whyTexts(page), ['I am waiting on someone for this', 'Skip this time', 'It’s for another day', 'Just not now']);
  await page.click('.sheet [data-act="drop"]');
  await page.waitForSelector('#dump');
  assert.match(await page.locator('.toast').innerText(), /^Skipped this time\.\s*Undo$/);
  await settle(page);
  assert.deepEqual(await whyCounts(page), [5, 1, 1, 1, 1, 1, 0]);

  await ask('Water the plants');
  await page.click('.scrim', { position: { x: 5, y: 5 } });
  await page.waitForSelector('#dump');
  assert.deepEqual(await whyCounts(page), [6, 1, 1, 1, 1, 1, 1]);

  // Home stays as empty as it opens: no count, no badge, no word about any of this.
  assert.equal(await onHome(page), true);
  assert.equal((await page.locator('.home').innerText()).trim(), '');
  assert.doesNotMatch(await page.locator('body').innerText(), /moving|came up|stuck|Claude/i);

  // Numbers only: nothing of a task is kept with them.
  const kept = await page.evaluate(() => localStorage.getItem('keel.use'));
  assert.doesNotMatch(kept, /venue|chairs|soap|letter|rent|plants/i);
  assert.ok(Object.entries(JSON.parse(kept)).every(([k, v]) => k === 'day' || Number.isInteger(v)));

  await page.waitForTimeout(450);
  await toLedger(page);
  const lines = await oneThing(page).locator('p').allInnerTexts();
  assert.equal(lines.length, 2);
  assert.equal(lines[1], '“Get it moving” came up 6 times on this device: 1 made smaller, 1 waiting on someone, 1 dropped, 1 skipped this time, 1 for another day, 1 just not now.');
  assert.doesNotMatch(lines[1], /venue|chairs|soap|letter|rent|plants/i);

  // Each number stands next to its own words: with a different number for each, no two can change places unseen.
  await page.evaluate(() => {
    const u = JSON.parse(localStorage.getItem('keel.use'));
    localStorage.setItem('keel.use', JSON.stringify({ ...u, why: 21, whyBig: 2, whyWaiting: 1, whyDropped: 4, whySkipped: 5, whyDay: 3, whyNotNow: 6 }));
  });
  await page.reload();
  await page.waitForFunction(() => document.body.dataset.view === 'ledger' && document.querySelector('h3'));
  assert.equal((await oneThing(page).locator('p').allInnerTexts())[1], '“Get it moving” came up 21 times on this device: 2 made smaller, 1 waiting on someone, 4 dropped, 5 skipped this time, 3 for another day, 6 just not now.');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving meets whose day it is: Waiting gives up a day of their own, and another day they pick becomes theirs', async () => {
  const api = fakeSheet();
  const own = api.add('Send the form to the school', { day: day(0), labels: ['work'], fixed: true, at: { ...AT, impact: 90 } });
  const picked = api.add('Sort the shelf', { day: day(0), labels: ['work'], at: { ...AT, impact: 60 } });
  const later = api.add('Label the boxes', { day: day(0), labels: ['work'], at: { ...AT, impact: 30 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: saidOnce(own, picked, later) });
  await settle(page);
  const state = (t) => [t.labels.includes('waiting'), t.due.date, Boolean(t.fixed)];
  const ask = async (title) => {
    await askNow(page);
    await page.click('[data-act="card-rest"]');
    await page.waitForSelector('.sheet.moving');
    assert.equal(await page.locator('.sheet .sheet-title').innerText(), title);
    await notToday(page);
  };
  // After an Undo it is on the list again, and still rests as "Not now" said. Its 3 hours over, it has no count.
  const backWithNoCount = async (t) => {
    await awake(page, t.id);
    await askNow(page);
    assert.equal(await stepText(page), t.content);
    await page.click('[data-act="card-rest"]');
    await page.waitForSelector('#dump');
    assert.equal(await page.locator('.sheet').count(), 0);
    await page.waitForTimeout(450);
  };
  assert.deepEqual(state(own), [false, day(0), true]);

  // Waiting: the app picks the day to check, so the day is no longer one of their own. Undo gives it back.
  await ask('Send the form to the school');
  await page.click('.sheet [data-act="waiting"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.deepEqual(state(own), [true, day(3), false], 'the day to check is not a promise');
  await page.waitForTimeout(450);
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.deepEqual(state(own), [false, day(0), true], 'Undo puts their own day back');
  await backWithNoCount(own);

  // Another day, tapped: they picked it, so it is theirs. Undo makes it the app's day again.
  assert.deepEqual(state(picked), [false, day(0), false]);
  await ask('Sort the shelf');
  await page.click('.sheet [data-act="why-day"]');
  await page.waitForFunction(() => document.querySelector('.sheet h2').innerText === 'Which day?');
  await quiet(page);
  await page.click('.sheet [data-days="1"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.deepEqual(state(picked), [false, day(1), true], 'a day they picked');
  await page.waitForTimeout(450);
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.deepEqual(state(picked), [false, day(0), false], 'Undo: the day the app picked, and not theirs');
  await backWithNoCount(picked);

  // Another day, from the calendar: the same, and it counts as "for another day".
  await ask('Label the boxes');
  await page.click('.sheet [data-act="why-day"]');
  await page.waitForFunction(() => document.querySelector('.sheet h2').innerText === 'Which day?');
  assert.deepEqual((await page.locator('.sheet .stack > *').allInnerTexts()).map((t) => t.split(/[,\n]/)[0].trim()), ['Tomorrow', 'In 3 days', 'Next week', 'Pick a day'], 'only days: waiting and drop were on the sheet before');
  await quiet(page);
  await page.fill('#pick-day', day(9));
  await page.waitForSelector('#dump');
  await settle(page);
  assert.deepEqual(state(later), [false, day(9), true]);
  assert.equal(await onHome(page), true);
  assert.deepEqual(await whyCounts(page), [3, 0, 1, 0, 0, 2, 0], 'an answer that was undone was still given');

  // On the lists nothing reads as late: the day to check was undone, and the calendar day is still to come.
  await page.waitForTimeout(450);
  await toLedger(page);
  assert.doesNotMatch(await page.locator('body').innerText(), /Carried/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving: the card on Now never asks, and a "Not now" there counts for the step all the same', async () => {
  const api = fakeSheet();
  const venue = api.add('Book the venue', { day: day(0), labels: ['work'], at: { ...AT, impact: 90 } });
  const chairs = api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 20 } });
  const { ctx, page, errors } = await open(api, { view: 'now', all: false, mode: 'work', init: saidOnce(venue) });
  // Said once before: this is the "Not now" that the page of the one step asks about.
  assert.match(await card(page), /Book the venue/);
  await beat(page);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.toast');
  assert.equal(await page.locator('.sheet').count(), 0, 'the lists are as they were');
  assert.match(await page.locator('.toast').innerText(), /^It rests for 3 hours\.\s*Undo$/);
  assert.equal(await saidNotNow(page, venue.id), 2, 'it is counted all the same, so the page of the one step will not ask about it later');
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'now');
  assert.equal(await putAside(page), 0, 'what the Ledger counts is the page of the one step');

  // Said for the first time on Now: the page of the one step takes the next one for the second, and asks.
  await page.waitForFunction(() => /Order the chairs/.test(document.querySelector('.card').innerText));
  await beat(page);
  await page.click('[data-act="card-rest"]');
  await page.waitForFunction((task) => Boolean(JSON.parse(localStorage.getItem('keel.card')).rest[task]), chairs.id);
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.deepEqual([await saidNotNow(page, chairs.id), await countedFor(page, chairs.id)], [1, 'Order the chairs']);
  assert.deepEqual(await whyCounts(page), [0, 0, 0, 0, 0, 0, 0], 'the question never came up on Now');
  await toHome(page);
  await awake(page, chairs.id);
  await askNow(page);
  assert.equal(await stepText(page), 'Order the chairs');
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet.moving');
  assert.deepEqual(await whyCounts(page), [1, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ---------- Get it moving: the place a step is done, Claude, and the ways on when stuck ----------

// "Claude picks up what I hand over" is on, as after the switch in the Ledger.
const PICKUP = "localStorage.getItem('keel.pickup') || localStorage.setItem('keel.pickup', 'true');";
// The address a Claude session writes into the list, in the shape the pickup uses.
const SESSION = 'https://claude.ai/code/session_01AbCdEfGhJkLmNpQrStUv';
// Everything the device counts about "Get it moving" and handing over, the ones above zero.
const MOVE_KEYS = ['why', 'mvClaude', 'mvPass', 'whyBig', 'mvFive', 'mvTalk', 'mvFirst', 'mvCal', 'whyWaiting', 'whyDropped', 'whySkipped', 'whyDay', 'whyNotNow', 'mvNone', 'handed', 'tookBack'];
const moveCounts = (page) => page.evaluate((keys) => {
  const u = JSON.parse(localStorage.getItem('keel.use')) || {};
  return Object.fromEntries(keys.filter((k) => u[k]).map((k) => [k, u[k]]));
}, MOVE_KEYS);
const stuck = async (page) => {
  await page.waitForTimeout(450); // a tap on a page that has just been drawn is taken for the one before
  await page.click('[data-act="one-stuck"]');
  await page.waitForSelector('.sheet.moving');
  await quiet(page);
};
const toWays = async (page) => {
  await page.click('.sheet [data-act="move-ways"]');
  await page.waitForFunction(() => document.querySelector('.sheet h2').innerText === 'More ways');
  await quiet(page);
};
const sheetRows = (page) => page.locator('.sheet .stack > *').evaluateAll((els) => els.map((el) => el.innerText.replace(/\s*\n\s*/g, ' / ')));
const waysOnPage = (page) => page.locator('.one-ways > *').allInnerTexts();
const head = (api) => api.files.get('tasks.csv').text.split('\n')[0];
// What the list holds for a task, without the cells that say where it stands with Claude and when it last changed.
const rest = (api, t) => {
  const { handed, handed_link: link, updated_at: changed, ...others } = api.rows().get(t.id);
  return JSON.stringify(others);
};
// A place that is opened in a new tab answers here, so that no test reaches out to the web.
const standIn = async (ctx, host) => {
  const seen = [];
  await ctx.route(`https://${host}/**`, (route) => {
    seen.push(route.request());
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>stand-in</title>' });
  });
  return seen;
};

test('the step page: the place where the step is done is one tap away when its words make it plain, and below are Done, Not now and I’m stuck', async () => {
  const api = fakeSheet();
  const cases = {
    'Email the caterer the headcount': ['Book the caterer', '', 'Open Mail', 'mail', 'mailto:?subject=Book%20the%20caterer'],
    'Call the print shop on 555 010 7788': ['Print the banner', '', 'Call', 'call', 'tel:5550107788'],
    'Text the neighbour about Friday': ['Find a sitter', '', 'Text', 'text', 'sms:'],
    'Fill in the form at https://example.org/forms/7.': ['Renew the pass', '', 'Open the link', 'link', 'https://example.org/forms/7'],
    'Check the amount': ['Pay the invoice', 'Portal: https://example.org/pay', 'Open the link', 'link', 'https://example.org/pay'],
    'Phone the venue': ['Ask about the hall', 'Front desk 555 010 2030', 'Call', 'call', 'tel:5550102030'],
    'Call the print shop about the banner': ['Ask about the banner', '', null],
    'Water the plants': ['Water the plants', '', null],
  };
  Object.entries(cases).forEach(([step, [title, description]], i) => api.add(title, { day: day(0), labels: ['work'], step: step === title ? '' : step, description, at: { ...AT, impact: 95 - 5 * i } }));
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  const web = await standIn(ctx, 'example.org');
  await settle(page);
  const before = api.writes().length;
  const seen = [];
  for (let i = 0; i < Object.keys(cases).length; i += 1) {
    await askNow(page);
    // A web address in a step is shown as the name of its site.
    const shown = await stepText(page);
    const step = Object.keys(cases).find((s) => s.replace(/https:\/\/([^/\s]+)\S*/, '$1') === shown);
    seen.push(step);
    const [title, , say, kind, href] = cases[step];
    assert.deepEqual(await page.locator('.one-do button').allInnerTexts(), ['Done', 'Not now', 'I’m stuck'], title);
    if (!say) {
      assert.equal(await page.locator('.one-ways').count(), 0, `${title}: nothing to open, so no button, and none for Claude while the switch is off`);
    } else {
      assert.deepEqual(await waysOnPage(page), [say], `${title}: one button, and no more`);
      const door = page.locator('[data-act="one-place"]');
      assert.deepEqual([await door.getAttribute('data-kind'), await door.getAttribute('href'), await door.getAttribute('target')], [kind, href, kind === 'link' ? '_blank' : null], title);
      if (kind === 'link') {
        // A web address opens beside the app, and the step is still there to come back to.
        const [tab] = await Promise.all([ctx.waitForEvent('page'), door.click()]);
        await tab.waitForLoadState();
        assert.equal(tab.url(), href);
        await tab.close();
      } else {
        // Mail, a call and a text belong to the phone. Here nothing answers them, and the page stays as it is.
        await door.click();
        await page.waitForTimeout(150);
      }
      assert.equal(await stepText(page), shown, `${title}: the step is still on the page`);
      assert.equal(await page.locator('.sheet').count(), 0);
    }
    await page.click('[data-act="card-rest"]');
    await page.waitForSelector('#dump');
    await page.waitForTimeout(450);
  }
  assert.deepEqual([...seen].sort(), Object.keys(cases).sort(), 'each of them came up once');
  await settle(page);
  assert.equal(api.writes().length, before, 'opening a place changes nothing on the list');
  assert.ok(web.length >= 2 && web.every((r) => r.frame().page() !== page), 'and the app itself asked the web for nothing');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the step page: the notes of a step inside a task are read for a place too, and a tap in the moment the step changes opens nothing', async () => {
  const api = fakeSheet();
  const outing = api.add('Plan the outing', { day: day(0), labels: ['work'], at: AT });
  const trail = api.add('Look at the trail', { parent: outing.id, order: 1, description: 'Map: https://example.org/map' });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  const web = await standIn(ctx, 'example.org');
  await settle(page);
  await askNow(page);
  assert.equal(await stepText(page), 'Look at the trail');
  assert.deepEqual(await waysOnPage(page), ['Open the link']);
  assert.equal(await page.locator('[data-act="one-place"]').getAttribute('href'), 'https://example.org/map');
  // Another device rewrites the step while a finger comes down: that tap was meant for the button before.
  await page.evaluate(() => {
    window.__early = null;
    const look = new MutationObserver(() => {
      const door = document.querySelector('[data-act="one-place"]');
      if (!door || !door.href.endsWith('/parking')) return;
      look.disconnect();
      const tap = new MouseEvent('click', { bubbles: true, cancelable: true });
      door.dispatchEvent(tap);
      window.__early = tap.defaultPrevented;
    });
    look.observe(document.body, { childList: true, subtree: true });
  });
  await elsewhere(page, api, trail, { content: 'Look at https://example.org/parking' });
  await page.waitForFunction(() => window.__early !== null);
  assert.equal(await page.evaluate(() => window.__early), true, 'nothing was opened');
  assert.equal(web.length, 0);
  await page.waitForTimeout(450);
  const [tab] = await Promise.all([ctx.waitForEvent('page'), page.click('[data-act="one-place"]')]);
  await tab.waitForLoadState();
  assert.equal(tab.url(), 'https://example.org/parking', 'a moment later a tap opens it');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"I’m stuck" brings up "Get it moving" and changes nothing by itself: closed again, the step is still there and does not rest', async () => {
  const api = fakeSheet();
  const venue = api.add('Book the venue for the spring party', { day: day(0), labels: ['work'], step: 'Open the booking page of the hall', at: { ...AT, impact: 90 } });
  api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 20 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  await settle(page);
  const before = api.writes().length;
  const asItWas = async (why) => {
    assert.equal(await page.locator('.sheet').count(), 0, why);
    assert.deepEqual([await resting(page, venue.id), await saidNotNow(page, venue.id), await putAside(page)], [false, 0, 0], `${why}: it does not rest, and no "Not now" was said`);
    assert.equal(await page.locator('.toast').count(), 0, why);
  };

  await askNow(page);
  await page.click('[data-act="one-stuck"]');
  await page.waitForSelector('.sheet.moving');
  assert.equal(await sheetHead(page), 'Get it moving');
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Book the venue for the spring party');
  assert.deepEqual(await sheetRows(page), ['Pass it to someone', 'Make it smaller', 'More ways', 'Not today'], 'no row for Claude while the switch is off');
  assert.doesNotMatch(await page.locator('.sheet').innerText(), /chairs|\d/, 'no other task and no number');
  assert.equal(await inert(page), true);
  assert.deepEqual(await moveCounts(page), { why: 1, mvNone: 1 }, 'until something is chosen it stands as closed without choosing');
  assert.deepEqual([await resting(page, venue.id), await saidNotNow(page, venue.id), await putAside(page)], [false, 0, 0], 'asking for help is not "Not now"');

  // Escape, a tap beside it and the phone's Back button.
  await quiet(page);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  assert.equal(await stepText(page), 'Open the booking page of the hall');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.act), 'one-stuck', 'the keyboard is back on the button that opened it');
  assert.equal(await inert(page), false);
  await asItWas('Escape');
  await stuck(page);
  await page.click('.scrim', { position: { x: 5, y: 5 } });
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  assert.equal(await stepText(page), 'Open the booking page of the hall');
  await asItWas('a tap beside it');
  await stuck(page);
  await page.goBack();
  await page.waitForSelector('#dump');
  assert.equal(await onHome(page), true);
  await asItWas('Back');

  // "More ways" and back out of it.
  await askNow(page);
  assert.equal(await stepText(page), 'Open the booking page of the hall', 'it is offered again at once');
  await stuck(page);
  await toWays(page);
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Book the venue for the spring party');
  assert.deepEqual(await sheetRows(page), ['Start with me, 5 minutes', 'Something comes first', 'Put it on my calendar'], 'without a Claude key there is no "Talk it through"');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  assert.equal(await stepText(page), 'Open the booking page of the hall');
  await asItWas('"More ways", closed');

  await settle(page);
  assert.equal(api.writes().length, before, 'nothing on the list changed');
  assert.deepEqual(await moveCounts(page), { why: 4, mvNone: 4 });
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"Not today" after "I’m stuck": "Just not now" is the "Not now", and waiting, dropping and another day do what they always did', async () => {
  const api = fakeSheet();
  const venue = api.add('Book the venue', { day: day(0), labels: ['work'], at: { ...AT, impact: 90 } });
  const chairs = api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 70 } });
  const soap = api.add('Buy soap', { day: day(0), labels: ['work'], at: { ...AT, impact: 50 } });
  const rent = api.add('Pay the rent', { day: day(0), labels: ['work'], every: 'every month', at: { ...AT, impact: 30 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  await settle(page);
  const ask = async (t) => {
    await askNow(page);
    assert.equal(await stepText(page), t.content);
    await stuck(page);
    await toNotToday(page);
    assert.equal(await page.locator('.sheet .sheet-title').innerText(), t.content);
  };

  // Just not now: said here, it rests the step for 3 hours and counts as the first "Not now" to it.
  await ask(venue);
  assert.deepEqual(await sheetRows(page), ['I am waiting on someone for this', 'Drop it. I will not do this.', 'It’s for another day', 'Just not now']);
  assert.equal(await resting(page, venue.id), false, 'not before it is said');
  const from = await page.evaluate(() => Date.now());
  await page.click('.sheet [data-act="move-notnow"]');
  await page.waitForSelector('#dump');
  assert.equal(await onHome(page), true);
  assert.match(await page.locator('.toast').innerText(), /^It rests for 3 hours\.\s*Undo$/);
  const until = await restsUntil(page, venue.id);
  assert.ok(until >= from + 3 * 3600000 && until <= Date.now() + 3 * 3600000 + 5000, 'it rests 3 hours from the tap');
  assert.deepEqual([await saidNotNow(page, venue.id), await countedFor(page, venue.id), await putAside(page)], [1, 'Book the venue', 1]);
  assert.deepEqual(await moveCounts(page), { why: 1, whyNotNow: 1 });
  await page.waitForTimeout(450);
  await page.click('[data-act="undo"]');
  await page.waitForSelector('.one');
  assert.equal(await stepText(page), 'Book the venue');
  assert.deepEqual([await resting(page, venue.id), await saidNotNow(page, venue.id), await putAside(page)], [false, 0, 0], 'Undo takes that "Not now" back');
  await page.waitForTimeout(450);

  // Waiting.
  await stuck(page);
  await toNotToday(page);
  await page.click('.sheet [data-act="waiting"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(await onHome(page), true, 'no other one is offered in its place');
  assert.match(await page.locator('.toast').innerText(), /^In Waiting\. It comes back \S+ if nothing arrives\.\s*Undo$/);
  assert.deepEqual([venue.labels.includes('waiting'), venue.due.date], [true, day(3)]);
  assert.equal(await putAside(page), 0, 'nothing was put aside by a "Not now"');
  await page.waitForTimeout(450);
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.deepEqual([venue.labels.includes('waiting'), venue.due.date], [false, day(0)], 'Undo puts it back');
  await page.waitForTimeout(450);
  if (!(await page.locator('.one').count())) await askNow(page);
  assert.equal(await stepText(page), 'Book the venue', 'and it is offered again, because it was not put aside');
  await page.click('.one [data-act="card-rest"]');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);

  // Dropped, and what repeats is skipped this time.
  await ask(chairs);
  await page.click('.sheet [data-act="drop"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.match(await page.locator('.toast').innerText(), /^Dropped\. It stays in your history\.\s*Undo$/);
  assert.deepEqual([chairs.checked, chairs.labels.includes('dropped')], [true, true]);
  await page.waitForTimeout(450);

  // Another day: the day sheet, and closed without a day nothing has happened.
  await ask(soap);
  await page.click('.sheet [data-act="why-day"]');
  await page.waitForFunction(() => document.querySelector('.sheet h2').innerText === 'Which day?');
  await quiet(page);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  assert.equal(await stepText(page), 'Buy soap', 'no day was given, and it was not put aside either');
  assert.deepEqual([soap.due.date, await resting(page, soap.id)], [day(0), false]);
  await stuck(page);
  await toNotToday(page);
  await page.click('.sheet [data-act="why-day"]');
  await page.waitForFunction(() => document.querySelector('.sheet h2').innerText === 'Which day?');
  await quiet(page);
  await page.click('.sheet [data-days="1"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.match(await page.locator('.toast').innerText(), /^Moved to .+\.\s*Undo$/);
  assert.deepEqual([soap.due.date, soap.fixed], [day(1), true], 'a day they chose');
  await page.waitForTimeout(450);

  await ask(rent);
  assert.deepEqual(await sheetRows(page), ['I am waiting on someone for this', 'Skip this time', 'It’s for another day', 'Just not now']);
  await page.click('.sheet [data-act="drop"]');
  await page.waitForSelector('#dump');
  assert.match(await page.locator('.toast').innerText(), /^Skipped this time\.\s*Undo$/);
  await settle(page);

  assert.deepEqual(await moveCounts(page), { why: 6, whyWaiting: 1, whyDropped: 1, whySkipped: 1, whyDay: 1, whyNotNow: 1, mvNone: 1 }, 'one for each time it came up, and the Undo of an answer does not take it back');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving: on every sheet a second tap where the button was changes nothing, on a phone, a small, a low and a wide screen', async () => {
  for (const [width, height] of [[390, 844], [320, 568], [300, 440], [240, 480], [800, 360], [1280, 400]]) {
    const size = `${width}x${height}`;
    const api = fakeSheet();
    const hall = api.add('Book the hall', { day: day(0), labels: ['work'], step: 'Email the caretaker', at: { ...AT, impact: 90 } });
    const chairs = api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 40 } });
    const claude = fakeClaude();
    const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', width, height, claude, init: `${TALKS}${withKey()}${PICKUP}${saidOnce(chairs)}` });
    await settle(page);
    const before = api.writes().length;
    // Taps twice on a button, and says what a finger on that spot reaches once the sheet is up.
    const twice = async (selector) => {
      const el = page.locator(selector);
      await el.scrollIntoViewIfNeeded();
      const spot = await el.boundingBox();
      await page.mouse.dblclick(spot.x + spot.width / 2, spot.y + spot.height / 2);
      await page.waitForTimeout(120);
      return page.evaluate((b) => {
        const marked = new Set();
        for (let i = 0; i <= 8; i += 1) {
          for (let j = 0; j <= 4; j += 1) {
            const el = document.elementFromPoint(b.x + 1 + ((b.width - 2) * i) / 8, b.y + 1 + ((b.height - 2) * j) / 4);
            const hit = el && el.closest('[data-change], .say');
            if (hit) marked.add(hit.dataset.act || hit.className);
          }
        }
        return [...marked];
      }, spot);
    };
    const unchanged = async (why) => {
      await settle(page);
      assert.equal(api.writes().length, before, `${size}, ${why}: nothing on the list changed`);
      assert.deepEqual([hall.handed, hall.step, hall.checked, hall.due.date, api.rows().size], ['', 'Email the caretaker', false, day(0), 2], `${size}, ${why}`);
      assert.equal(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('keel.card') || '{}').tiny || {}).length), 0, `${size}, ${why}: nothing was made smaller`);
    };

    // "I'm stuck": the sheet with every row it can have.
    await askNow(page);
    assert.equal(await stepText(page), 'Email the caretaker');
    assert.deepEqual(await twice('[data-act="one-stuck"]'), [], `${size}: nothing that changes the task lies where "I’m stuck" was`);
    assert.equal(await sheetHead(page), 'Get it moving', `${size}: the second half of the double tap did nothing`);
    assert.deepEqual(await sheetRows(page), ['Claude, do this', 'Pass it to someone', 'Make it smaller', 'More ways', 'Not today']);
    await unchanged('I’m stuck');
    // "More ways".
    await quiet(page);
    assert.deepEqual(await twice('.sheet [data-act="move-ways"]'), [], `${size}: nor where "More ways" was`);
    assert.equal(await sheetHead(page), 'More ways', size);
    assert.deepEqual(await sheetRows(page), ['Start with me, 5 minutes', 'Talk it through / Uses your Claude key', 'Something comes first', 'Put it on my calendar']);
    assert.equal(await page.locator('.five').count(), 0, `${size}: no clock was started`);
    assert.equal(ctx.pages().length, 1, `${size}: no calendar was opened`);
    await unchanged('More ways');
    // "Something comes first": a box to type in. A second tap neither saves nor starts the microphone.
    await quiet(page);
    assert.deepEqual(await twice('.sheet [data-act="ways-first"]'), [], `${size}: nor where "Something comes first" was`);
    assert.equal(await sheetHead(page), 'What comes first?', size);
    assert.equal(await page.evaluate(() => window.__started), 0, `${size}: the microphone was not started`);
    await unchanged('Something comes first');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.sheet'));
    // "Talk it through".
    await stuck(page);
    await toWays(page);
    assert.deepEqual(await twice('.sheet [data-act="ways-talk"]'), [], `${size}: nor where "Talk it through" was`);
    assert.equal(await sheetHead(page), 'Talk it through', size);
    assert.equal(claude.requests.filter((r) => r.path === '/v1/messages').length, 0, `${size}: Claude was not asked`);
    assert.equal(await page.evaluate(() => window.__started), 0, `${size}: the microphone was not started`);
    await unchanged('Talk it through');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.sheet'));
    // "Not today" after "I'm stuck": there "Just not now" changes something, so it may not lie under the finger.
    await stuck(page);
    assert.deepEqual(await twice('.sheet [data-act="move-nottoday"]'), [], `${size}: nor where "Not today" was`);
    assert.equal(await sheetHead(page), 'Not today', size);
    assert.equal(await resting(page, hall.id), false, `${size}: it was not put aside`);
    await unchanged('Not today');
    // "Just not now" is the "Not now" here, so it is marked as a row that changes something. After a "Not now" it only closes.
    assert.equal(await page.locator('.sheet [data-act="move-notnow"][data-change]').count(), 1, size);
    // Every row can still be reached.
    await quiet(page);
    await page.click('.sheet [data-act="move-notnow"]');
    await page.waitForSelector('#dump');
    assert.equal(await resting(page, hall.id), true, `${size}: "Just not now" can be reached and rests it`);
    await quiet(page); // the next "Not now" lies near this one

    // After a second "Not now" the step rests already, and "Just not now" only closes.
    await askNow(page);
    assert.equal(await stepText(page), 'Order the chairs');
    assert.deepEqual(await twice('[data-act="card-rest"]'), [], `${size}: nor where "Not now" was`);
    assert.equal(await sheetHead(page), 'Get it moving', size);
    await quiet(page);
    assert.deepEqual(await twice('.sheet [data-act="move-nottoday"]'), [], `${size}: nor where "Not today" was, after "Not now"`);
    assert.equal(await sheetHead(page), 'Not today', size);
    await settle(page);
    assert.deepEqual([chairs.checked, chairs.labels.includes('waiting'), chairs.due.date], [false, false, day(0)], size);
    await quiet(page);
    assert.equal(await page.locator('.sheet [data-act="close-sheet"]:not([data-change])').count(), 1, size);
    await page.click('.sheet [data-act="close-sheet"]');
    await page.waitForSelector('#dump');
    await page.waitForTimeout(450);

    // "Claude, do this" on the page: the second half lands on the empty page and takes nothing back.
    // The message of the "Not now" before goes first: on the smallest screen it lies over the button while it is up.
    await page.waitForFunction(() => !document.querySelector('#toast .toast'), null, { timeout: 9000 });
    await awake(page, hall.id);
    await askNow(page);
    assert.equal(await stepText(page), 'Email the caretaker');
    const hand = await page.locator('[data-act="one-hand"]').boundingBox();
    await page.mouse.dblclick(hand.x + hand.width / 2, hand.y + hand.height / 2);
    await page.waitForSelector('#dump');
    await settle(page);
    assert.equal(hall.handed, 'asked', `${size}: handed over once, and not taken back by the second tap`);
    assert.deepEqual(errors, [], size);
    await ctx.close();
  }
});

test('"Start with me, 5 minutes": only the step and the time left, counted from when it began, and nothing about the task changes', async () => {
  const api = fakeSheet();
  const letter = api.add('Answer the letter from the council', { day: day(0), labels: ['personal'], at: AT, step: 'Write the first paragraph' });
  // The phone's way to keep the screen on, as far as the app uses it.
  const locks = `window.locks = []; Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: async (kind) => {
    const lock = { kind, released: false, heard: [], addEventListener(name, fn) { this.heard.push(fn); }, release: async () => { lock.end(); }, end() { if (lock.released) return; lock.released = true; lock.heard.forEach((fn) => fn()); } };
    window.locks.push(lock);
    return lock;
  } } });`;
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', init: locks });
  await settle(page);
  const before = api.writes().length;
  const later = (ms) => page.evaluate((by) => {
    const now = Date.now.bind(Date);
    Date.now = () => now() + by;
  }, ms);
  const seconds = async () => {
    const [m, s] = (await page.locator('#five-clock').innerText()).split(':').map(Number);
    return m * 60 + s;
  };
  const lockState = () => page.evaluate(() => window.locks.map((l) => `${l.kind} ${l.released ? 'let go' : 'held'}`));
  const start = async () => {
    await stuck(page);
    await toWays(page);
    await page.click('.sheet [data-act="ways-five"]');
    await page.waitForSelector('.five');
  };
  const untouched = async (why) => {
    await settle(page);
    assert.equal(api.writes().length, before, `${why}: nothing on the list changed`);
    assert.deepEqual([letter.step, letter.checked, await resting(page, letter.id), await saidNotNow(page, letter.id), await putAside(page)], ['Write the first paragraph', false, false, 0, 0], why);
    assert.equal(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('keel.card') || '{}').tiny || {}).length), 0, `${why}: nothing was made smaller`);
  };

  await askNow(page);
  await start();
  assert.match(await page.locator('.five').innerText(), /^Write the first paragraph\s+(5:00|4:5\d)\s+Stop$/, 'only the step, the time left and a way out');
  assert.equal(await page.locator('.five [data-act="card-done"], .five [data-act="card-rest"], .five [data-act="one-stuck"], .five .one-write, .five .one-ways').count(), 0);
  assert.equal(await page.locator('.sheet, .toast').count(), 0);
  assert.deepEqual(await lockState(), ['screen held'], 'the screen stays on where the phone allows it');
  assert.deepEqual(await moveCounts(page), { why: 1, mvFive: 1 });

  // A minute on: the clock shows it without the page being drawn again.
  await page.evaluate(() => { document.querySelector('.five').dataset.same = 'yes'; });
  await later(61000);
  await page.waitForFunction(() => /^3:5\d$/.test(document.querySelector('#five-clock').innerText));
  assert.equal(await page.evaluate(() => document.querySelector('.five').dataset.same), 'yes');

  // The phone put away for two minutes. The screen lock goes with that, as phones do it. Looked at again, the clock
  // is still there, at the time it would have had, and the page was not cleared as a step page would be.
  await flip(page, 'hidden');
  await page.evaluate(() => window.locks[0].end());
  await later(120000);
  await flip(page, 'visible');
  await page.waitForFunction(() => /^1:5\d$/.test((document.querySelector('#five-clock') || {}).innerText || ''));
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'one');
  assert.ok(await seconds() <= 119);
  assert.deepEqual(await lockState(), ['screen let go', 'screen held'], 'and the screen is kept on again');

  // The time is up: two ways on, and neither changes the task.
  await later(125000);
  await page.waitForFunction(() => /Five minutes are up\./.test(document.querySelector('.five').innerText));
  assert.match(await page.locator('.five').innerText(), /^Write the first paragraph\s+Five minutes are up\.\s+Keep going\s+Stop here$/);
  assert.deepEqual(await lockState(), ['screen let go', 'screen let go']);
  await untouched('the time is up');
  await page.waitForTimeout(450);
  await page.click('[data-act="five-on"]');
  await page.waitForSelector('[data-act="one-stuck"]');
  assert.equal(await stepText(page), 'Write the first paragraph');
  assert.deepEqual(await page.locator('.one-do button').allInnerTexts(), ['Done', 'Not now', 'I’m stuck'], '"Keep going": the step page, as it was');
  await untouched('Keep going');

  // Stopped early, by the button and by Escape: the step page again, and nothing happened.
  await page.waitForTimeout(450);
  await start();
  await page.waitForTimeout(450);
  await page.click('[data-act="five-stop"]');
  await page.waitForSelector('[data-act="one-stuck"]');
  await untouched('Stop');
  assert.ok((await lockState()).every((l) => l === 'screen let go'), 'the phone may turn its screen off again');
  await page.waitForTimeout(450);
  await start();
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-act="one-stuck"]');
  assert.equal(await stepText(page), 'Write the first paragraph');
  await untouched('Escape');
  assert.ok((await lockState()).every((l) => l === 'screen let go'), 'after Escape as well');

  // Run out, and "Stop here": the empty page. The step is not put aside: it is offered again when asked.
  await page.waitForTimeout(450);
  await start();
  await later(301000);
  await page.waitForSelector('[data-act="five-end"]');
  await page.waitForTimeout(450);
  await page.click('[data-act="five-end"]');
  await page.waitForSelector('#dump');
  assert.equal(await onHome(page), true);
  assert.equal(await page.locator('.toast').count(), 0);
  await untouched('Stop here');
  await askNow(page);
  assert.equal(await stepText(page), 'Write the first paragraph');
  assert.deepEqual(await moveCounts(page), { why: 4, mvFive: 4 });
  assert.ok((await lockState()).every((l) => l === 'screen let go'), 'no screen is kept on once the clock is gone');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"Something comes first": what they name becomes a step in front of this one in the same task, and Undo takes it out', async () => {
  const api = fakeSheet();
  const caterer = api.add('Book the caterer', { day: day(0), labels: ['work'], step: 'Email the caterer the headcount', at: { ...AT, impact: 90 } });
  const party = api.add('Plan the party', { day: day(0), labels: ['work'], at: { ...AT, impact: 60 } });
  const date = api.add('Pick a date', { parent: party.id, order: 1 });
  api.add('Send the invitations', { parent: party.id, order: 2 });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  await settle(page);
  const first = async () => {
    await stuck(page);
    await toWays(page);
    await page.click('.sheet [data-act="ways-first"]');
    await page.waitForSelector('#first-text');
  };
  const added = (title) => [...api.rows().values()].find((t) => t.content === title);

  await askNow(page);
  assert.equal(await stepText(page), 'Email the caterer the headcount');
  await first();
  assert.equal(await sheetHead(page), 'What comes first?');
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Before: Email the caterer the headcount');
  assert.equal(await page.locator('.sheet .say[data-talk="first-text"]').count(), 1, 'it can be said as well as typed');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'first-text', 'the keyboard is in the box');
  // Nothing typed: nothing happens.
  await quiet(page);
  await page.press('#first-text', 'Enter');
  await page.fill('#first-text', '   ');
  await page.press('#first-text', 'Enter');
  assert.equal(await sheetHead(page), 'What comes first?');
  assert.equal(api.rows().size, 4);
  await page.fill('#first-text', '  Ask the office   how many are coming ');
  await page.press('#first-text', 'Enter');
  await page.waitForFunction(() => !document.querySelector('.sheet') && document.querySelector('.one-step').innerText === 'Ask the office how many are coming');
  assert.match(await page.locator('.toast').innerText(), /^That comes first now\.\s*Undo$/);
  await settle(page);
  const step = added('Ask the office how many are coming');
  assert.deepEqual([step.parent_id, step.child_order, step.status, step.labels.includes('work')], [caterer.id, -1, 'open', true], 'a step of the same task, in front');
  assert.deepEqual([caterer.step, caterer.checked, await resting(page, caterer.id)], ['Email the caterer the headcount', false, false], 'the step it stands in front of is as it was');
  assert.deepEqual(await moveCounts(page), { why: 1, mvFirst: 1 });
  // Undo takes it out again, and the page shows the step of before.
  await page.waitForTimeout(450);
  await page.click('[data-act="undo"]');
  await page.waitForFunction(() => (document.querySelector('.one-step') || {}).innerText === 'Email the caterer the headcount');
  await settle(page);
  assert.deepEqual([added('Ask the office how many are coming').status, added('Ask the office how many are coming').checked], ['dropped', true], 'out of the list, and kept in the history as that');
  assert.equal(caterer.step, 'Email the caterer the headcount');

  // A task that has steps inside: the new one goes in front of the one on the page.
  await page.waitForTimeout(450);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);
  await askNow(page);
  assert.equal(await stepText(page), 'Pick a date');
  await first();
  await quiet(page);
  await page.fill('#first-text', 'Ask who can come in May');
  await page.click('#first-form button[type="submit"]');
  await page.waitForFunction(() => !document.querySelector('.sheet') && document.querySelector('.one-step').innerText === 'Ask who can come in May');
  await settle(page);
  const sooner = added('Ask who can come in May');
  assert.deepEqual([sooner.parent_id, sooner.child_order < date.child_order], [party.id, true]);
  assert.equal(date.status, 'open');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"Put it on my calendar" opens a new event, filled in, in a new tab, and the task does not change', async () => {
  const api = fakeSheet();
  const caterer = api.add('Book the caterer', { day: day(0), labels: ['work'], step: 'Email the caterer & ask for a price', at: { ...AT, impact: 90 } });
  const chairs = api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 40 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: saidOnce(chairs) });
  const calendar = await standIn(ctx, 'calendar.google.com');
  await settle(page);
  const before = api.writes().length;
  const was = rest(api, caterer);

  await askNow(page);
  await stuck(page);
  // A tap in the first second, the second half of a double tap, opens nothing.
  await page.click('.sheet [data-act="move-ways"]');
  await page.click('.sheet [data-act="ways-cal"]');
  await quiet(page);
  assert.deepEqual([ctx.pages().length, await sheetHead(page), calendar.length], [1, 'More ways', 0]);
  const link = page.locator('.sheet [data-act="ways-cal"]');
  const href = await link.getAttribute('href');
  assert.match(href, /^https:\/\/calendar\.google\.com\/calendar\/render\?action=TEMPLATE&text=Email%20the%20caterer%20%26%20ask%20for%20a%20price&details=Book%20the%20caterer&dates=\d{8}T\d{4}00\/\d{8}T\d{4}00$/);
  assert.deepEqual([await link.getAttribute('target'), await link.getAttribute('rel')], ['_blank', 'noopener']);
  // 30 minutes, from the next half hour on the phone's own clock.
  const fits = await page.evaluate((address) => {
    const [from, to] = new URL(address).searchParams.get('dates').split('/').map((d) => new Date(+d.slice(0, 4), d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(9, 11), +d.slice(11, 13)).getTime());
    const now = Date.now();
    return [to - from === 30 * 60000, from > now && from - now <= 30 * 60000, new Date(from).getMinutes() % 30 === 0];
  }, href);
  assert.deepEqual(fits, [true, true, true]);
  const [tab] = await Promise.all([ctx.waitForEvent('page'), link.click()]);
  await tab.waitForLoadState();
  assert.equal(tab.url(), href);
  await tab.close();
  // The app: the sheet is gone, the step is still there, and nothing was sent or saved.
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  assert.equal(await stepText(page), 'Email the caterer & ask for a price');
  assert.equal(await page.locator('.toast').count(), 0);
  await settle(page);
  assert.equal(api.writes().length, before);
  assert.equal(rest(api, caterer), was, 'the task is as it was');
  assert.equal(await resting(page, caterer.id), false);
  assert.ok(calendar.length >= 1 && calendar.every((r) => r.frame().page() !== page), 'only the new tab went there');
  assert.deepEqual(await moveCounts(page), { why: 1, mvCal: 1 });

  // After a second "Not now" the step rests already. The calendar leaves that as it is.
  await page.waitForTimeout(450);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);
  await askNow(page);
  assert.equal(await stepText(page), 'Order the chairs');
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet.moving');
  await quiet(page);
  await toWays(page);
  const [second] = await Promise.all([ctx.waitForEvent('page'), page.click('.sheet [data-act="ways-cal"]')]);
  await second.waitForLoadState();
  assert.match(second.url(), /text=Order%20the%20chairs&dates=/, 'a task without a step of its own is not named twice');
  await second.close();
  await page.waitForSelector('#dump');
  assert.equal(await onHome(page), true);
  assert.match(await page.locator('.toast').innerText(), /^It rests for 3 hours\.\s*Undo$/);
  assert.equal(await resting(page, chairs.id), true);
  await settle(page);
  assert.equal(api.writes().length, before);
  assert.deepEqual(await moveCounts(page), { why: 2, mvCal: 2 });
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"Talk it through": what they say goes to their own Claude, and one first step comes back, shown like a smaller step', async () => {
  const api = fakeSheet();
  const caterer = api.add('Book the caterer', { day: day(0), labels: ['work'], step: 'Email the caterer the headcount', description: 'They close at five', at: { ...AT, impact: 90 } });
  const claude = fakeClaude();
  let answer = { step: 'Ask the office how many are coming' };
  claude.answer = () => ({ text: JSON.stringify(answer) });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', claude, init: withKey() });
  await settle(page);
  const before = api.writes().length;
  const asked = () => claude.requests.filter((r) => r.path === '/v1/messages');
  const talk = async (words) => {
    await stuck(page);
    await toWays(page);
    await page.click('.sheet [data-act="ways-talk"]');
    await page.waitForSelector('#talk-text');
    await quiet(page);
    if (words !== null) await page.fill('#talk-text', words);
  };

  await askNow(page);
  await stuck(page);
  await toWays(page);
  assert.deepEqual(await sheetRows(page), ['Start with me, 5 minutes', 'Talk it through / Uses your Claude key', 'Something comes first', 'Put it on my calendar'], 'the row says whose key it uses');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));

  await talk(null);
  assert.equal(await sheetHead(page), 'Talk it through');
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Email the caterer the headcount');
  assert.match(await page.locator('.sheet').innerText(), /Claude reads this and gives you one first step\. It uses your Claude key\./);
  assert.equal(await page.locator('.sheet .say[data-talk="talk-text"]').count(), 1, 'it can be said as well as typed');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'talk-text');
  // Nothing said: nothing is sent.
  await page.click('#talk-form button[type="submit"]');
  await page.waitForTimeout(200);
  assert.equal(await sheetHead(page), 'Talk it through');
  assert.equal(asked().length, 0);
  await page.fill('#talk-text', 'I do not know how many are coming');
  await page.click('#talk-form button[type="submit"]');
  await page.waitForFunction(() => !document.querySelector('.sheet') && document.querySelector('.one-step').innerText === 'Ask the office how many are coming', null, { timeout: 5000 });
  assert.equal(asked().length, 1, 'one request');
  const sent = asked()[0];
  assert.match(sent.raw, /What they said is in the way/);
  assert.match(sent.raw, /I do not know how many are coming/);
  assert.match(sent.raw, /Email the caterer the headcount/);
  assert.match(sent.raw, /They close at five/, 'the notes of the task go along, as for a smaller step');
  assert.deepEqual(await moveCounts(page), { why: 2, mvTalk: 1, mvNone: 1 }, 'the look at the rows before, and this');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('keel.use')).smaller), 0, 'and it does not count as "made smaller" on top');
  await settle(page);
  assert.equal(api.writes().length, before, 'nothing on the list changes: it is a way in for today');
  assert.equal(caterer.step, 'Email the caterer the headcount');
  assert.equal(await resting(page, caterer.id), false);

  // It is done like a smaller step: one tap, and the rest stays on the list.
  await page.waitForTimeout(450);
  await page.click('[data-act="card-done"]');
  await page.waitForSelector('#dump');
  assert.match(await page.locator('.toast').innerText(), /The rest stays on your list/);
  await settle(page);
  assert.equal(caterer.checked, false);
  await page.waitForTimeout(450);

  // The same path as "Make it smaller": the same model, asked in the same way.
  await askNow(page);
  assert.equal(await stepText(page), 'Email the caterer the headcount');
  answer = { step: 'Find the last headcount' };
  await makeSmaller(page);
  await page.waitForFunction(() => document.querySelector('.one-step').innerText === 'Find the last headcount', null, { timeout: 5000 });
  const small = asked()[1];
  const how = (r) => JSON.stringify([r.body.model, r.body.output_config, r.body.thinking, r.body.max_tokens]);
  assert.equal(how(sent), how(small));
  assert.doesNotMatch(small.raw, /What they said is in the way/);

  // Claude has nothing, or cannot be reached: the step stays as it is, and a line says which of the two it was.
  await page.waitForTimeout(450);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  await awake(page, caterer.id);
  await page.waitForTimeout(450);
  await askNow(page);
  const shown = await stepText(page);
  for (const fails of ['nothing', 'offline']) {
    if (fails === 'nothing') answer = { step: '' };
    else claude.offline = true;
    await talk('It is all too much');
    await page.click('#talk-form button[type="submit"]');
    const line = fails === 'nothing' ? 'Claude found no first step for that. The step is as it was.' : 'Claude could not be reached. Your words are kept.';
    await page.waitForFunction((l) => ((document.querySelector('.toast') || {}).innerText || '').trim() === l, line, { timeout: 25000 });
    assert.equal(await stepText(page), shown, fails);
    assert.deepEqual(await page.locator('.one-do button').allInnerTexts(), ['Done', 'Not now', 'I’m stuck'], fails);
    await page.waitForTimeout(450);
  }
  await settle(page);
  assert.equal(api.writes().length, before);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"Claude, do this": the task is marked in the list for Claude, the page is empty again, and it is not offered until Claude has a plan', async () => {
  const api = fakeSheet();
  const caterer = api.add('Email the caterer the headcount', { day: day(0), labels: ['work'], at: { ...AT, impact: 90 } });
  const chairs = api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 40 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: PICKUP });
  const claudeAi = await standIn(ctx, 'claude.ai');
  await settle(page);
  const was = rest(api, caterer);

  await askNow(page);
  assert.equal(await stepText(page), 'Email the caterer the headcount');
  assert.deepEqual(await waysOnPage(page), ['Open Mail', 'Claude, do this']);
  assert.equal(await page.locator('.one-do button, .one-ways a, .one-ways button').count(), 5, 'five things to tap, besides the step itself and the way back');
  // The switch was turned off in another window since the page was drawn: nothing is handed over, and the button goes.
  await page.evaluate(() => localStorage.setItem('keel.pickup', 'false'));
  await page.click('[data-act="one-hand"]');
  await page.waitForFunction(() => document.querySelector('.one') && !document.querySelector('[data-act="one-hand"]'));
  await settle(page);
  assert.equal(caterer.handed || '', '');
  await page.evaluate(() => localStorage.setItem('keel.pickup', 'true'));
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);
  await askNow(page);
  await page.click('[data-act="one-hand"]');
  await page.waitForSelector('#dump');
  assert.equal(await onHome(page), true, 'back on the empty page, as after Done');
  assert.equal((await page.locator('.home').innerText()).trim(), '');
  assert.match(await page.locator('.toast').innerText(), /^Handed to Claude\.\s*Take it back$/);
  await settle(page);
  assert.deepEqual([caterer.handed, caterer.handed_link, caterer.status], ['asked', '', 'open']);
  assert.ok(head(api).endsWith(',Id,Claude,Claude link'), 'the saved list has both columns');
  assert.equal(rest(api, caterer), was, 'and nothing else about the task changed');
  assert.deepEqual(await moveCounts(page), { handed: 1 });

  // "Take it back", in the message: it is on the page again and the mark is gone.
  await page.waitForTimeout(450);
  await page.click('[data-act="undo"]');
  await page.waitForSelector('.one');
  assert.equal(await stepText(page), 'Email the caterer the headcount');
  await settle(page);
  assert.deepEqual([caterer.handed, caterer.handed_link], ['', '']);
  assert.ok(head(api).endsWith(',Id,Claude,Claude link'), 'the columns stay when the last mark is gone');
  assert.deepEqual(await moveCounts(page), { handed: 1, tookBack: 1 });

  // Handed over again. While Claude has it, it is not the one thing: the next one is.
  await page.waitForTimeout(450);
  await page.click('[data-act="one-hand"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(caterer.handed, 'asked');
  await page.waitForTimeout(450);
  await askNow(page);
  assert.equal(await stepText(page), 'Order the chairs');
  assert.deepEqual(await waysOnPage(page), ['Claude, do this']);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);
  // A session takes it, and writes where it is.
  await elsewhere(page, api, caterer, { handed: 'has', handed_link: SESSION });
  await askNow(page);
  assert.equal(await page.locator('.one-none').innerText(), 'Nothing needs you right now.', 'not while a session has it either');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');

  // The plan is there: it comes up again, says so, and one button opens the session beside the app.
  await elsewhere(page, api, caterer, { handed: 'plan' });
  await askNow(page);
  assert.equal(await stepText(page), 'Email the caterer the headcount');
  assert.deepEqual(await waysOnPage(page), ['Open Mail', 'Claude has a plan', 'Open the plan'], 'one thing in the place of “Claude, do this”: taking it back is in the lists');
  assert.equal(await page.locator('.one-do button, .one-ways a, .one-ways button').count(), 5, 'five things to tap');
  const plan = page.locator('[data-act="one-plan"]');
  assert.deepEqual([await plan.getAttribute('href'), await plan.getAttribute('target'), await plan.getAttribute('rel')], [SESSION, '_blank', 'noopener']);
  const [tab] = await Promise.all([ctx.waitForEvent('page'), plan.click()]);
  await tab.waitForLoadState();
  assert.equal(tab.url(), SESSION);
  await tab.close();
  assert.equal(await stepText(page), 'Email the caterer the headcount', 'the step is still there');
  assert.ok(claudeAi.every((r) => r.frame().page() !== page), 'the app itself asked claude.ai for nothing');
  // "I'm stuck" has no row for Claude while Claude has it.
  await stuck(page);
  assert.deepEqual(await sheetRows(page), ['Pass it to someone', 'Make it smaller', 'More ways', 'Not today']);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));

  // Claude did its part.
  await elsewhere(page, api, caterer, { handed: 'done' });
  assert.deepEqual(await waysOnPage(page), ['Open Mail', 'Claude did its part', 'Take it back']);
  // Done ends it: both cells are empty, so that no session goes on with something that is over.
  await page.waitForTimeout(450);
  await page.click('[data-act="card-done"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.deepEqual([caterer.checked, caterer.handed, caterer.handed_link], [true, '', '']);

  // Dropped, with a plan from Claude: the same.
  await awake(page, chairs.id);
  await elsewhere(page, api, chairs, { handed: 'plan', handed_link: SESSION });
  await page.waitForTimeout(450);
  await askNow(page);
  assert.equal(await stepText(page), 'Order the chairs');
  await stuck(page);
  await toNotToday(page);
  await page.click('.sheet [data-act="drop"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.deepEqual([chairs.checked, chairs.labels.includes('dropped'), chairs.handed, chairs.handed_link], [true, true, '', '']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('what Claude holds can always be found and taken back: in the lists and on the step page, and only an address on claude.ai is ever a link', async () => {
  const api = fakeSheet();
  const fresh = new Date().toISOString();
  const has = api.add('Book the caterer', { day: day(0), labels: ['work'], at: { ...AT, impact: 90 }, handed: 'has', link: SESSION, step: 'Email the caterer' });
  const plan = api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 80 }, handed: 'plan', link: 'https://example.org/claude.ai/code/session_01AbCdEfGhJk' });
  const done = api.add('Print the banner', { day: day(0), labels: ['work'], at: { ...AT, impact: 70 }, handed: 'done', link: SESSION });
  const asked = api.add('Find a sitter', { day: day(0), labels: ['work'], at: { ...AT, impact: 60 }, handed: 'asked', updated_at: fresh });
  const old = api.add('Renew the pass', { day: day(0), labels: ['work'], at: { ...AT, impact: 50 }, handed: 'asked', updated_at: '2026-01-05T09:00:00.000Z' });
  const odd = api.add('Water the plants', { day: day(0), labels: ['work'], at: { ...AT, impact: 40 }, handed: 'Paused', link: 'javascript:alert(1)' });
  const free = api.add('Sweep the yard', { day: day(0), labels: ['work'], at: { ...AT, impact: 30 } });
  const { ctx, page, errors } = await open(api, { view: 'now', mode: 'work' });
  await settle(page);
  // Now shows three and keeps the others one tap away.
  await page.click('[data-act="rest"][aria-expanded="false"]');
  await page.waitForTimeout(420);
  const before = api.writes().length;
  const mark = async (t) => ((await page.locator(`[data-row="${t.id}"] .with-claude`).count()) ? page.locator(`[data-row="${t.id}"] .with-claude`).innerText() : '');
  const said = [];
  page.on('dialog', (d) => {
    said.push(d.message());
    return said.length === 1 ? d.dismiss() : d.accept();
  });

  // Every one of them is in the list, with where it stands.
  assert.deepEqual([await mark(has), await mark(plan), await mark(done), await mark(asked), await mark(old), await mark(odd), await mark(free)],
    ['Claude has this', 'Claude has a plan', 'Claude did its part', 'Claude has this', 'Claude has not picked this up', '', '']);
  assert.equal(await page.locator('a[href*="example.org"], a[href^="javascript"]').count(), 0, 'an address that is not on claude.ai is never a link');
  assert.doesNotMatch(await page.locator('#app').innerHTML(), /example\.org|javascript:/);

  // One that a session took and never finished: taken back from its row. It asks first, because there is no Undo.
  const was = rest(api, has);
  await page.click(`[data-row="${has.id}"] [data-act="toggle"]`);
  assert.equal(await page.locator(`[data-row="${has.id}"] .detail a`).count(), 0, 'no plan yet, so no link to one');
  await page.click(`[data-row="${has.id}"] .detail [data-act="take-back"]`);
  await settle(page);
  assert.equal(said.length, 1);
  assert.match(said[0], /^Take this back from Claude\?/);
  assert.deepEqual([has.handed, has.handed_link, api.writes().length], ['has', SESSION, before], 'answered no: nothing changes');
  await page.click(`[data-row="${has.id}"] .detail [data-act="take-back"]`);
  await settle(page);
  assert.deepEqual([has.handed, has.handed_link], ['', ''], 'both cells are empty');
  assert.equal(rest(api, has), was, 'and nothing else about the task changed');
  assert.equal((await page.locator('.toast').innerText()).trim(), 'Taken back.', 'no Undo: the app never writes what a session wrote');
  assert.equal(await mark(has), '');
  assert.equal(await page.locator(`[data-row="${has.id}"] [data-act="take-back"]`).count(), 0);

  // With a plan and a real address, the row has the link. With any other address it has none.
  await page.click(`[data-row="${done.id}"] [data-act="toggle"]`);
  assert.equal(await page.locator(`[data-row="${done.id}"] .detail a`).count(), 0, 'Claude did its part: nothing to open');
  await page.click(`[data-row="${plan.id}"] [data-act="toggle"]`);
  assert.equal(await page.locator(`[data-row="${plan.id}"] .detail a`).count(), 0);
  await elsewhere(page, api, plan, { handed_link: SESSION });
  const link = page.locator(`[data-row="${plan.id}"] .detail a`);
  assert.deepEqual([await link.innerText(), await link.getAttribute('href'), await link.getAttribute('target')], ['Open Claude’s plan', SESSION, '_blank']);
  await elsewhere(page, api, plan, { handed_link: 'https://example.org/claude.ai/code/session_01AbCdEfGhJk' });
  // A word the app does not know: no mark, and it can still be cleared.
  await page.click(`[data-row="${odd.id}"] [data-act="toggle"]`);
  await page.click(`[data-row="${odd.id}"] .detail [data-act="take-back"]`);
  await settle(page);
  assert.deepEqual([odd.handed, odd.handed_link, said.length], ['', '', 3]);

  // On the step page. The one with a plan is the first that may be offered: "has" and a fresh "asked" are not.
  await page.click('.tab[data-view="home"]');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);
  await askNow(page);
  assert.equal(await stepText(page), 'Email the caterer', 'taken back, it is offered again');
  assert.deepEqual(await waysOnPage(page), ['Open Mail'], 'and the switch being off, without a button for Claude');
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);
  await askNow(page);
  assert.equal(await stepText(page), 'Order the chairs');
  assert.deepEqual(await waysOnPage(page), ['Claude has a plan', 'Take it back'], 'the address is not Claude’s, so there is nothing to open');
  await page.click('[data-act="one-take"]');
  await settle(page);
  assert.deepEqual([plan.handed, plan.handed_link, said.length], ['', '', 4]);
  assert.equal(await stepText(page), 'Order the chairs', 'it stays on the page');
  assert.equal(await page.locator('.one-ways').count(), 0);
  await page.waitForTimeout(450);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);
  await askNow(page);
  assert.equal(await stepText(page), 'Print the banner');
  assert.deepEqual(await waysOnPage(page), ['Claude did its part', 'Take it back']);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);
  // Asked a long time ago and never picked up: it is offered again, and says so. Its own word has an Undo, and no question.
  await askNow(page);
  assert.equal(await stepText(page), 'Renew the pass', 'the one asked for a moment ago is still with Claude');
  assert.deepEqual(await waysOnPage(page), ['Claude has not picked this up', 'Take it back']);
  await page.click('[data-act="one-take"]');
  await settle(page);
  assert.deepEqual([old.handed, said.length], ['', 4], 'no question for what the app wrote itself');
  assert.match(await page.locator('.toast').innerText(), /^Taken back\.\s*Undo$/);
  await page.waitForTimeout(450);
  await page.click('[data-act="undo"]');
  await settle(page);
  assert.equal(old.handed, 'asked');
  assert.equal(asked.handed, 'asked');
  assert.deepEqual(await moveCounts(page), { tookBack: 3 });
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a list from before, without the two columns for Claude, is read as it is, and the next save has both', async () => {
  const api = fakeSheet();
  const caterer = api.add('Book the caterer', { day: day(0), labels: ['work'], at: { ...AT, impact: 90 } });
  api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 40 } });
  // As the version before wrote it.
  const text = api.files.get('tasks.csv').text;
  assert.ok(head(api).endsWith(',Id,Claude,Claude link'));
  api.put('tasks.csv', text.split('\n').map((line) => (line ? line.replace(/,Claude,Claude link$|,,$/, '') : line)).join('\n'));
  assert.ok(head(api).endsWith(',Finished,Id'));
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: PICKUP });
  await settle(page);
  await askNow(page);
  assert.equal(await stepText(page), 'Book the caterer');
  assert.deepEqual(await waysOnPage(page), ['Claude, do this']);
  await page.click('[data-act="one-hand"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.ok(head(api).endsWith(',Finished,Id,Claude,Claude link'), 'both columns, with the first hand-over');
  assert.deepEqual([caterer.handed, caterer.handed_link], ['asked', '']);
  assert.equal(api.rows().size, 2);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the Ledger has the switch for "Claude, do this", off until it is turned on, and counts what was chosen; Home shows nothing of any of it', async () => {
  const fill = (api, withClaude) => {
    const more = (o) => (withClaude ? o : {});
    return [
      api.add('Book the caterer', { day: day(0), labels: ['work'], at: { ...AT, impact: 90 } }),
      api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 60 }, ...more({ handed: 'plan', link: SESSION }) }),
      api.add('Print the banner', { day: day(0), labels: ['work'], at: { ...AT, impact: 30 }, ...more({ handed: 'has', link: SESSION }) }),
    ];
  };
  // Home as it is for someone who never used any of this.
  const plainApi = fakeSheet();
  fill(plainApi, false);
  const plain = await open(plainApi, { view: 'home', mode: 'work' });
  await settle(plain.page);
  const homeOf = (p) => p.locator('#app').innerHTML();
  const empty = await homeOf(plain.page);
  await plain.ctx.close();

  const api = fakeSheet();
  const [caterer] = fill(api, true);
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  await settle(page);
  assert.equal(await homeOf(page), empty, 'with tasks that Claude holds, Home is the same to the letter');

  // Off: no button on the step, and no row in the sheet.
  await askNow(page);
  assert.equal(await stepText(page), 'Book the caterer');
  assert.equal(await page.locator('.one-ways').count(), 0);
  await stuck(page);
  assert.deepEqual(await sheetRows(page), ['Pass it to someone', 'Make it smaller', 'More ways', 'Not today']);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);

  await toLedger(page);
  const box = page.locator('#pickup-box');
  assert.equal(await box.locator('h4').innerText(), 'Claude picks up what I hand over');
  assert.equal(await box.locator('p').innerText(), 'With this on, tasks have the button “Claude, do this”: under the step, on the first card on Now, and in the options of a task in the lists. It only works once the hourly pickup is running in your Claude account.');
  const sw = box.locator('[data-act="pickup-switch"]');
  assert.deepEqual([await sw.innerText(), await sw.getAttribute('role'), await sw.getAttribute('aria-checked')], ['Off', 'switch', 'false']);
  assert.equal(await sw.evaluate((el) => document.getElementById(el.getAttribute('aria-labelledby')).innerText), 'Claude picks up what I hand over');
  const lines = () => oneThing(page).locator('p').allInnerTexts();
  assert.deepEqual((await lines()).slice(1), ['“Get it moving” came up once on this device: 1 closed without choosing.'], 'what was counted so far, and no line about handing over');
  await sw.click();
  assert.deepEqual([await sw.innerText(), await sw.getAttribute('aria-checked')], ['On', 'true']);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.act), 'pickup-switch', 'the keyboard stays on the switch');
  assert.equal(await page.evaluate(() => localStorage.getItem('keel.pickup')), 'true', 'kept on this device');
  assert.equal(api.writes().length, 0, 'and not in the list or the settings file');
  await page.reload();
  await page.waitForFunction(() => document.body.dataset.view === 'ledger' && document.querySelector('#pickup-box'));
  assert.equal(await page.locator('[data-act="pickup-switch"]').getAttribute('aria-checked'), 'true');
  await toHome(page);
  assert.equal(await homeOf(page), empty, 'the switch on: Home is the same');

  // On: the button on the step and the first row of the sheet. From the sheet it is counted as what was chosen.
  await askNow(page);
  assert.deepEqual(await waysOnPage(page), ['Claude, do this']);
  await stuck(page);
  assert.deepEqual(await sheetRows(page), ['Claude, do this', 'Pass it to someone', 'Make it smaller', 'More ways', 'Not today']);
  await page.click('.sheet [data-act="move-hand"]');
  await page.waitForSelector('#dump');
  assert.match(await page.locator('.toast').innerText(), /^Handed to Claude\.\s*Take it back$/);
  await settle(page);
  assert.equal(caterer.handed, 'asked');
  assert.deepEqual(await moveCounts(page), { why: 2, mvClaude: 1, mvNone: 1, handed: 1 });
  assert.equal(await homeOf(page), empty, 'after handing over: Home is the same');
  assert.doesNotMatch(await page.locator('#app').innerText(), /Claude|moving|stuck|Handed|came up|\d/);

  // Numbers only, and each next to its own words.
  const kept = await page.evaluate(() => localStorage.getItem('keel.use'));
  assert.doesNotMatch(kept, /caterer|chairs|banner/i);
  assert.ok(Object.entries(JSON.parse(kept)).every(([k, v]) => k === 'day' || Number.isInteger(v)));
  await page.waitForTimeout(450);
  await toLedger(page);
  assert.deepEqual((await lines()).slice(1), ['“Get it moving” came up 2 times on this device: 1 handed to Claude, 1 closed without choosing.', 'Handed to Claude once from this device.']);
  await page.evaluate(() => {
    const u = JSON.parse(localStorage.getItem('keel.use'));
    localStorage.setItem('keel.use', JSON.stringify({ ...u, why: 91, mvClaude: 1, mvPass: 13, whyBig: 2, mvFive: 3, mvTalk: 4, mvFirst: 5, mvCal: 6, whyWaiting: 7, whyDropped: 8, whySkipped: 9, whyDay: 10, whyNotNow: 11, mvNone: 12, handed: 13, tookBack: 14 }));
  });
  await page.reload();
  await page.waitForFunction(() => document.body.dataset.view === 'ledger' && document.querySelector('#move-line'));
  assert.deepEqual((await lines()).slice(1), [
    '“Get it moving” came up 91 times on this device: 1 handed to Claude, 13 passed to someone, 2 made smaller, 3 started with 5 minutes, 4 talked through, 5 something put first, 6 put on the calendar, 7 waiting on someone, 8 dropped, 9 skipped this time, 10 for another day, 11 just not now, 12 closed without choosing.',
    'Handed to Claude 13 times from this device, 14 taken back.',
  ]);
  // Off again: the button is gone, and what Claude holds stays as it is.
  await page.click('[data-act="pickup-switch"]');
  assert.equal(await page.locator('[data-act="pickup-switch"]').getAttribute('aria-checked'), 'false');
  await settle(page);
  assert.equal(caterer.handed, 'asked');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('get it moving after a second "Not now": a way that gets the step moving takes that "Not now" back, and Claude takes it off the page', async () => {
  const api = fakeSheet();
  const letter = api.add('Answer the letter', { day: day(0), labels: ['work'], step: 'Write the first paragraph', at: { ...AT, impact: 90 } });
  const venue = api.add('Book the venue', { day: day(0), labels: ['work'], at: { ...AT, impact: 60 } });
  const soap = api.add('Buy soap', { day: day(0), labels: ['work'], at: { ...AT, impact: 30 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: `${PICKUP}${saidOnce(letter, venue, soap)}` });
  await settle(page);
  const again = async (t) => {
    await askNow(page);
    assert.equal(await stepText(page), t.step || t.content);
    await page.click('[data-act="card-rest"]');
    await page.waitForSelector('.sheet.moving');
    assert.deepEqual([await resting(page, t.id), await saidNotNow(page, t.id)], [true, 2], 'it rests as soon as the sheet is up');
    await quiet(page);
  };

  // Five minutes: it is being started, so it does not rest after all. What was counted for the step stays.
  await again(letter);
  assert.equal(await putAside(page), 1);
  await toWays(page);
  await page.click('.sheet [data-act="ways-five"]');
  await page.waitForSelector('.five');
  assert.deepEqual([await resting(page, letter.id), await saidNotNow(page, letter.id), await putAside(page)], [false, 2, 0]);
  await page.waitForTimeout(450);
  await page.click('[data-act="five-stop"]');
  await page.waitForSelector('[data-act="one-stuck"]');
  // Something comes first: the same.
  await page.evaluate((id) => {
    const m = JSON.parse(localStorage.getItem('keel.card'));
    m.skips[id].n = 1;
    localStorage.setItem('keel.card', JSON.stringify(m));
  }, letter.id);
  await page.waitForTimeout(450);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet.moving');
  await quiet(page);
  await toWays(page);
  await page.click('.sheet [data-act="ways-first"]');
  await page.waitForSelector('#first-text');
  await quiet(page);
  await page.fill('#first-text', 'Find the letter');
  await page.press('#first-text', 'Enter');
  await page.waitForFunction(() => !document.querySelector('.sheet') && document.querySelector('.one-step').innerText === 'Find the letter');
  assert.deepEqual([await resting(page, letter.id), await putAside(page)], [false, 0]);
  await settle(page);
  await page.waitForTimeout(450);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);

  // Claude, do this: handed over, off the page, and not left resting, so that it is their turn at once when a plan is there.
  await again(venue);
  assert.deepEqual(await sheetRows(page), ['Claude, do this', 'Pass it to someone', 'Make it smaller', 'More ways', 'Not today']);
  await page.click('.sheet [data-act="move-hand"]');
  await page.waitForSelector('#dump');
  assert.match(await page.locator('.toast').innerText(), /^Handed to Claude\.\s*Take it back$/);
  await settle(page);
  assert.deepEqual([venue.handed, await resting(page, venue.id)], ['asked', false]);
  await elsewhere(page, api, venue, { handed: 'plan', handed_link: SESSION });
  await askNow(page);
  assert.equal(await stepText(page), 'Book the venue', 'with a plan it is offered without waiting out 3 hours');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');
  assert.deepEqual(await moveCounts(page), { why: 3, mvClaude: 1, mvFive: 1, mvFirst: 1, handed: 1 });
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ---------- a second tap on the same spot, and what else must not go wrong around these sheets ----------

// The page's clock can be put forward. What a link would open is not opened but written down, unless the app stopped the tap.
const CLOCK = `{ const real = Date.now.bind(Date); window.ahead = 0; Date.now = () => real() + window.ahead; }`;
const WENT = `window.went = []; window.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href]');
  if (!a) return;
  let stopped = false;
  e.preventDefault();
  e.preventDefault = () => { stopped = true; };
  const act = a.dataset.act;
  setTimeout(() => { if (!stopped) window.went.push(act); });
}, true);`;
const ahead = (page, ms) => page.evaluate((by) => { window.ahead += by; }, ms);
const went = (page) => page.evaluate(() => new Promise((yes) => { setTimeout(() => yes(window.went), 30); }));
// The middle of something, once it is in view.
const middle = async (page, selector) => {
  await page.waitForSelector(selector);
  return page.evaluate((what) => {
    const el = document.querySelector(what);
    el.scrollIntoView({ block: 'nearest' });
    const b = el.getBoundingClientRect();
    return [b.x + b.width / 2, b.y + b.height / 2];
  }, selector);
};
const SMALL_STEP = () => ({ text: JSON.stringify({ step: 'Write one line to the caretaker' }) });
// "I'm stuck" and on, without waiting: the clock is put forward over the quiet second of each sheet.
const openWays = async (page, ...acts) => {
  await ahead(page, 1200);
  await page.click('[data-act="one-stuck"]');
  await page.waitForSelector('.sheet.moving');
  await ahead(page, 1200);
  for (const act of acts) {
    await page.click(`.sheet [data-act="${act}"]`);
    await ahead(page, 1200);
  }
};
const SIZES = [[320, 568], [360, 640], [375, 667], [390, 844], [393, 852], [844, 390]];

test('a second tap on the same spot does nothing once the page has changed under the finger, whatever changed it', async () => {
  for (const [width, height] of SIZES) {
    const api = fakeSheet();
    const hall = api.add('Book the hall', { day: day(0), labels: ['personal'], step: 'Email the caretaker', at: { ...AT, impact: 90 } });
    const claude = fakeClaude();
    claude.answer = SMALL_STEP;
    const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', claude, width, height, touch: true, init: `${PICKUP}${CLOCK}${WENT}${withKey()}` });
    await settle(page);
    await askNow(page);
    const looks = () => page.evaluate(() => JSON.stringify([
      document.body.dataset.view, (document.querySelector('.one-step') || {}).innerText, (document.querySelector('.sheet h2') || {}).innerText, Boolean(document.querySelector('.five')),
      [...document.querySelectorAll('.one-ways > *, .one-do > *')].map((el) => el.innerText), window.went, Object.keys((JSON.parse(localStorage.getItem('keel.card')) || {}).rest || {}),
    ]));
    let hit = 0;
    // One tap, and once the page has answered a second one as much later as a slow double tap can be.
    const twice = async (what, [x, y], gap, ready) => {
      await page.touchscreen.tap(x, y);
      await page.waitForFunction(ready);
      await page.waitForTimeout(30);
      const once = await looks();
      await ahead(page, gap);
      if (await page.evaluate(([a, b]) => Boolean((document.elementFromPoint(a, b) || document.body).closest('[data-act]')), [x, y])) hit += 1;
      await page.touchscreen.tap(x, y);
      await page.waitForTimeout(60);
      assert.equal(await looks(), once, `${what}, ${gap} ms later, at ${width}x${height}`);
    };
    const onStep = () => Boolean(document.querySelector('[data-act="one-stuck"]')) && !document.querySelector('.sheet');
    for (const gap of [80, 120, 450, 700]) {
      // Beside the sheet, over a button of the page behind it where the sheet leaves one free.
      await ahead(page, 1200);
      const behind = await page.evaluate(() => ['one-place', 'one-hand'].map((act) => document.querySelector(`[data-act="${act}"]`).getBoundingClientRect()).map((b) => [b.x + b.width / 2, b.y + b.height / 2]));
      await openWays(page);
      const free = (await page.evaluate((spots) => spots.filter(([x, y]) => document.elementFromPoint(x, y) && document.elementFromPoint(x, y).closest('.scrim')), behind));
      for (const [i, spot] of (free.length ? free : [[width / 2, 8]]).entries()) {
        if (i) await openWays(page);
        await twice('beside the sheet', spot, gap, onStep);
      }
      await openWays(page, 'move-ways', 'ways-five');
      await twice('Stop', await middle(page, '[data-act="five-stop"]'), gap, onStep);
      await openWays(page, 'move-ways', 'ways-five');
      await ahead(page, 301000);
      await page.waitForSelector('[data-act="five-on"]');
      await ahead(page, 1200);
      await twice('Keep going', await middle(page, '[data-act="five-on"]'), gap, onStep);
      await openWays(page, 'move-ways');
      await page.evaluate(() => { window.went = []; });
      await twice('the calendar', await middle(page, '[data-act="ways-cal"]'), gap, onStep);
      assert.deepEqual(await went(page), ['ways-cal'], 'opened once');
      await page.evaluate(() => { window.went = []; });
      // Sending a box: a step comes first.
      await openWays(page, 'move-ways', 'ways-first');
      await page.fill('#first-text', `Find the number ${gap}`);
      await twice('Put it first', await middle(page, '#first-form [type="submit"]'), gap, onStep);
      await ahead(page, 1200);
      await page.click('[data-act="undo"]');
      await page.waitForFunction(() => (document.querySelector('.one-step') || {}).innerText === 'Email the caretaker');
    }
    assert.ok(hit >= 12, `most of these have something under the finger at ${width}x${height}: ${hit} of about 20`);
    // Once each, as they can be had: a smaller step, a step from what they said, and handed over and taken back.
    await openWays(page);
    await twice('Make it smaller', await middle(page, '[data-act="move-smaller"]'), 450, () => document.querySelector('.one-step').innerText === 'Write one line to the caretaker');
    await openWays(page, 'move-ways', 'ways-talk');
    claude.answer = () => ({ text: JSON.stringify({ step: 'Look up the caretaker' }) });
    await page.fill('#talk-text', 'I do not know who that is');
    await twice('Find a first step', await middle(page, '#talk-form [type="submit"]'), 450, () => document.querySelector('.one-step').innerText === 'Look up the caretaker');
    await settle(page);
    await elsewhere(page, api, hall, { handed: 'asked', updated_at: '2026-01-05T09:00:00.000Z' });
    await ahead(page, 1200);
    await twice('Take it back', await middle(page, '[data-act="one-take"]'), 450, () => Boolean(document.querySelector('[data-act="one-hand"]')));
    await settle(page);
    assert.deepEqual([hall.handed, hall.status, hall.due.date, await resting(page, hall.id)], ['', 'open', day(0), false], `${width}x${height}: taken back, and nothing else happened to it`);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('a quick tap anywhere else counts at once, and a key is never taken for a second tap', async () => {
  for (const [width, height] of SIZES) {
    const api = fakeSheet();
    api.add('Book the hall', { day: day(0), labels: ['personal'], step: 'Email the caretaker', at: { ...AT, impact: 90 } });
    const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', width, height, touch: true, init: `${CLOCK}${WENT}${TALKS} window.__slow = 60000; window.SpeechRecognition.prototype.stop = function () { this.abort(); this.onend(); };` });
    await settle(page);
    await askNow(page);
    const size = `${width}x${height}`;
    const tap = async (selector) => page.touchscreen.tap(...(await middle(page, selector)));
    // Beside the sheet, and at once on the words of the step or on Open Mail.
    await openWays(page);
    await page.touchscreen.tap(width / 2, 8);
    await page.waitForFunction(() => !document.querySelector('.sheet'));
    await tap('[data-act="one-place"]');
    assert.deepEqual(await went(page), ['one-place'], size);
    // After Stop, at once.
    await openWays(page, 'move-ways', 'ways-five');
    await tap('[data-act="five-stop"]');
    await page.waitForSelector('[data-act="one-place"]');
    await tap('[data-act="one-place"]');
    assert.deepEqual(await went(page), ['one-place', 'one-place'], size);
    // The same button again is no second tap for something else: the microphone starts and stops.
    await openWays(page, 'move-ways', 'ways-first');
    await tap('.say[data-talk="first-text"]');
    await page.waitForSelector('.say[data-talk="first-text"][data-state="on"]');
    await tap('.say[data-talk="first-text"]');
    await page.waitForSelector('.say[data-talk="first-text"]:not([data-state="on"])');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.sheet'));
    // Keys count at once, also on a button that lies where the tap was. A browser sends a click without a count for them.
    await openWays(page, 'move-ways', 'ways-five');
    const stop = await middle(page, '[data-act="five-stop"]');
    await page.touchscreen.tap(...stop);
    await page.waitForSelector('[data-act="card-rest"]');
    await page.evaluate(([clientX, clientY]) => document.querySelector('[data-act="card-rest"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0, clientX, clientY })), stop);
    await page.waitForSelector('#dump');
    assert.match(await page.locator('.toast').innerText(), /^It rests for 3 hours/, size);
    // And after a second the spot is free again: Stop, a moment, Done.
    await ahead(page, 1200);
    await page.click('[data-act="undo"]');
    await ahead(page, 1200);
    if (await onHome(page)) await askNow(page);
    await openWays(page, 'move-ways', 'ways-five');
    const spot = await middle(page, '[data-act="five-stop"]');
    await page.touchscreen.tap(...spot);
    await page.waitForSelector('[data-act="card-done"]');
    const under = await page.evaluate(([x, y]) => { const el = document.elementFromPoint(x, y).closest('[data-act]'); return el && el.dataset.act; }, spot);
    await ahead(page, 1100);
    await page.touchscreen.tap(...spot);
    if (under === 'card-done') await page.waitForSelector('#dump');
    if (under === 'one-stuck') await page.waitForSelector('.sheet.moving');
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('a tap in the moment the page comes up opens no link and starts no microphone', async () => {
  const api = fakeSheet();
  api.add('Book the hall', { day: day(0), labels: ['personal'], step: 'Email the caretaker', at: AT });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', init: `${CLOCK}${WENT}${TALKS}${withKey()}`, claude: fakeClaude() });
  await settle(page);
  // The time stands still, so the page is as new at the tap as it was when it came up.
  await page.evaluate(() => { const now = Date.now(); Date.now = () => now + window.ahead; });
  await page.fill('#dump', 'what now?');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('[data-act="one-place"]');
  await page.click('[data-act="one-place"]');
  assert.deepEqual(await went(page), [], 'the tap was for the page before');
  await ahead(page, 401);
  await page.click('[data-act="one-place"]');
  assert.deepEqual(await went(page), ['one-place']);
  // The two boxes: their microphone takes no tap in the first second either.
  for (const [act, box] of [['ways-first', 'first-text'], ['ways-talk', 'talk-text']]) {
    await openWays(page, 'move-ways');
    await page.click(`.sheet [data-act="${act}"]`);
    const was = await page.evaluate(() => window.__started);
    await page.click(`.say[data-talk="${box}"]`);
    await ahead(page, 900);
    await page.click(`.say[data-talk="${box}"]`);
    assert.equal(await page.evaluate(() => window.__started), was, `${box}: quiet`);
    await ahead(page, 200);
    await page.click(`.say[data-talk="${box}"]`);
    assert.equal(await page.evaluate(() => window.__started), was + 1, `${box}: and then it listens`);
    await page.waitForFunction((id) => document.querySelector(`.say[data-talk="${id}"]`).dataset.state !== 'on', box);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.sheet'));
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('what comes first is on the side of its task: personal in a personal one, work in a work one', async () => {
  const api = fakeSheet();
  const shed = api.add('Paint the shed', { day: day(0), labels: ['personal'], at: { ...AT, impact: 90 } });
  const move = api.add('Move the shelves', { day: day(0), labels: ['personal'], at: { ...AT, impact: 70 } });
  api.add('Empty the shelves', { parent: move.id, order: 1 });
  const banner = api.add('Print the banner', { day: day(0), labels: ['work'], at: { ...AT, impact: 50 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'all', init: CLOCK });
  await settle(page);
  for (const [task, shown, words, side, other] of [[shed, 'Paint the shed', 'Borrow a ladder', 'personal', 'work'], [move, 'Empty the shelves', 'Find two boxes', 'personal', 'work'], [banner, 'Print the banner', 'Ask for the file', 'work', 'personal']]) {
    await askNow(page);
    assert.equal(await stepText(page), shown);
    await openWays(page, 'move-ways', 'ways-first');
    await page.fill('#first-text', words);
    await page.click('#first-form [type="submit"]');
    await page.waitForFunction((w) => document.querySelector('.one-step').innerText === w, words);
    await settle(page);
    const step = [...api.rows().values()].find((t) => t.content === words);
    assert.deepEqual([step.parent_id, step.labels.includes(side), step.labels.includes(other)], [task.id, true, false], `${words}: ${side}`);
    await ahead(page, 1200);
    await page.click('[data-act="card-rest"]');
    await page.waitForSelector('#dump');
    await ahead(page, 1200);
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Claude was not reached: a line says that and not that there was no first step, and the words are in the box again', async () => {
  const api = fakeSheet();
  const hall = api.add('Book the hall', { day: day(0), labels: ['personal'], step: 'Email the caretaker', at: { ...AT, impact: 90 } });
  api.add('Order the chairs', { day: day(0), labels: ['personal'], at: { ...AT, impact: 30 } });
  const claude = fakeClaude();
  // Ten times as fast from 10 seconds up, so that nobody has to wait for them here: 20 seconds are 2, 12 are 1.2.
  const FAST = 'const slow = window.setTimeout.bind(window); window.setTimeout = (fn, ms, ...more) => slow(fn, ms >= 10000 ? ms / 10 : ms, ...more);';
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', claude, init: `${CLOCK}${FAST}${withKey()}` });
  await settle(page);
  await askNow(page);
  const line = () => page.locator('.toast').innerText().then((t) => t.trim());
  const say = async (words) => {
    await openWays(page, 'move-ways', 'ways-talk');
    const was = await page.inputValue('#talk-text');
    if (words) await page.fill('#talk-text', words);
    await page.evaluate(() => { document.querySelector('#toast').innerHTML = ''; });
    await page.click('#talk-form [type="submit"]');
    await page.waitForSelector('.toast', { timeout: 6000 });
    return was;
  };
  const words = 'I do not know who has the key <b>& who asked</b>';
  const LOST = 'Claude could not be reached. Your words are kept.';
  claude.offline = true;
  assert.equal(await say(words), '');
  assert.equal(await line(), LOST, 'offline');
  assert.equal(await stepText(page), 'Email the caretaker', 'the step is as it was');
  claude.offline = false;
  claude.key = 'sk-ant-another-key';
  assert.equal(await say(), words, 'the words are in the box, letter by letter');
  assert.equal(await line(), LOST, 'the key is refused');
  claude.key = 'sk-ant-good-key';
  claude.delay = 2600;
  claude.answer = SMALL_STEP;
  assert.equal(await say(), words);
  assert.equal(await line(), LOST, 'longer than 20 seconds');
  // Claude did answer, with nothing: that is said, and only then.
  claude.delay = 0;
  claude.answer = () => ({ text: JSON.stringify({ step: '' }) });
  assert.equal(await say(), words);
  assert.equal(await line(), 'Claude found no first step for that. The step is as it was.');
  // For another step the box is empty.
  await ahead(page, 1200);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  await askNow(page);
  assert.equal(await stepText(page), 'Order the chairs');
  await openWays(page, 'move-ways', 'ways-talk');
  assert.equal(await page.inputValue('#talk-text'), '');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  // An answer after 16 of the 20 seconds still counts. When a step has come of the words they are gone.
  await awake(page, hall.id);
  await ahead(page, 1200);
  await askNow(page);
  assert.equal(await stepText(page), 'Email the caretaker');
  claude.delay = 1600;
  claude.answer = SMALL_STEP;
  await openWays(page, 'move-ways', 'ways-talk');
  assert.equal(await page.inputValue('#talk-text'), words);
  await page.click('#talk-form [type="submit"]');
  await page.waitForFunction(() => document.querySelector('.one-step').innerText === 'Write one line to the caretaker', null, { timeout: 6000 });
  await openWays(page, 'move-ways', 'ways-talk');
  assert.equal(await page.inputValue('#talk-text'), '');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('finished or changed on another device while a sheet is open or the clock runs: a line says so, and typed words are not dropped without one', async () => {
  const api = fakeSheet();
  const over = () => ({ checked: true, status: 'done', finished_at: new Date().toISOString() });
  const [hall, chairs, banner, yard, pass, letter] = ['Book the hall', 'Order the chairs', 'Print the banner', 'Sweep the yard', 'Renew the pass', 'Answer the letter'].map((t, i) => api.add(t, { day: day(0), labels: ['personal'], at: { ...AT, impact: 95 - 8 * i } }));
  const claude = fakeClaude();
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', claude, init: `${CLOCK}${withKey()}` });
  await settle(page);
  const line = () => page.locator('.toast').innerText().then((t) => t.trim());
  const size = api.rows().size;

  // Words typed, and the task is finished elsewhere: the sheet stays while the cursor is in the box, and the button says why nothing comes of them.
  await askNow(page);
  assert.equal(await stepText(page), 'Book the hall');
  await openWays(page, 'move-ways', 'ways-first');
  await page.fill('#first-text', 'Ask for the key');
  await elsewhere(page, api, hall, over());
  assert.equal(await sheetHead(page), 'What comes first?');
  await page.press('#first-text', 'Enter');
  await page.waitForSelector('#dump');
  assert.equal(await line(), 'That was finished on another device.');
  await settle(page);
  assert.equal(api.rows().size, size, 'nothing was added');
  assert.deepEqual(await moveCounts(page), { why: 1, mvNone: 1 }, 'and nothing is counted as chosen');

  // The step is worded differently by now: the words were for the one before.
  await ahead(page, 1200);
  await askNow(page);
  assert.equal(await stepText(page), 'Order the chairs');
  await openWays(page, 'move-ways', 'ways-talk');
  await page.fill('#talk-text', 'Nobody told me how many');
  await elsewhere(page, api, chairs, { step: 'Count the chairs' });
  await page.click('#talk-form [type="submit"]');
  await page.waitForFunction(() => (document.querySelector('.one-step') || {}).innerText === 'Count the chairs' && !document.querySelector('.sheet'));
  assert.equal(await line(), 'That step has changed meanwhile. Your words were not used.');
  await settle(page);
  assert.equal(claude.requests.filter((r) => r.path === '/v1/messages').length, 0, 'nothing went to Claude');
  // The same without a cursor in the box: the page is drawn again behind the sheet and the words stay in it.
  await openWays(page, 'move-ways', 'ways-first');
  await page.fill('#first-text', 'Ask who is coming');
  await page.focus('#first-form [type="submit"]');
  await elsewhere(page, api, chairs, { step: 'Count the chairs twice' });
  assert.equal(await page.inputValue('#first-text'), 'Ask who is coming');
  await page.click('#first-form [type="submit"]');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  assert.equal(await line(), 'That step has changed meanwhile. Your words were not used.');
  await settle(page);
  assert.equal(api.rows().size, size);

  // Get it moving is open, nothing typed: the page goes empty, with the line.
  await openWays(page);
  await elsewhere(page, api, chairs, over());
  assert.equal(await onHome(page), true);
  assert.equal(await line(), 'That was finished on another device.');

  // The five minutes run: the same.
  await ahead(page, 1200);
  await askNow(page);
  assert.equal(await stepText(page), 'Print the banner');
  await openWays(page, 'move-ways', 'ways-five');
  await page.waitForSelector('.five');
  await elsewhere(page, api, banner, over());
  assert.equal(await onHome(page), true);
  assert.equal(await line(), 'That was finished on another device.');
  await page.waitForTimeout(3700);

  // With neither, the page is empty and says nothing, as before.
  await askNow(page);
  assert.equal(await stepText(page), 'Sweep the yard');
  await elsewhere(page, api, yard, over());
  assert.equal(await onHome(page), true);
  assert.equal(await page.locator('.toast').count(), 0);

  // The five minutes end when the page is left: asked again, the step is there with its buttons, and no clock.
  await askNow(page);
  assert.equal(await stepText(page), 'Renew the pass');
  await openWays(page, 'move-ways', 'ways-five');
  await page.waitForSelector('.five');
  await page.evaluate(() => history.back());
  await page.waitForSelector('#dump');
  await ahead(page, 1200);
  await askNow(page);
  assert.equal(await page.locator('.five').count(), 0);
  assert.equal(await page.locator('[data-act="one-stuck"]').count(), 1);

  // "Claude, do this", when a smaller step was made of it in another window: the tap was for the words on the screen.
  await page.evaluate(() => localStorage.setItem('keel.pickup', 'true'));
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');
  await ahead(page, 1200);
  await askNow(page);
  await page.evaluate(([id, on]) => {
    const m = JSON.parse(localStorage.getItem('keel.card')) || {};
    localStorage.setItem('keel.card', JSON.stringify({ ...m, day: on, tiny: { ...(m.tiny || {}), [id]: { text: 'Find the old pass', of: 'Renew the pass', times: 1 } } }));
  }, [pass.id, day(0)]);
  await page.click('[data-act="one-hand"]');
  await page.waitForTimeout(200);
  const now = await stepText(page);
  await settle(page);
  assert.equal(pass.handed || '', '', 'not handed over');
  assert.equal(now, 'Find the old pass', 'the page shows what it is now');
  await ahead(page, 1200);
  await page.click('[data-act="one-hand"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(pass.handed, 'asked');
  assert.equal(letter.status, 'open');
  assert.deepEqual(errors, []);
  await ctx.close();

  // Without a Claude key nothing else reads the list while they type, so the box itself has to look.
  const other = fakeSheet();
  const shed = other.add('Paint the shed', { day: day(0), labels: ['personal'], at: AT });
  const plain = await open(other, { view: 'home', mode: 'personal', init: CLOCK });
  await settle(plain.page);
  await askNow(plain.page);
  await openWays(plain.page, 'move-ways', 'ways-first');
  await plain.page.fill('#first-text', 'Borrow a ladder');
  await elsewhere(plain.page, other, shed, over());
  await plain.page.press('#first-text', 'Enter');
  await plain.page.waitForSelector('#dump', { timeout: 5000 });
  assert.equal((await plain.page.locator('.toast').innerText()).trim(), 'That was finished on another device.');
  await settle(plain.page);
  assert.equal(other.rows().size, 1);
  assert.deepEqual(plain.errors, []);
  await plain.ctx.close();
});

test('two devices and Claude at the same time: no message says what is not so, and a plan that has come in is not wiped without the question', async () => {
  const api = fakeSheet();
  const hall = api.add('Book the hall', { day: day(0), labels: ['personal'], step: 'Email the caretaker', at: { ...AT, impact: 90 } });
  const yard = api.add('Sweep the yard', { day: day(0), labels: ['personal'], at: { ...AT, impact: 75 } });
  const chairs = api.add('Order the chairs', { day: day(0), labels: ['personal'], at: { ...AT, impact: 60 }, handed: 'asked', updated_at: '2026-01-05T09:00:00.000Z' });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', init: `${CLOCK}${PICKUP}` });
  const said = [];
  page.on('dialog', (d) => {
    said.push(d.message());
    return d.accept();
  });
  await settle(page);
  const line = () => page.locator('.toast').innerText().then((t) => t.trim());
  await askNow(page);
  assert.equal(await stepText(page), 'Email the caretaker');
  // Another device was first and a session has it already. This one does not know yet.
  api.change(hall.id, { handed: 'has', handed_link: SESSION });
  await page.click('[data-act="one-hand"]');
  await page.waitForSelector('#dump');
  await page.waitForFunction(() => /Claude had this already/.test((document.querySelector('.toast') || {}).innerText || ''), null, { timeout: 6000 });
  assert.equal(await line(), 'Claude had this already.', 'and nothing to take back by mistake');
  await settle(page);
  assert.deepEqual([hall.handed, hall.handed_link], ['has', SESSION], 'the list is as the session wrote it');
  assert.deepEqual(await moveCounts(page), {}, 'it was not handed over here');
  // This one is handed over here and saved. A session that takes it a moment later changes nothing about that message.
  await ahead(page, 1200);
  await askNow(page);
  assert.equal(await stepText(page), 'Sweep the yard');
  await page.click('[data-act="one-hand"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(yard.handed, 'asked');
  await elsewhere(page, api, yard, { handed: 'has', handed_link: SESSION });
  assert.match(await line(), /^Handed to Claude\.\s*Take it back$/);
  assert.deepEqual(await moveCounts(page), { handed: 1 });

  // "Not picked up" on this device, and a plan in the list by now: taking it back leaves the plan, and the page then shows it.
  await ahead(page, 1200);
  await askNow(page);
  assert.equal(await stepText(page), 'Order the chairs');
  assert.deepEqual(await waysOnPage(page), ['Claude has not picked this up', 'Take it back']);
  api.change(chairs.id, { handed: 'plan', handed_link: SESSION, updated_at: new Date().toISOString() });
  await page.click('[data-act="one-take"]');
  await page.waitForSelector('[data-act="one-plan"]');
  await settle(page);
  assert.deepEqual([chairs.handed, chairs.handed_link, said.length], ['plan', SESSION, 0], 'the plan is still there');
  assert.equal(await line(), 'Claude had started on this. It was not taken back.');
  assert.deepEqual(await moveCounts(page), { handed: 1 }, 'nor counted as taken back');
  assert.deepEqual(await waysOnPage(page), ['Claude has a plan', 'Open the plan']);

  // Taken back from the lists, where it asks: then both cells are empty.
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);
  await toLedger(page);
  await page.click('.tab[data-view="now"]');
  await page.waitForTimeout(450);
  if (await page.locator('[data-act="all"][aria-expanded="false"]').count()) await showAll(page);
  await page.click(`[data-row="${chairs.id}"] [data-act="toggle"]`);
  await page.click(`[data-row="${chairs.id}"] .detail [data-act="take-back"]`);
  await settle(page);
  assert.deepEqual([chairs.handed, chairs.handed_link, said.length], ['', '', 1]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"Take it back" is never on the page twice: asked for the next step, the message about the one before goes', async () => {
  const api = fakeSheet();
  api.add('Book the hall', { day: day(0), labels: ['personal'], at: { ...AT, impact: 90 } });
  api.add('Order the chairs', { day: day(0), labels: ['personal'], at: { ...AT, impact: 60 }, handed: 'asked', updated_at: '2026-01-05T09:00:00.000Z' });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', init: `${CLOCK}${PICKUP}` });
  await settle(page);
  await askNow(page);
  await page.click('[data-act="one-hand"]');
  await page.waitForSelector('#dump');
  assert.match(await page.locator('.toast').innerText(), /^Handed to Claude\.\s*Take it back$/);
  await page.fill('#dump', 'what now?');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.one');
  assert.equal(await stepText(page), 'Order the chairs');
  assert.equal(await page.getByText('Take it back').count(), 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the keyboard is never left on nothing: on Stop while the five minutes run, on Keep going when they are up, and then on the step', async () => {
  const api = fakeSheet();
  api.add('Book the hall', { day: day(0), labels: ['personal'], step: 'Email the caretaker', at: AT });
  // A phone that is slow to say that the screen may stay on.
  const locks = `window.locks = []; Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: () => new Promise((yes) => { window.allow = () => { const lock = { released: false, addEventListener() {}, release: async () => { lock.released = true; } }; window.locks.push(lock); yes(lock); }; }) } });`;
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', init: `${CLOCK}${locks}` });
  await settle(page);
  await askNow(page);
  const on = () => page.evaluate(() => document.activeElement.dataset.act || document.activeElement.tagName);
  await openWays(page, 'move-ways', 'ways-five');
  await page.waitForSelector('.five');
  assert.equal(await on(), 'five-stop');
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-act="one-stuck"]');
  assert.equal(await on(), 'one-about', 'the words of the step');
  // The phone allows it only now, when there is no clock any more: the screen is let go at once.
  await page.evaluate(() => window.allow());
  await page.waitForTimeout(50);
  assert.deepEqual(await page.evaluate(() => window.locks.map((l) => l.released)), [true]);
  await openWays(page, 'move-ways', 'ways-five');
  await page.waitForSelector('.five');
  await ahead(page, 301000);
  await page.waitForSelector('[data-act="five-on"]');
  assert.equal(await on(), 'five-on');
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-act="one-stuck"]');
  assert.equal(await on(), 'one-about');
  await openWays(page, 'move-ways', 'ways-five');
  await page.waitForSelector('.five');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-act="one-stuck"]');
  assert.equal(await on(), 'one-about', 'after Escape as well');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('with letters twice as large the bottom buttons scroll with the page, and nothing on it is cut off or covered', async () => {
  const api = fakeSheet();
  api.add('Book the hall for the spring meeting', { day: day(0), labels: ['personal'], step: 'Email the caretaker the day and the headcount', at: AT });
  // The last says whether the buttons are further down than the screen. With letters as they are nobody has to scroll for them.
  for (const [width, height, size, below] of [[390, 844, 32, true], [390, 844, 24, true], [360, 640, 32, true], [844, 390, 32, true], [320, 568, 16, false], [390, 844, 16, false]]) {
    const { ctx, page } = await open(api, { view: 'home', mode: 'personal', width, height, init: PICKUP });
    await settle(page);
    await page.evaluate((px) => { document.documentElement.style.fontSize = `${px}px`; }, size);
    await askNow(page);
    const found = await page.evaluate(() => {
      const name = (el) => el.dataset.act;
      const low = document.querySelector('.one-do').lastElementChild.getBoundingClientRect().bottom > window.innerHeight;
      const all = [...document.querySelectorAll('.one-step, .one-ways > *, .one-do > *')];
      const bad = [];
      const box = (el) => el.getBoundingClientRect();
      for (const el of all) {
        el.scrollIntoView({ block: 'nearest' });
        const b = box(el);
        if (b.top < -1 || b.left < -1 || b.right > window.innerWidth + 1 || (b.height <= window.innerHeight && b.bottom > window.innerHeight + 1)) bad.push(`${name(el)} cut off`);
        const at = [[0.5, 0.5], [0.1, 0.2], [0.9, 0.8]].map(([x, y]) => document.elementFromPoint(b.x + b.width * x, Math.min(b.y + b.height * y, window.innerHeight - 2)));
        if (!at.every((e) => el.contains(e))) bad.push(`${name(el)} covered`);
        for (const other of all) {
          const o = box(other);
          if (other !== el && b.left < o.right - 1 && o.left < b.right - 1 && b.top < o.bottom - 1 && o.top < b.bottom - 1) bad.push(`${name(el)} over ${name(other)}`);
        }
      }
      const main = document.querySelector('.one main');
      const one = document.querySelector('.one');
      return { bad, low, inner: main.scrollHeight > main.clientHeight + 1, sideways: one.scrollWidth > one.clientWidth + 1 };
    });
    const how = `${width}x${height} with ${size}px`;
    assert.deepEqual([found.bad, found.inner, found.sideways], [[], false, false], how);
    assert.equal(found.low, below, `${how}: ${below ? 'the page scrolls, the buttons with it' : 'every button is in view'}`);
    await ctx.close();
  }
});

// ---------- "Claude, do this" on every task, and "Pass it to someone" ----------
// Everybody here is made up. A number begins with 555 01, an address ends on example.com.

const PEOPLE = [
  { id: 'p1', name: 'Ms X', how: 'text', to: '+15550100123', at: 50 },
  { id: 'p2', name: 'Mr Y', how: 'email', to: 'y@example.com', at: 40 },
];
const knows = (...people) => `localStorage.getItem('keel.people') || localStorage.setItem('keel.people', ${JSON.stringify(JSON.stringify(people))});`;
const kept = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('keel.people') || '[]').map(({ name, how, to }) => `${name} | ${how} | ${to}`));
// Follows no link, and keeps the address each one had when the browser would have opened it.
const LINKS = `window.links = []; window.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href]');
  if (!a) return;
  let stopped = false;
  e.preventDefault();
  e.preventDefault = () => { stopped = true; };
  setTimeout(() => { if (!stopped) window.links.push(a.getAttribute('href')); });
}, true);`;
const links = (page) => page.evaluate(() => new Promise((yes) => { setTimeout(() => yes(window.links.splice(0)), 40); }));
const toastText = (page) => page.locator('.toast').innerText().then((t) => t.replace(/\s+/g, ' ').trim());
// A task in one of the lists, with its options open.
const optionsOf = async (page, t, view) => {
  if (view) {
    await page.click(`.tab[data-view="${view}"]`);
    await page.waitForFunction((v) => document.body.dataset.view === v, view);
  }
  if (view === 'ledger') await page.fill('#search', t.content);
  const title = page.locator(`[data-act="toggle"][data-id="${t.id}"]`).last();
  if (!(await title.count())) await page.click('[data-act="rest"][aria-expanded="false"]'); // "Show 3 more tasks for today"
  if (await title.getAttribute('aria-expanded') !== 'true') await title.click();
  await page.waitForSelector(`[data-act="drop"][data-id="${t.id}"]`);
};
const option = (page, act, t) => page.locator(`[data-act="${act}"][data-id="${t.id}"]`).last();
const noSheet = (page) => page.waitForFunction(() => !document.querySelector('.sheet'));
// The middle of something in a list, once it lies still there. Opening the options of a row moves what is below, and
// so does the word "Saving", which can have a line of its own in a row and goes when it is saved.
const still = async (page, selector) => {
  await page.waitForSelector(selector);
  return page.evaluate((what) => new Promise((yes) => {
    let last = '';
    let same = 0;
    const look = () => {
      const el = [...document.querySelectorAll(what)].at(-1);
      if (el) el.scrollIntoView({ block: 'center' }); // not under the row of tabs
      const b = el ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
      const at = [b.x + b.width / 2, b.y + b.height / 2];
      same = el && String(at) === last && !document.querySelector('.saving') ? same + 1 : 0;
      last = String(at);
      if (same >= 4) yes(at);
      else requestAnimationFrame(look);
    };
    look();
  }), selector);
};

test('"Claude, do this" is in the options of every kind of task, in every list, and they stay in that list', async () => {
  const api = fakeSheet();
  const kinds = {
    today: api.add('Email the caterer', { day: day(0), labels: ['work'], at: { ...AT, impact: 20 } }),
    first: api.add('Book the hall', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } }),
    repeats: api.add('Water the plants', { day: day(0), labels: ['work'], every: 'every week', at: { ...AT, impact: 15 } }),
    ahead: api.add('Print the banner', { day: day(5), labels: ['work'], at: AT }),
    waits: api.add('Hear back about the chairs', { day: day(2), labels: ['work', 'waiting'], at: AT }),
    thought: api.add('A choir for the party', { day: day(9), labels: ['work', 'thought'], at: AT }),
    deep: api.add('Write the whole plan', { day: day(0), labels: ['work', 'deep'], minutes: 120, at: { ...AT, impact: 10 } }),
    whole: api.add('Plan the party', { day: day(0), labels: ['work'], at: { ...AT, impact: 12 } }),
  };
  const step = api.add('Write the guest list', { parent: kinds.whole.id, order: 1, day: null });
  const { ctx, page, errors } = await open(api, { mode: 'work', init: PICKUP });
  await settle(page);
  const count = (t) => page.locator(`[data-act="hand"][data-id="${t.id}"]`).count();
  let n = 0;
  for (const [t, view] of [[kinds.today, 'now'], [kinds.repeats, 'now'], [kinds.whole, 'now'], [kinds.ahead, 'ahead'], [kinds.waits, 'waiting'], [kinds.deep, 'deep'], [kinds.thought, 'ledger'], [step, 'ledger']]) {
    const name = `${t.content}, in ${view}`;
    await optionsOf(page, t, view === 'now' ? null : view);
    const was = rest(api, t);
    const where = await page.evaluate(() => [document.body.dataset.view, location.hash]);
    assert.equal(await option(page, 'hand', t).innerText(), 'Claude, do this', name);
    await page.waitForTimeout(450);
    await option(page, 'hand', t).click();
    n += 1;
    assert.equal(await toastText(page), 'Handed to Claude. Take it back', name);
    assert.deepEqual(await page.evaluate(() => [document.body.dataset.view, location.hash]), where, `${name}: still in the same list`);
    assert.equal(await count(t), 0, `${name}: not offered twice`);
    assert.equal(await page.locator(`[data-act="pass"][data-id="${t.id}"]`).count(), 0, `${name}: what Claude has is not passed to somebody as well`);
    assert.ok(await page.locator('.meta, li', { hasText: 'Claude has this' }).count() > 0, `${name}: the list says who has it`);
    await settle(page);
    assert.deepEqual([t.handed, t.handed_link], ['asked', ''], name);
    assert.equal(rest(api, t), was, `${name}: nothing else about it changed`);
    // "Take it back" is in the message and in the options.
    if (n % 2) await page.click('.toast [data-act="undo"]');
    else await option(page, 'take-back', t).click();
    await settle(page);
    assert.equal(t.handed, '', `${name}: taken back`);
    assert.deepEqual(await page.evaluate(() => [document.body.dataset.view, location.hash]), where);
    assert.equal(await count(t) > 0, true, `${name}: offered again`);
  }
  assert.deepEqual(await moveCounts(page), { handed: n, tookBack: n }, 'nothing is counted as chosen in "Get it moving"');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"Claude, do this" on the first card on Now: they stay on Now, the next one comes up, and "Take it back" brings it back', async () => {
  const api = fakeSheet();
  const hall = api.add('Book the hall', { day: day(0), labels: ['work'], step: 'Email the caretaker', at: { ...AT, impact: 95 } });
  const chairs = api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 40 } });
  const { ctx, page, errors } = await open(api, { mode: 'work', all: false, init: PICKUP });
  await settle(page);
  const step = () => page.locator('.card-step').innerText();
  assert.equal(await step(), 'Email the caretaker');
  assert.deepEqual(await page.locator('.card-do > *').allInnerTexts(), ['Done', 'Not now', 'Claude, do this']);
  await beat(page);
  await page.click('[data-act="card-hand"]');
  assert.equal(await toastText(page), 'Handed to Claude. Take it back');
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'now');
  assert.equal(await step(), 'Order the chairs');
  await settle(page);
  assert.deepEqual([hall.handed, hall.checked, hall.due.date], ['asked', false, day(0)]);
  await page.click('.toast [data-act="undo"]');
  assert.equal(await step(), 'Email the caretaker', 'the same one is back on the card');
  await settle(page);
  assert.equal(hall.handed, '');

  // Changed on another device since the card was drawn: the tap was for what was on the screen.
  await beat(page);
  api.change(hall.id, { step: 'Call the caretaker' });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => document.querySelector('.card-step').innerText === 'Call the caretaker');
  await page.evaluate(() => document.querySelector('[data-act="card-hand"]').click());
  await settle(page);
  assert.equal(await step(), 'Call the caretaker');
  assert.equal(hall.handed, '', 'in the moment it changes a tap does nothing');
  // A smaller step was made of it in another window: the tap was for the words on the screen.
  await beat(page);
  await page.evaluate(([id, on]) => {
    const m = JSON.parse(localStorage.getItem('keel.card') || '{}');
    localStorage.setItem('keel.card', JSON.stringify({ rest: {}, last: [], begun: [], skips: {}, run: 0, ...m, day: on, tiny: { [id]: { text: 'Find the number', of: 'Call the caretaker', times: 1, did: [] } } }));
  }, [hall.id, day(0)]);
  await page.click('[data-act="card-hand"]');
  await settle(page);
  assert.deepEqual([hall.handed, await step()], ['', 'Find the number'], 'another step than the one on the screen is not handed over');
  // The switch was turned off in another window: nothing is handed over and the button goes.
  await page.evaluate(() => localStorage.setItem('keel.pickup', 'false'));
  await beat(page);
  await page.click('[data-act="card-hand"]');
  await page.waitForFunction(() => !document.querySelector('[data-act="card-hand"]'));
  await settle(page);
  assert.deepEqual([hall.handed, chairs.handed], ['', '']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('with the switch off no list and no card says a word about handing over, and a task the pickup would not find is never offered to it', async () => {
  const fill = () => {
    const api = fakeSheet();
    const odd = api.add('Typed into the sheet by hand', { day: day(0), labels: ['work'], at: { ...AT, impact: 10 }, id: 'my own id' });
    return { api, odd, hall: api.add('Book the hall', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } }), chairs: api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 40 } }) };
  };
  const off = fill();
  const a = await open(off.api, { mode: 'work', all: false });
  await settle(a.page);
  assert.deepEqual(await a.page.locator('.card-do > *').allInnerTexts(), ['Done', 'Not now']);
  await showAll(a.page);
  await optionsOf(a.page, off.chairs);
  assert.equal(await option(a.page, 'pass', off.chairs).innerText(), 'Pass it to someone', 'passing it on needs no switch');
  assert.equal(await a.page.locator('#main', { hasText: 'Claude' }).count(), 0);
  // Not even when something else asks for it.
  await a.page.evaluate((id) => {
    const b = document.createElement('button');
    b.dataset.act = 'hand';
    b.dataset.id = id;
    document.querySelector('#main').append(b);
    b.click();
  }, off.chairs.id);
  await settle(a.page);
  assert.deepEqual([off.chairs.handed || '', off.api.writes().length], ['', 0]);
  assert.deepEqual(a.errors, []);
  await a.ctx.close();

  const on = fill();
  const b = await open(on.api, { mode: 'work', init: PICKUP });
  await settle(b.page);
  await optionsOf(b.page, on.odd);
  assert.equal(await b.page.locator('[data-act="hand"][data-id="my own id"]').count(), 0);
  assert.equal(await option(b.page, 'pass', on.odd).count(), 1, 'it can be passed to somebody all the same');
  await optionsOf(b.page, on.chairs);
  assert.equal(await option(b.page, 'hand', on.chairs).count(), 1);
  assert.deepEqual(b.errors, []);
  await b.ctx.close();

  // Nor on the card, on the step page and in its sheet, when it is the first in the order.
  const first = fakeSheet();
  first.add('Typed into the sheet by hand', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 }, id: 'my own id' });
  const c = await open(first, { mode: 'work', all: false, init: PICKUP });
  await settle(c.page);
  assert.deepEqual(await c.page.locator('.card-do > *').allInnerTexts(), ['Done', 'Not now']);
  await toHome(c.page);
  await askNow(c.page);
  assert.equal(await stepText(c.page), 'Typed into the sheet by hand');
  assert.deepEqual(await waysOnPage(c.page), []);
  await stuck(c.page);
  assert.deepEqual(await sheetRows(c.page), ['Pass it to someone', 'Make it smaller', 'More ways', 'Not today']);
  assert.deepEqual(c.errors, []);
  await c.ctx.close();
});

test('a step inside a task, handed over from the search: its task waits for it, and the step page speaks of that step', async () => {
  const api = fakeSheet();
  const party = api.add('Plan the party', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } });
  const list = api.add('Write the guest list', { parent: party.id, order: 1, day: null });
  api.add('Send the invitations', { parent: party.id, order: 2, day: null });
  const chairs = api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 40 } });
  const { ctx, page, errors } = await open(api, { mode: 'work', all: false, init: PICKUP });
  await settle(page);
  await optionsOf(page, list, 'ledger');
  await option(page, 'hand', list).click();
  await settle(page);
  assert.deepEqual([list.handed, party.handed || ''], ['asked', '']);
  await page.click('.tab[data-view="now"]');
  await showAll(page);
  assert.match(await page.locator(`.task:has([data-act="toggle"][data-id="${party.id}"]) .meta`).innerText(), /Next: Write the guest list\s+Claude has this/);
  await toHome(page);
  await askNow(page);
  assert.equal(await stepText(page), 'Order the chairs', 'the task whose step Claude has is not offered');
  // Handed over on another device while it is on the page: it stays there, and is not passed to somebody as well.
  await elsewhere(page, api, chairs, { handed: 'asked' });
  assert.equal(await stepText(page), 'Order the chairs');
  await stuck(page);
  assert.deepEqual(await sheetRows(page), ['Make it smaller', 'More ways', 'Not today']);
  await page.keyboard.press('Escape');
  await noSheet(page);
  await elsewhere(page, api, chairs, { handed: '' });
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');
  // Its plan is there: the step is back, and the page speaks of that step and not of the task around it.
  await elsewhere(page, api, list, { handed: 'plan', handed_link: SESSION });
  await page.reload(); // what was on the page last is kept for a while. This is a new visit
  await page.waitForSelector('#dump');
  await settle(page);
  await askNow(page);
  assert.equal(await stepText(page), 'Write the guest list');
  assert.deepEqual(await waysOnPage(page), ['Claude has a plan', 'Open the plan']);
  assert.equal(await page.locator('[data-act="one-plan"]').getAttribute('href'), SESSION);
  await stuck(page);
  assert.deepEqual(await sheetRows(page), ['Pass it to someone', 'Make it smaller', 'More ways', 'Not today'], 'what has a plan is not handed over again');
  await page.keyboard.press('Escape');
  await noSheet(page);
  await elsewhere(page, api, list, { handed: 'done' });
  page.on('dialog', (d) => d.accept());
  await page.waitForTimeout(450);
  await page.click('[data-act="one-take"]');
  await settle(page);
  assert.deepEqual([list.handed, list.handed_link, party.handed || '', chairs.handed || ''], ['', '', '', ''], 'taken back from the step, which is where it stood');
  assert.deepEqual(errors, []);
  await ctx.close();
  // The card on Now goes by the step as well: with a plan there is nothing to hand over.
  api.change(list.id, { handed: 'plan', handed_link: SESSION });
  const card = await open(api, { mode: 'work', all: false, init: PICKUP });
  await settle(card.page);
  assert.equal(await card.page.locator('.card-step').innerText(), 'Write the guest list');
  assert.deepEqual(await card.page.locator('.card-do > *').allInnerTexts(), ['Done', 'Not now']);
  assert.deepEqual(card.errors, []);
  await card.ctx.close();
});

test('the same work is not offered twice: a task while Claude has a step in it, and a step while Claude has its task', async () => {
  const api = fakeSheet();
  const party = api.add('Plan the party', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } });
  const list = api.add('Write the guest list', { parent: party.id, order: 1, day: null });
  const invite = api.add('Send the invitations', { parent: party.id, order: 2, day: null });
  const chairs = api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 40 } });
  const { ctx, page, errors } = await open(api, { mode: 'work', all: false, init: `${PICKUP}${knows(...PEOPLE)}` });
  await settle(page);
  // What the options of a task have of the two, in the search.
  const has = async (t) => {
    await optionsOf(page, t, 'ledger');
    return [await option(page, 'hand', t).count(), await option(page, 'pass', t).count()].join(' ');
  };
  const all = async () => [await has(party), await has(list), await has(invite), await has(chairs)];
  const onNow = async () => {
    await page.click('.tab[data-view="now"]');
    await page.waitForSelector('.card');
    return [await page.locator('.card-step').innerText(), await page.locator('[data-act="card-hand"]').count()];
  };
  assert.deepEqual(await all(), ['1 1', '1 1', '1 1', '1 1']);
  assert.deepEqual(await onNow(), ['Write the guest list', 1]);

  // Claude has the step after the one that comes next. The task cannot go to Claude or to somebody as a whole, on the
  // card, on the page of the step or in its sheet. The step that is there is other work, and can be passed on.
  await elsewhere(page, api, invite, { handed: 'has', handed_link: SESSION });
  assert.deepEqual(await all(), ['0 0', '1 1', '0 0', '1 1']);
  assert.deepEqual(await onNow(), ['Write the guest list', 0]);
  await showAll(page);
  await optionsOf(page, party);
  assert.deepEqual([await option(page, 'hand', party).count(), await option(page, 'pass', party).count()], [0, 0], 'in the list as in the search');
  await toHome(page);
  await askNow(page);
  assert.equal(await stepText(page), 'Write the guest list');
  assert.deepEqual(await waysOnPage(page), []);
  await stuck(page);
  assert.deepEqual(await sheetRows(page), ['Pass it to someone', 'Make it smaller', 'More ways', 'Not today']);
  await page.keyboard.press('Escape');
  await noSheet(page);
  // Then Claude gets the task itself, on another device: now nothing of it is offered.
  await elsewhere(page, api, party, { handed: 'asked', updated_at: new Date().toISOString() });
  assert.equal(await stepText(page), 'Write the guest list');
  assert.deepEqual(await waysOnPage(page), ['Claude has this', 'Take it back']);
  await stuck(page);
  assert.deepEqual(await sheetRows(page), ['Make it smaller', 'More ways', 'Not today']);
  await page.keyboard.press('Escape');
  await noSheet(page);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);
  await toLedger(page);
  await elsewhere(page, api, invite, { handed: '', handed_link: '' });
  assert.deepEqual(await all(), ['0 0', '0 0', '0 0', '1 1']);

  // Taken back here, and before Undo is tapped a step of it was handed over elsewhere: Undo does not hand it over again.
  await optionsOf(page, party, 'ledger');
  await quiet(page);
  await option(page, 'take-back', party).click();
  await settle(page);
  assert.equal(await toastText(page), 'Taken back. Undo');
  await elsewhere(page, api, list, { handed: 'asked' });
  await quiet(page);
  await page.click('.toast [data-act="undo"]');
  await settle(page);
  assert.deepEqual([party.handed, list.handed], ['', 'asked']);
  // With a plan it is their turn, and the task as a whole can go to somebody.
  await elsewhere(page, api, list, { handed: 'plan', handed_link: SESSION });
  assert.deepEqual(await all(), ['1 1', '0 1', '1 1', '1 1']);
  // While the settings are being filled in the page is not drawn, so the button is still there. What has come in counts.
  await optionsOf(page, party, 'ledger');
  await page.locator('#settings-form input').first().focus();
  await elsewhere(page, api, invite, { handed: 'asked' });
  assert.equal(await option(page, 'hand', party).count(), 1);
  await quiet(page);
  await page.evaluate((id) => document.querySelector(`[data-act="hand"][data-id="${id}"]`).click(), party.id); // the cursor stays where it is, as on an iPhone
  await settle(page);
  assert.equal(party.handed, '');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"Pass it to someone": the form for the first one, the message with the words of the task, and it waits on them; Undo puts every cell back', async () => {
  const api = fakeSheet();
  const hall = api.add('Book the "big" hall & stage', { day: day(0), labels: ['work'], step: 'Email the caretaker', description: 'Their own words.\nTwo lines.', at: { ...AT, impact: 95 } });
  api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 40 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: `${PICKUP}${LINKS}` });
  await settle(page);
  const was = rest(api, hall);
  const before = api.writes().length;
  await askNow(page);
  await stuck(page);
  assert.deepEqual(await sheetRows(page), ['Claude, do this', 'Pass it to someone', 'Make it smaller', 'More ways', 'Not today']);
  await page.click('.sheet [data-act="move-pass"]');
  assert.equal(await sheetHead(page), 'Who takes it?');
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Book the "big" hall & stage', 'these words go into the message');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'person-name', 'nobody is saved yet, so it is the form at once');
  // The second half of a double tap, and then a tap with nothing filled in.
  await page.click('#person-go');
  assert.equal(await page.locator('#person-error').innerText(), '');
  await quiet(page);
  await page.click('#person-go');
  assert.equal(await page.locator('#person-error').innerText(), 'Write a name first.');
  await page.fill('#person-name', 'Ms X');
  await page.press('#person-name', 'Enter');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'person-to', 'Enter goes on to the number');
  await page.fill('#person-to', '12 34');
  await page.press('#person-to', 'Enter');
  assert.equal(await page.locator('#person-error').innerText(), 'That number is too short.');
  await page.fill('#person-to', '555 0100 / 555 0101');
  await page.press('#person-to', 'Enter');
  assert.equal(await page.locator('#person-error').innerText(), 'Write one number only.');
  // The box asks for what the way needs.
  await page.click('.sheet label:has-text("WhatsApp")');
  assert.equal(await page.locator('#person-error').innerText(), '');
  assert.equal(await page.locator('#person-to').getAttribute('placeholder'), 'Number, like +1 555 0100');
  await page.fill('#person-to', '555 010 0123');
  await page.click('#person-go');
  assert.equal(await page.locator('#person-error').innerText(), 'WhatsApp needs the country code in front, like +1 or +44.');
  await page.click('.sheet label:has-text("Email")');
  assert.deepEqual([await page.locator('#person-to').getAttribute('placeholder'), await page.locator('#person-to').getAttribute('inputmode')], ['Email address', 'email']);
  await page.click('.sheet label:has-text("Text")');
  assert.deepEqual([await links(page), await kept(page), api.writes().length - before], [[], [], 0], 'nothing was opened, kept or saved so far');

  await page.fill('#person-to', '+1 (555) 010-0123');
  await page.press('#person-to', 'Enter');
  await page.waitForSelector('#dump');
  assert.deepEqual(await links(page), [`sms:+15550100123?&body=${encodeURIComponent('Book the "big" hall & stage')}`]);
  assert.equal(await toastText(page), 'Passed to Ms X. Undo');
  assert.deepEqual(await kept(page), ['Ms X | text | +15550100123']);
  await settle(page);
  assert.deepEqual([hall.labels, hall.due.date, hall.fixed, hall.checked, hall.handed || ''], [['work', 'waiting'], day(3), false, false, ''], 'as after "I am waiting on someone for this"');
  assert.equal(hall.description, `Their own words.\nTwo lines.\n\nPassed to Ms X on ${day(0)}`);
  assert.deepEqual([hall.content, hall.step], ['Book the "big" hall & stage', 'Email the caretaker']);
  assert.deepEqual(await moveCounts(page), { why: 1, mvPass: 1 });
  await page.click('.toast [data-act="undo"]');
  await settle(page);
  assert.equal(rest(api, hall), was, 'every cell is as it was');
  assert.deepEqual(await kept(page), ['Ms X | text | +15550100123'], 'the person stays: only the passing on was taken back');

  // The next time the name is there: two taps.
  await page.waitForTimeout(450);
  await askNow(page);
  await stuck(page);
  await page.click('.sheet [data-act="move-pass"]');
  await quiet(page);
  assert.deepEqual(await sheetRows(page), ['Ms X / Text', 'Someone else']);
  await page.click('.sheet [data-act="pass-to"]');
  await page.waitForSelector('#dump');
  assert.deepEqual(await links(page), [`sms:+15550100123?&body=${encodeURIComponent('Book the "big" hall & stage')}`]);
  await settle(page);
  // The lists say who has it. It comes back in three days, when nothing arrives.
  await page.click('.home-list');
  await page.waitForSelector('.tabs');
  await page.click('.tab[data-view="waiting"]');
  assert.equal(await page.locator('.wait .who').innerText(), 'Ms X');
  assert.match(await page.locator('.wait .meta').innerText(), /Since [A-Z][a-z]{2} \d+/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('nothing about a person leaves the device but the name in the notes: not to the list, not to the settings, not to Claude', async () => {
  const api = fakeSheet();
  const hall = api.add('Book the hall', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } });
  const claude = fakeClaude();
  const { ctx, page, errors } = await open(api, { mode: 'work', claude, init: `${LINKS}${withKey()}` });
  const sent = [];
  page.on('request', (r) => sent.push(`${r.url()} ${JSON.stringify(r.headers())} ${r.postData() || ''}`));
  await settle(page);
  for (const [name, way, to] of [['Ms X', 'Text', '555 010 0123'], ['Mr Y', 'Email', 'y.last@example.com']]) {
    await optionsOf(page, hall, name === 'Ms X' ? null : 'waiting');
    await option(page, 'pass', hall).click();
    await quiet(page);
    if (await page.locator('.sheet [data-act="pass-else"]').count()) {
      await page.click('.sheet [data-act="pass-else"]');
      await quiet(page);
    }
    await page.fill('#person-name', name);
    await page.click(`.sheet label:has-text("${way}")`);
    await page.fill('#person-to', to);
    await page.click('#person-go');
    await noSheet(page);
    await settle(page);
  }
  // Something for Claude to read, and settings to save, so that everything that is sent has been sent.
  await page.fill('#capture', 'Ask about the stage');
  await page.press('#capture', 'Enter');
  await settle(page);
  await page.click('.tab[data-view="ledger"]');
  await page.click('#settings-form button[type="submit"]');
  await settle(page);
  assert.ok(claude.requests.length > 0 && api.writes().length > 2);
  const secret = /555\D{0,3}010\D{0,3}0123|5550100123|y\.last|keel\.people/;
  assert.ok(sent.length > 5 && !sent.some((s) => secret.test(s) || secret.test(decodeURIComponent(s.replace(/%(?![0-9a-f]{2})/gi, '%25')))), 'in no request');
  for (const [name, file] of api.files) assert.doesNotMatch(file.text, secret, name);
  assert.doesNotMatch(JSON.stringify(claude.requests), secret);
  // On the device they stand in one place, apart from the changes that wait to be sent.
  const where = await page.evaluate(() => Object.keys(localStorage).filter((k) => /5550100123|y\.last/.test(localStorage.getItem(k))));
  assert.deepEqual(where, ['keel.people']);
  assert.match(hall.description, /^Passed to Ms X on \S+\n\nPassed to Mr Y on \S+$/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"Pass it to someone" from the options in the lists: the row waits on them, and they stay in the list they were in', async () => {
  const api = fakeSheet();
  const hall = api.add('Book the hall', { day: day(0), labels: ['work'], at: { ...AT, impact: 20 } });
  api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } });
  const banner = api.add('Print the banner', { day: day(5), fixed: true, labels: ['work'], at: AT });
  const party = api.add('Plan the party', { day: day(0), labels: ['work'], at: { ...AT, impact: 30 } });
  const list = api.add('Write the guest list', { parent: party.id, order: 1, day: null });
  api.add('Send the invitations', { parent: party.id, order: 2, day: null });
  const { ctx, page, errors } = await open(api, { mode: 'work', init: `${LINKS}${knows(...PEOPLE, { id: 'p3', name: 'Ms Z', how: 'whatsapp', to: '+15550100124', at: 60 })}` });
  await settle(page);
  const passOn = async (t, view, name) => {
    const was = rest(api, t);
    await optionsOf(page, t, view);
    const here = await page.evaluate(() => document.body.dataset.view);
    await option(page, 'pass', t).click();
    assert.equal(await inert(page), true);
    await quiet(page);
    assert.equal(await page.locator('.sheet .sheet-title').innerText(), t.content);
    await page.click(`.sheet .to:has-text("${name}")`);
    await noSheet(page);
    assert.equal(await toastText(page), `Passed to ${name}. Undo`);
    assert.equal(await page.evaluate(() => document.body.dataset.view), here);
    assert.equal(await inert(page), false);
    await settle(page);
    assert.deepEqual([t.labels.includes('waiting'), t.due.date, t.fixed, t.description], [true, day(3), false, `Passed to ${name} on ${day(0)}`], t.content);
    return was;
  };
  // Closed again, nothing has happened, and the keyboard is back where it was.
  await optionsOf(page, hall);
  await option(page, 'pass', hall).click();
  await quiet(page);
  await page.keyboard.press('Escape');
  await noSheet(page);
  assert.equal(await page.evaluate(() => `${document.activeElement.dataset.act} ${document.activeElement.dataset.id}`), `pass ${hall.id}`);
  assert.equal(api.writes().length, 0);

  // In its first second no name takes a tap, wherever it lies.
  await option(page, 'pass', hall).click();
  await page.evaluate(() => document.querySelectorAll('.sheet .to').forEach((a) => a.click()));
  assert.deepEqual([await sheetHead(page), await links(page), await page.locator('.toast').count()], ['Who takes it?', [], 0]);
  await quiet(page);
  await page.keyboard.press('Escape');
  await noSheet(page);

  // Mail: the title is the subject, and there is nothing more to say.
  let was = await passOn(hall, null, 'Mr Y');
  assert.deepEqual(await links(page), ['mailto:y@example.com?subject=Book%20the%20hall']);
  await page.click('.toast [data-act="undo"]');
  await settle(page);
  assert.equal(rest(api, hall), was);
  // A day of their own is given back as their own.
  was = await passOn(banner, 'ahead', 'Ms Z');
  assert.deepEqual(await links(page), ['https://wa.me/15550100124?text=Print%20the%20banner']);
  await page.click('.toast [data-act="undo"]');
  await settle(page);
  assert.equal(rest(api, banner), was);
  assert.equal(banner.fixed, true);
  // One step out of a bigger task, found in the search: that step waits, and the rest of the task goes on.
  was = await passOn(list, 'ledger', 'Mr Y');
  assert.deepEqual(await links(page), ['mailto:y@example.com?subject=Write%20the%20guest%20list']);
  assert.deepEqual([party.labels, party.due.date, party.description || ''], [['work'], day(0), '']);
  await page.click('.toast [data-act="undo"]');
  await settle(page);
  assert.equal(rest(api, list), was);
  // The task itself with all its steps: its own title goes out, and not that of the step it is on.
  was = await passOn(party, 'now', 'Ms X');
  assert.deepEqual(await links(page), ['sms:+15550100123?&body=Plan%20the%20party']);
  await page.click('.toast [data-act="undo"]');
  await settle(page);
  assert.equal(rest(api, party), was);
  // Nothing of this was asked in "Get it moving", so nothing is counted for it.
  assert.deepEqual(await moveCounts(page), {});
  // Used last, first in the list.
  await optionsOf(page, hall, 'ledger');
  await option(page, 'pass', hall).click();
  assert.deepEqual(await sheetRows(page), ['Ms X / Text', 'Mr Y / Email', 'Ms Z / WhatsApp', 'Someone else']);
  await quiet(page);
  await page.click('.sheet .to:has-text("Ms Z")');
  await noSheet(page);
  await settle(page);
  // Somebody new is reached the way the last one was, until they tap another.
  await optionsOf(page, party, 'ledger');
  await option(page, 'pass', party).click();
  await quiet(page);
  await page.click('.sheet [data-act="pass-else"]');
  assert.equal(await page.locator('.sheet input:checked').getAttribute('value'), 'whatsapp');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('WhatsApp opens beside the app with the words filled in, and the app itself asks it for nothing', async () => {
  const api = fakeSheet();
  const hall = api.add('Book the hall', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } });
  api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 40 } });
  const { ctx, page, errors } = await open(api, { mode: 'work', view: 'home' });
  const seen = await standIn(ctx, 'wa.me');
  await settle(page);
  // Out of the form, where the address of the button is only known when it is tapped.
  await askNow(page);
  await stuck(page);
  await page.click('.sheet [data-act="move-pass"]');
  await quiet(page);
  await page.fill('#person-name', 'Ms Z');
  await page.click('.sheet label:has-text("WhatsApp")');
  await page.fill('#person-to', '+1 555 010 0124');
  const [tab] = await Promise.all([ctx.waitForEvent('page'), page.click('#person-go')]);
  await tab.waitForLoadState();
  assert.equal(tab.url(), 'https://wa.me/15550100124?text=Book%20the%20hall');
  assert.equal(await tab.evaluate(() => window.opener), null);
  assert.ok(seen.every((r) => r.frame().page() !== page && !r.headers().referer));
  await tab.close();
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(hall.description, `Passed to Ms Z on ${day(0)}`);
  // And out of the list of names, the next time.
  await page.waitForTimeout(450);
  await askNow(page);
  await stuck(page);
  await page.click('.sheet [data-act="move-pass"]');
  await quiet(page);
  const [next] = await Promise.all([ctx.waitForEvent('page'), page.click('.sheet .to')]);
  await next.waitForLoadState();
  assert.equal(next.url(), 'https://wa.me/15550100124?text=Order%20the%20chairs');
  await next.close();
  await page.waitForSelector('#dump');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('four names at most, then "Someone else" with the others, and then somebody new; a name is never read as a part of the page', async () => {
  const api = fakeSheet();
  const hall = api.add('Book the <b>hall</b> "now"', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } });
  const nasty = 'Y "<img src=x onerror=bad=1>" & \'Z\'';
  const many = [...['A', 'B', 'C'].map((n, i) => ({ id: `m${i}`, name: `Ms ${n}`, how: 'text', to: `+1555010012${i}`, at: 90 - i })), { id: '"><b>', name: nasty, how: 'text', to: '+15550100129', at: 80 },
    { id: 'e1', name: 'Ms D', how: 'text', to: '+15550100130', at: 70 }, { id: 'e2', name: 'Ms D', how: 'text', to: '+15550100131', at: 60 }, { id: 'broken', name: 'No number', how: 'text', to: 'javascript:window.bad=1', at: 99 }];
  const { ctx, page, errors } = await open(api, { mode: 'work', init: `${LINKS}${knows(...many)}` });
  await settle(page);
  await optionsOf(page, hall);
  await option(page, 'pass', hall).click();
  await quiet(page);
  assert.deepEqual(await sheetRows(page), ['Ms A / Text', 'Ms B / Text', 'Ms C / Text', `${nasty} / Text`, 'Someone else']);
  await page.click('.sheet [data-act="pass-else"]');
  await quiet(page);
  assert.deepEqual(await sheetRows(page), ['Ms D / Text, +15550100130', 'Ms D / Text, +15550100131', 'Someone new'], 'two with the same name are told apart');
  await page.click('.sheet [data-act="pass-else"]');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'person-name');
  await page.keyboard.press('Escape');
  await noSheet(page);
  await option(page, 'pass', hall).click();
  await quiet(page);
  await page.click('.sheet .to >> nth=3');
  await noSheet(page);
  assert.deepEqual(await links(page), [`sms:+15550100129?&body=${encodeURIComponent('Book the <b>hall</b> "now"')}`]);
  assert.equal(await toastText(page), `Passed to ${nasty}. Undo`);
  await settle(page);
  assert.equal(hall.description, `Passed to ${nasty} on ${day(0)}`);
  await page.click('.tab[data-view="waiting"]');
  assert.equal(await page.locator('.wait .who').innerText(), nasty);
  await page.click('.tab[data-view="ledger"]');
  assert.equal(await page.locator('#people-box li span').first().innerText().then((t) => t.split('\n')[0]), nasty);
  await page.fill('#search', 'hall');
  await page.waitForSelector(`.task [data-act="toggle"][data-id="${hall.id}"]`);
  assert.ok((await page.locator(`.task:has([data-act="toggle"][data-id="${hall.id}"]) .meta`).last().innerText()).includes(`Waiting on ${nasty}`));
  assert.equal(await page.locator('#app img').count(), 0);
  await page.fill('#search', '');
  // Changed and removed by an id that holds the same signs.
  await page.locator('#people-box [data-act="person-edit"]').first().click();
  assert.equal(await page.inputValue('#person-name'), nasty);
  await page.keyboard.press('Escape');
  await noSheet(page);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.act), 'person-edit');
  assert.deepEqual([await page.locator('#app img, #overlay img, #toast img').count(), await page.evaluate(() => window.bad)], [0, undefined]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('one step of a bigger task on the step page: only that step waits, and the next one is there to do', async () => {
  const api = fakeSheet();
  const party = api.add('Plan the party', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } });
  const list = api.add('Write the guest list', { parent: party.id, order: 1, day: null });
  const invite = api.add('Send the invitations', { parent: party.id, order: 2, day: null });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: `${LINKS}${knows(...PEOPLE)}` });
  await settle(page);
  const was = [rest(api, party), rest(api, list), rest(api, invite)];
  const pass = async () => {
    await page.click('.sheet [data-act="move-pass"]');
    await quiet(page);
    assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Write the guest list');
    // The task it is part of can be the very thing this person should not hear of: a party for them.
    assert.equal(await page.evaluate(() => /party/i.test(decodeURIComponent(document.querySelector('.sheet').innerHTML))), false);
    await page.click('.sheet .to:has-text("Mr Y")');
    await page.waitForSelector('#dump');
    assert.deepEqual(await links(page), ['mailto:y@example.com?subject=Write%20the%20guest%20list']);
    await settle(page);
  };
  await askNow(page);
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('#dump');
  await awake(page, party.id);
  await quiet(page);
  // After a second "Not now" its task rests. Passed on, the rest of it can go on at once.
  await askNow(page);
  assert.equal(await stepText(page), 'Write the guest list');
  await page.click('[data-act="card-rest"]');
  await page.waitForSelector('.sheet.moving');
  assert.equal(await resting(page, party.id), true);
  await quiet(page);
  await pass();
  assert.deepEqual([list.labels.includes('waiting'), list.due.date, list.description], [true, day(3), `Passed to Mr Y on ${day(0)}`]);
  assert.deepEqual([rest(api, party), rest(api, invite)], [was[0], was[2]], 'nothing else in it changed');
  assert.equal(await resting(page, party.id), false);
  await page.waitForTimeout(450);
  await askNow(page);
  assert.equal(await stepText(page), 'Send the invitations');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#dump');
  assert.deepEqual(await moveCounts(page), { why: 1, mvPass: 1 });
  // Passed on as the last step that was left, and taken back.
  await elsewhere(page, api, list, JSON.parse(was[1]));
  await askNow(page);
  await stuck(page);
  await pass();
  await page.click('.toast [data-act="undo"]');
  await settle(page);
  assert.deepEqual([rest(api, party), rest(api, list), rest(api, invite)], was, 'every cell of all three');
  assert.deepEqual(errors, []);
  await ctx.close();

  // The whole task after a second "Not now": Undo takes back the passing on, and it still rests, as with "I am waiting on someone for this".
  const other = fakeSheet();
  const hall = other.add('Book the hall', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } });
  const b = await open(other, { view: 'home', mode: 'work', init: `${LINKS}${knows(...PEOPLE)}` });
  await settle(b.page);
  await askNow(b.page);
  await b.page.click('[data-act="card-rest"]');
  await b.page.waitForSelector('#dump');
  await awake(b.page, hall.id);
  await quiet(b.page);
  await askNow(b.page);
  await b.page.click('[data-act="card-rest"]');
  await b.page.waitForSelector('.sheet.moving');
  await quiet(b.page);
  await b.page.click('.sheet [data-act="move-pass"]');
  await quiet(b.page);
  await b.page.click('.sheet .to:has-text("Mr Y")');
  await b.page.waitForSelector('#dump');
  await b.page.waitForTimeout(450);
  await b.page.click('.toast [data-act="undo"]');
  await settle(b.page);
  assert.deepEqual([hall.labels, await resting(b.page, hall.id)], [['work'], true]);
  assert.deepEqual(b.errors, []);
  await b.ctx.close();
});

test('back from the message: "Passed to Ms X." is there once more with its Undo, for a few seconds and only then', async () => {
  const api = fakeSheet();
  const hall = api.add('Book the hall', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: `${CLOCK}${LINKS}${knows(...PEOPLE)}` });
  await settle(page);
  const was = rest(api, hall);
  const pass = async () => {
    await ahead(page, 1200);
    await askNow(page);
    await openWays(page, 'move-pass', 'pass-to');
    await page.waitForSelector('#dump');
    await settle(page);
    assert.ok(hall.labels.includes('waiting'));
  };
  const undone = async () => {
    await page.click('.toast [data-act="undo"]');
    await settle(page);
    assert.equal(rest(api, hall), was);
  };
  const says = () => page.locator('.toast').count();
  const away = async (minutes) => {
    await page.evaluate(putAway);
    assert.equal(await says(), 0);
    await ahead(page, minutes * 60000);
    await page.evaluate(bringBack);
  };
  await pass();
  await away(5);
  assert.equal(await toastText(page), 'Passed to Ms X. Undo');
  assert.equal(await page.locator('.toast [data-act="undo"][data-near]').count(), 1, 'a second tap beside this one does nothing either');
  assert.equal(await onHome(page), true, 'over the empty page');
  await undone();
  // Once: the next time the app is opened nothing is said.
  await away(1);
  assert.equal(await says(), 0, 'it was taken back');
  await pass();
  await away(1);
  assert.equal(await says(), 1);
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 9000 });
  await away(1);
  assert.equal(await says(), 0, 'said once');
  await elsewhere(page, api, hall, JSON.parse(was));
  // Much later it is a new visit.
  await pass();
  await away(25);
  assert.equal(await says(), 0);
  await elsewhere(page, api, hall, JSON.parse(was));
  // Put away long after the message: that was for something else.
  await pass();
  await ahead(page, 61000);
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 9000 });
  await away(1);
  assert.equal(await says(), 0);
  await elsewhere(page, api, hall, JSON.parse(was));
  // A phone that says it is in front before it shows the page: said when the page is there, and not lost before.
  await pass();
  await page.evaluate(putAway);
  await ahead(page, 5 * 60000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.evaluate(bringBack);
  assert.equal(await toastText(page), 'Passed to Ms X. Undo');
  await undone();
  // It does not wait any more by the time the app is left: there is nothing to say.
  await pass();
  await page.click('.home-list');
  await optionsOf(page, hall, 'waiting');
  await option(page, 'not-waiting', hall).click();
  await settle(page);
  assert.equal(hall.labels.includes('waiting'), false);
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 9000 });
  await away(1);
  assert.equal(await says(), 0, 'it is theirs again');
  await toHome(page);
  await elsewhere(page, api, hall, JSON.parse(was));
  // Finished on another device in between, which comes in once they are back: Undo says so, and opens nothing again.
  await pass();
  await page.evaluate(putAway);
  await elsewhere(page, api, hall, { checked: true, status: 'done', finished_at: new Date().toISOString() });
  await page.evaluate(bringBack);
  await settle(page);
  assert.equal(await toastText(page), 'Passed to Ms X. Undo');
  await page.click('.toast [data-act="undo"]');
  assert.equal(await toastText(page), 'That was finished on another device.');
  await settle(page);
  assert.deepEqual([hall.status, hall.labels.includes('waiting')], ['done', true]);
  await elsewhere(page, api, hall, { ...JSON.parse(was), checked: false, status: 'open', finished_at: null });
  // On a computer another window comes in front and this one stays in sight.
  await pass();
  await page.evaluate(bringBack); // looked at a moment ago, so that coming back does not look again
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 9000 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal(await says(), 0, 'the app was never left');
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  assert.equal(await says(), 0);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal(await toastText(page), 'Passed to Ms X. Undo');
  await undone();
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('changed, finished or given to Claude on another device while "Who takes it?" is open: no message opens, and a line says why', async () => {
  const api = fakeSheet();
  const over = () => ({ checked: true, status: 'done', finished_at: new Date().toISOString() });
  const [hall, chairs, banner, yard, pass] = ['Book the hall', 'Order the chairs', 'Print the banner', 'Sweep the yard', 'Renew the pass'].map((t, i) => api.add(t, { day: day(0), labels: ['work'], at: { ...AT, impact: 95 - i * 10 } }));
  const { ctx, page, errors } = await open(api, { mode: 'work', init: `${CLOCK}${LINKS}` });
  await settle(page);
  const form = async (t, name, to) => {
    await optionsOf(page, t);
    await option(page, 'pass', t).click();
    await ahead(page, 1200);
    if (await page.locator('.sheet [data-act="pass-else"]').count()) await page.click('.sheet [data-act="pass-else"]');
    await ahead(page, 1200);
    await page.fill('#person-name', name);
    await page.fill('#person-to', to);
  };
  const nothing = async (t, text) => {
    await page.click('#person-go');
    await noSheet(page);
    assert.equal(await toastText(page), text, t.content);
    assert.deepEqual(await links(page), [], `${t.content}: no message was opened`);
    await settle(page);
    assert.deepEqual([(t.labels || []).includes('waiting'), t.description || ''], [false, ''], t.content);
  };
  await form(chairs, 'Ms X', '555 010 0123');
  await elsewhere(page, api, chairs, over());
  await nothing(chairs, 'That was finished on another device.');
  assert.deepEqual(await kept(page), ['Ms X | text | 5550100123'], 'who was typed is there the next time');
  await form(banner, 'Mr Y', '555 010 0124');
  await elsewhere(page, api, banner, { content: 'Print two banners' });
  await nothing(banner, 'That has changed meanwhile. It was not passed on.');
  await form(yard, 'Ms Z', '555 010 0125');
  await elsewhere(page, api, yard, { handed: 'asked' });
  await nothing(yard, 'That has changed meanwhile. It was not passed on.');
  assert.equal(yard.handed, 'asked');
  // Nothing typed: the sheet closes by itself, and says why too.
  await optionsOf(page, pass);
  await option(page, 'pass', pass).click();
  await ahead(page, 1200);
  await elsewhere(page, api, pass, over());
  await noSheet(page);
  assert.equal(await toastText(page), 'That was finished on another device.');
  // On the step page: the step was rewritten.
  await toHome(page);
  await ahead(page, 1200);
  await askNow(page);
  assert.equal(await stepText(page), 'Book the hall');
  await openWays(page, 'move-pass');
  await elsewhere(page, api, hall, { step: 'Call the caretaker' });
  await page.click('.sheet .to:has-text("Ms X")');
  await noSheet(page);
  assert.equal(await toastText(page), 'That has changed meanwhile. It was not passed on.');
  assert.deepEqual(await links(page), []);
  assert.equal(await stepText(page), 'Call the caretaker', 'and the new step is on the page');
  // The step stands as it was, and the title was rewritten: that is what would have gone out. The sheet still shows what
  // it was asked with, with the people to choose from and with the form.
  await openWays(page, 'move-pass');
  await elsewhere(page, api, hall, { content: 'Do not book the hall' });
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Book the hall');
  await page.click('.sheet .to:has-text("Ms X")');
  await noSheet(page);
  assert.equal(await toastText(page), 'That has changed meanwhile. It was not passed on.');
  assert.equal(await stepText(page), 'Call the caretaker');
  await openWays(page, 'move-pass', 'pass-else');
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Do not book the hall');
  await page.fill('#person-name', 'Mr V');
  await page.fill('#person-to', '555 010 0126');
  await elsewhere(page, api, hall, { content: 'Book the small hall' });
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Do not book the hall');
  await nothing(hall, 'That has changed meanwhile. It was not passed on.');
  // Asked again, it is about the words as they are now.
  await openWays(page, 'move-pass');
  assert.equal(await page.locator('.sheet .sheet-title').innerText(), 'Book the small hall');
  await page.click('.sheet .to:has-text("Ms X")');
  await page.waitForSelector('#dump');
  assert.deepEqual(await links(page), ['sms:5550100123?&body=Book%20the%20small%20hall']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('passed on without a connection: it waits here, is sent once, and what another device wrote in between stays', async () => {
  const api = fakeSheet();
  const hall = api.add('Book the hall', { day: day(0), labels: ['work'], description: 'First words', at: { ...AT, impact: 95 } });
  api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 40 } });
  const { ctx, page, errors } = await open(api, { mode: 'work', init: `${LINKS}${knows(...PEOPLE)}` });
  await settle(page);
  api.offline = true;
  await optionsOf(page, hall);
  await option(page, 'pass', hall).click();
  await quiet(page);
  await page.click('.sheet .to:has-text("Ms X")');
  await noSheet(page);
  assert.equal((await links(page)).length, 1);
  assert.equal(await toastText(page), 'Passed to Ms X. Undo');
  await settle(page);
  assert.equal(hall.description, 'First words', 'not sent yet');
  await page.reload();
  await page.waitForSelector('.tabs');
  // Another device, with the version before this one, adds words and a deadline.
  api.change(hall.id, { description: 'First words\n\nThe stage too', deadline: { date: day(20) } });
  api.offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await settle(page);
  assert.equal(hall.description, `First words\n\nThe stage too\n\nPassed to Ms X on ${day(0)}`);
  assert.deepEqual([hall.labels, hall.due.date, hall.deadline.date], [['work', 'waiting'], day(3), day(20)]);
  assert.equal(await waiting(page), 0);
  // The other device reads who it waits on out of the same notes.
  const other = await open(api, { mode: 'work', view: 'waiting', all: false });
  await settle(other.page);
  assert.equal(await other.page.locator('.wait .who').innerText(), 'Ms X');
  assert.deepEqual(await kept(other.page), [], 'and knows no number');
  assert.deepEqual([...errors, ...other.errors], []);
  await other.ctx.close();
  await ctx.close();
});

test('Undo after something else has changed takes back only the passing on', async () => {
  const api = fakeSheet();
  const hall = api.add('Book the hall', { day: day(0), labels: ['work'], description: 'First words', at: { ...AT, impact: 95 } });
  const { ctx, page, errors } = await open(api, { mode: 'work', view: 'home', init: `${CLOCK}${LINKS}${knows(...PEOPLE)}` });
  await settle(page);
  await askNow(page);
  await openWays(page, 'move-pass', 'pass-to');
  await page.waitForSelector('#dump');
  await settle(page);
  await page.evaluate(putAway);
  // They write the message. On another device the task gets more words, another title and a day of its own.
  await ahead(page, 60000);
  await elsewhere(page, api, hall, { content: 'Book the big hall', description: `${hall.description}\n\nMore words`, labels: ['work', 'waiting', 'deep'], due: { ...hall.due, date: day(9) }, fixed: true });
  await page.evaluate(bringBack);
  await page.click('.toast [data-act="undo"]');
  await settle(page);
  assert.deepEqual([hall.content, hall.description, hall.labels, hall.due.date, hall.fixed], ['Book the big hall', 'First words\n\nMore words', ['work', 'deep'], day(9), true]);
  // The day they picked can be the one the app had picked: now it is theirs, and stays.
  await elsewhere(page, api, hall, { labels: ['work'], due: { ...hall.due, date: day(0) }, fixed: false });
  await ahead(page, 1200);
  await askNow(page);
  await openWays(page, 'move-pass', 'pass-to');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.deepEqual([hall.due.date, hall.fixed], [day(3), false]);
  await elsewhere(page, api, hall, { fixed: true });
  await page.click('.toast [data-act="undo"]');
  await settle(page);
  assert.deepEqual([hall.labels, hall.due.date, hall.fixed], [['work'], day(3), true]);
  // One that waited on somebody before waits on them again, and nothing is said about it later.
  await elsewhere(page, api, hall, { labels: ['work', 'waiting'], due: { ...hall.due, date: day(2) }, fixed: false, description: `Passed to Mr Y on ${day(-1)}` });
  const was = rest(api, hall);
  await page.click('.home-list');
  await optionsOf(page, hall, 'waiting');
  await ahead(page, 1200);
  await option(page, 'pass', hall).click();
  await ahead(page, 1200);
  await page.click('.sheet .to:has-text("Ms X")');
  await noSheet(page);
  await settle(page);
  assert.equal(await page.locator('.wait .who').innerText(), 'Ms X');
  await page.click('.toast [data-act="undo"]');
  await settle(page);
  assert.equal(rest(api, hall), was);
  assert.equal(await page.locator('.wait .who').innerText(), 'Mr Y');
  await page.evaluate(putAway);
  await page.evaluate(bringBack);
  assert.equal(await page.locator('.toast').count(), 0, 'it was taken back');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('waiting again on somebody who is not named: the name from before does not stand for it', async () => {
  const api = fakeSheet();
  const claude = fakeClaude();
  const old = (more = '') => `Passed to Ms X on ${day(-20)}${more}`;
  const [hall, chairs, banner, yard] = ['Book the hall', 'Order the chairs', 'Print the banner', 'Sweep the yard'].map((t, i) => api.add(t, { day: day(i === 1 ? -4 : 0), fixed: i === 1, labels: ['work'], description: old(), at: { ...AT, impact: 95 - i * 10 } }));
  for (const t of ['Fold the napkins', 'Wash the car']) api.add(t, { day: day(-2), fixed: true, labels: ['work'], at: { ...AT, impact: 10 } });
  const { ctx, page, errors } = await open(api, { mode: 'work', claude, init: withKey() });
  await settle(page);
  const now = old(`\n\nWaiting on someone since ${day(0)}`);
  // In the options, with its Undo.
  await optionsOf(page, hall);
  await option(page, 'waiting', hall).click();
  await settle(page);
  assert.equal(hall.description, now);
  await page.click('.toast [data-act="undo"]');
  await settle(page);
  assert.deepEqual([hall.description, hall.labels, hall.due.date], [old(), ['work'], day(0)]);
  await optionsOf(page, hall);
  await option(page, 'waiting', hall).click();
  await settle(page);
  // One by one, for what was carried over.
  await page.click('[data-act="sweep"][data-kind="carried"]');
  await beat(page);
  assert.equal(await page.locator('.over-title').innerText(), 'Order the chairs');
  await page.click('[data-act="sweep-do"][data-do="waiting"]');
  await settle(page);
  assert.equal(chairs.description, now);
  await page.click('[data-act="sweep-close"]');
  // By telling Claude, with its Undo.
  claude.answer = (body) => ({ text: 'One change.', calls: [{ name: 'edit_task', input: { task: claude.ref(body, 'Print the banner'), ...KEEP, waiting: true } }] });
  await page.click('[data-act="claude-open"]');
  await page.fill('#claude-text', 'I am waiting on someone for the banner');
  await page.press('#claude-text', 'Enter');
  await page.waitForSelector('.claude-steps');
  await page.click('#claude-apply');
  await settle(page);
  assert.ok(banner.labels.includes('waiting'));
  assert.equal(banner.description, now);
  await page.click('.toast [data-act="undo"]');
  await settle(page);
  assert.deepEqual([banner.description, banner.labels.includes('waiting')], [old(), false]);
  // It says already that nobody is named: that is not said twice.
  await elsewhere(page, api, banner, { description: `Waiting on someone since ${day(-20)}` });
  await optionsOf(page, banner);
  await option(page, 'waiting', banner).click();
  await settle(page);
  assert.equal(banner.description, `Waiting on someone since ${day(-20)}`);
  // And when it waits already, another change by Claude says nothing about who it waits on.
  await elsewhere(page, api, yard, { labels: ['work', 'waiting'], due: { ...yard.due, date: day(2) } });
  claude.answer = (body) => ({ text: 'One change.', calls: [{ name: 'edit_task', input: { task: claude.ref(body, 'Sweep the yard'), ...KEEP, deep: true } }] });
  await page.click('[data-act="claude-open"]');
  await page.fill('#claude-text', 'The yard needs a block of time');
  await page.press('#claude-text', 'Enter');
  await page.waitForSelector('.claude-steps');
  await page.click('#claude-apply');
  await settle(page);
  assert.deepEqual([yard.labels, yard.description], [['work', 'waiting', 'deep'], old()]);
  await page.click('.tab[data-view="waiting"]');
  const names = await page.locator('.wait .who').allInnerTexts();
  assert.deepEqual(names, ['Ms X'], 'only the one that was not set to waiting here without a name');
  assert.deepEqual(errors, []);
  await ctx.close();

  // Passed to somebody on another device while "Not today" is open here: the name that came in stays.
  const two = fakeSheet();
  const party = two.add('Plan the party', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } });
  const b = await open(two, { mode: 'work', view: 'home' });
  await settle(b.page);
  await askNow(b.page);
  await stuck(b.page);
  await toNotToday(b.page);
  await elsewhere(b.page, two, party, { labels: ['work', 'waiting'], due: { ...party.due, date: day(3) }, description: `Passed to Ms X on ${day(0)}` });
  await b.page.click('.sheet button:has-text("I am waiting on someone")');
  await noSheet(b.page);
  await settle(b.page);
  assert.deepEqual([party.labels, party.description], [['work', 'waiting'], `Passed to Ms X on ${day(0)}`]);
  assert.deepEqual(b.errors, []);
  await b.ctx.close();
});

test('the people in the Ledger: a short list on this device, each can be changed and removed, with Undo; without anybody it is not there', async () => {
  const api = fakeSheet();
  const hall = api.add('Book the hall', { day: day(0), labels: ['work'], at: AT });
  const { ctx, page, errors } = await open(api, { mode: 'work', view: 'ledger', init: LINKS });
  await settle(page);
  assert.equal(await page.locator('#people-box').count(), 0);
  await page.evaluate((p) => localStorage.setItem('keel.people', p), JSON.stringify([...PEOPLE, { id: 'p3', name: 'Ms Z', how: 'whatsapp', to: '+15550100124', at: 30 }]));
  await page.reload();
  await page.waitForSelector('#people-box');
  const box = page.locator('#people-box');
  const list = () => page.locator('#people-box li > span').allInnerTexts().then((all) => all.map((t) => t.replace(/\s*\n\s*/g, ' / ')));
  assert.equal(await box.locator('h4').innerText(), 'People you pass things to');
  assert.deepEqual(await list(), ['Ms X / Text, +15550100123', 'Mr Y / Email, y@example.com', 'Ms Z / WhatsApp, +15550100124']);
  // Changed: a wrong address is said, and nothing is lost by it.
  const edit = box.locator('[data-act="person-edit"]').nth(1);
  assert.equal(await edit.getAttribute('aria-label'), 'Change Mr Y');
  await edit.click();
  assert.equal(await sheetHead(page), 'Change this person');
  assert.equal(await page.locator('.sheet input:checked').getAttribute('value'), 'email');
  await quiet(page);
  await page.fill('#person-to', 'y@');
  await page.press('#person-to', 'Enter');
  assert.equal(await page.locator('#person-error').innerText(), 'That is not an email address.');
  assert.equal((await list())[1], 'Mr Y / Email, y@example.com');
  await page.fill('#person-name', 'Mr Y from the shop');
  await page.fill('#person-to', 'shop@example.com');
  await page.click('.sheet button[type="submit"]');
  await noSheet(page);
  assert.equal(await toastText(page), 'Saved.');
  assert.deepEqual(await list(), ['Ms X / Text, +15550100123', 'Mr Y from the shop / Email, shop@example.com', 'Ms Z / WhatsApp, +15550100124'], 'where it was');
  // Closed without Save: as it was. In its first second there is no Save.
  await box.locator('[data-act="person-edit"]').first().click();
  await page.keyboard.press('Enter');
  await page.evaluate(() => document.querySelector('.sheet button[type="submit"]').click());
  assert.equal(await sheetHead(page), 'Change this person');
  await quiet(page);
  await page.fill('#person-name', 'Somebody');
  await page.keyboard.press('Escape');
  await noSheet(page);
  assert.equal((await list())[0], 'Ms X / Text, +15550100123');
  // Removed, with a double tap: one goes, not two.
  const spot = await box.locator('[data-act="person-remove"]').first().boundingBox();
  await page.mouse.dblclick(spot.x + spot.width / 2, spot.y + spot.height / 2);
  assert.deepEqual(await list(), ['Mr Y from the shop / Email, shop@example.com', 'Ms Z / WhatsApp, +15550100124']);
  assert.equal(await toastText(page), 'Ms X was removed. Undo');
  await page.click('.toast [data-act="undo"]');
  assert.equal((await list())[0], 'Ms X / Text, +15550100123');
  for (let i = 0; i < 3; i += 1) {
    await quiet(page);
    await box.locator('[data-act="person-remove"]').first().click();
  }
  assert.equal(await page.locator('#people-box').count(), 0, 'with nobody left the box is gone');
  await page.click('.toast [data-act="undo"]');
  assert.deepEqual(await list(), ['Ms Z / WhatsApp, +15550100124']);
  // A device that cannot keep anything says so.
  await quiet(page);
  await box.locator('[data-act="person-edit"]').first().click();
  await quiet(page);
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function setItem(key, value) {
      if (key === 'keel.people') throw new DOMException('full', 'QuotaExceededError');
      return set.call(this, key, value);
    };
  });
  await page.fill('#person-name', 'Ms Zed');
  await page.click('.sheet button[type="submit"]');
  await noSheet(page);
  assert.equal(await toastText(page), 'This device could not keep that.');
  assert.deepEqual(await list(), ['Ms Z / WhatsApp, +15550100124']);
  await settle(page);
  assert.equal(api.writes().length, 0, 'none of it is saved anywhere else');
  // Passing on works there all the same.
  await optionsOf(page, hall, 'ledger');
  await option(page, 'pass', hall).click();
  await quiet(page);
  await page.click('.sheet [data-act="pass-else"]');
  await quiet(page);
  await page.fill('#person-name', 'Mr V');
  await page.click('.sheet label:has-text("Text")');
  await page.fill('#person-to', '555 010 0126');
  await page.click('#person-go');
  await noSheet(page);
  await settle(page);
  assert.deepEqual([await links(page), hall.description], [['sms:5550100126?&body=Book%20the%20hall'], `Passed to Mr V on ${day(0)}`]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the form can be talked to, and what is in it stays when the page behind it is drawn again or the phone is put away for a while', async () => {
  const api = fakeSheet();
  api.add('Book the hall', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } });
  const chairs = api.add('Order the chairs', { day: day(0), labels: ['work'], at: { ...AT, impact: 40 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: `${CLOCK}${LINKS}${TALKS}` });
  await settle(page);
  const say = async (id, words) => {
    await page.evaluate((w) => { window.__say = [w, '']; }, words);
    await page.click(`[data-talk="${id}"]`);
    await page.waitForFunction((x) => document.querySelector(`[data-talk="${x}"]`).dataset.state === 'talk' && document.getElementById(x).value, id);
    await page.waitForTimeout(450);
  };
  await askNow(page);
  await openWays(page, 'move-pass');
  assert.deepEqual(await page.locator('.sheet [data-talk]').evaluateAll((all) => all.map((b) => b.getAttribute('aria-label'))), ['Talk: the name', 'Talk: the number or address']);
  await page.click('.sheet label:has-text("Email")');
  await say('person-name', 'Ms X');
  await say('person-to', 'office at example dot com');
  // Drawn again, with the keyboard on nothing in the sheet and then on a button of it.
  await page.evaluate(() => document.activeElement.blur());
  await elsewhere(page, api, chairs, { content: 'Order ten chairs' });
  assert.deepEqual([await page.inputValue('#person-name'), await page.inputValue('#person-to')], ['Ms X', 'office at example dot com']);
  await page.focus('[data-talk="person-to"]');
  await elsewhere(page, api, chairs, { content: 'Order twelve chairs' });
  await page.evaluate(putAway);
  await ahead(page, 5 * 60000);
  await page.evaluate(bringBack);
  await settle(page);
  assert.deepEqual([await page.inputValue('#person-name'), await page.inputValue('#person-to'), await page.locator('.sheet input:checked').getAttribute('value'), await page.locator('#person-to').getAttribute('placeholder')], ['Ms X', 'office at example dot com', 'email', 'Email address']);
  await page.click('#person-go');
  await page.waitForSelector('#dump');
  assert.deepEqual(await links(page), ['mailto:office@example.com?subject=Book%20the%20hall']);
  assert.deepEqual(await kept(page), ['Ms X | email | office@example.com']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

const MORE_PEOPLE = [{ id: 'p3', name: 'Ms Z', how: 'text', to: '+15550100124', at: 30 }, { id: 'p4', name: 'Ms W', how: 'text', to: '+15550100125', at: 20 }, { id: 'p5', name: 'Mr V', how: 'text', to: '+15550100126', at: 10 }];
// One tap and then a second one close to it, which must change nothing that the first has not changed already.
const handed = () => /^Handed/.test((document.querySelector('.toast') || {}).innerText);
const takenBack = () => /^Taken back/.test((document.querySelector('.toast') || {}).innerText);
const removed = () => /was removed/.test((document.querySelector('.toast') || {}).innerText);
const passed = () => /^Passed/.test((document.querySelector('.toast') || {}).innerText) && !document.querySelector('.sheet');
const quietly = () => !document.querySelector('.toast');
const closed = () => !document.querySelector('.sheet');
const namesUp = () => Boolean(document.querySelector('.sheet .to'));
function tapTwice(page, size) {
  const state = () => page.evaluate(() => JSON.stringify([
    document.body.dataset.view, (document.querySelector('.sheet h2') || {}).innerText, (document.querySelector('.toast') || {}).innerText, window.links.length, window.__started, Boolean(document.querySelector('.is-leaving')),
    [...document.querySelectorAll('.one-step, .card-step, .task .title')].map((el) => el.innerText), [...document.querySelectorAll('[aria-expanded="true"]')].map((el) => el.dataset.id),
    (document.activeElement || {}).id, (document.querySelector('.sheet input:checked') || {}).value, [...document.querySelectorAll('.lessons li')].length, JSON.parse(localStorage.getItem('keel.people')).length,
  ]));
  // One tap, and once the page has answered a second one as much later as a slow double tap can be.
  const under = [];
  const twice = async (what, selector, gap, up, [dx, dy] = [0, 0]) => {
    await ahead(page, 1200);
    const [x, y] = await still(page, selector);
    const first = await page.evaluate(() => Date.now());
    await page.touchscreen.tap(x, y);
    await page.waitForFunction(up);
    await page.waitForTimeout(40);
    const once = await state();
    await page.evaluate((at) => { window.ahead += at - Date.now(); }, first + gap); // however long this computer took
    under.push(await page.evaluate(([a, b]) => ((document.elementFromPoint(a, b) || document.body).closest('[data-act], input') || { dataset: { act: '' } }).dataset.act, [x, y]));
    await page.touchscreen.tap(x + dx, y + dy);
    await page.waitForTimeout(60);
    assert.equal(await state(), once, `${what}, ${gap} ms later, ${dx || dy ? `${dx} and ${dy} px beside it, ` : ''}at ${size}`);
  };
  const tap = async (selector) => {
    await ahead(page, 1200);
    await page.touchscreen.tap(...await still(page, selector));
  };
  return { under, twice, tap };
}

test('no second tap on the same spot does anything after handing over or passing on, on six sizes of screen', async () => {
  for (const [width, height] of SIZES) {
    const size = `${width}x${height}`;
    const api = fakeSheet();
    const all = ['Book the hall', 'Order the chairs', 'Print the banner', 'Sweep the yard', 'Write the list', 'Fold the napkins'].map((t, i) => api.add(t, { day: day(0), labels: ['work'], step: i ? '' : 'Email the caretaker', at: { ...AT, impact: 95 - i * 10 } }));
    const [hall, chairs] = all;
    const { ctx, page, errors } = await open(api, { mode: 'work', all: false, width, height, touch: true, init: `${PICKUP}${CLOCK}${LINKS}${TALKS}${knows(...PEOPLE, ...MORE_PEOPLE)}` });
    await settle(page);
    const { under, twice, tap } = tapTwice(page, size);
    for (const gap of [80, 450, 700]) {
      // The first card on Now, and back again by the message.
      await twice('handed over on the card', '[data-act="card-hand"]', gap, handed);
      await twice('"Take it back" in the message', '.toast [data-act="undo"]', gap, quietly);
    }
    await tap('[data-act="all"]');
    const of = (act) => `.task [data-act="${act}"][data-id="${chairs.id}"]`;
    await tap(of('toggle'));
    for (const gap of [80, 450, 700]) {
      await twice('handed over in the options', of('hand'), gap, handed);
      await twice('taken back in the options', of('take-back'), gap, takenBack);
      await twice('"Pass it to someone" in the options', of('pass'), gap, namesUp);
      await twice('"Someone else"', '.sheet [data-act="pass-else"]', gap, () => /Someone new/.test(document.querySelector('.sheet').innerText));
      await twice('"Someone new"', '.sheet [data-act="pass-else"]', gap, () => Boolean(document.querySelector('#person-go')));
      await ahead(page, 1200);
      await page.touchscreen.tap(width / 2, 6);
      await page.waitForFunction(closed);
      // A tap beside the sheet closes it: over a row or a button of the list where one lies free there.
      await tap(of('pass'));
      const free = await page.evaluate(() => {
        const spots = [...document.querySelectorAll('.task [data-act]')].map((el) => el.getBoundingClientRect()).map((b) => [b.x + b.width / 2, b.y + b.height / 2]);
        const [x, y] = spots.find(([a, b]) => b > 0 && document.elementFromPoint(a, b) && document.elementFromPoint(a, b).closest('.scrim')) || [innerWidth / 2, 6];
        const mark = document.createElement('i');
        mark.id = 'spot';
        mark.style.cssText = `position:fixed;left:${x - 1}px;top:${y - 1}px;width:2px;height:2px;pointer-events:none`;
        document.body.append(mark);
        return true;
      });
      assert.equal(free, true);
      await twice('beside the sheet', '#spot', gap, closed);
      await page.evaluate(() => document.querySelector('#spot').remove());
      await tap(of('pass'));
      await twice('a name', '.sheet .to[data-id="p1"]', gap, passed);
      await twice('Undo in the message', '.toast [data-act="undo"]', gap, quietly);
      await settle(page);
      if (await page.locator(of('pass')).count() === 0) await tap(of('toggle'));
    }
    assert.deepEqual([chairs.labels, chairs.due.date, chairs.handed || '', chairs.description || ''], [['work'], day(0), '', ''], size);
    // In the Ledger: removed once, and brought back once.
    await tap('.tab[data-view="ledger"]');
    await twice('Remove', '[data-act="person-remove"][data-id="p2"]', 450, removed);
    await twice('Undo of it', '.toast [data-act="undo"]', 450, quietly);
    await twice('Change', '[data-act="person-edit"][data-id="p2"]', 450, () => Boolean(document.querySelector('#person-form')));
    await twice('Save', '#person-form [type="submit"]', 450, () => /^Saved/.test((document.querySelector('.toast') || {}).innerText));
    // On the step page the empty page comes under the finger, with the round button.
    await tap('.tab[data-view="home"]');
    await ahead(page, 1200);
    await askNow(page);
    await openWays(page);
    await twice('"Pass it to someone" in the sheet', '.sheet [data-act="move-pass"]', 450, namesUp);
    await twice('a name, on the step page', '.sheet .to[data-id="p1"]', 450, () => document.body.dataset.view === 'home');
    await settle(page);
    assert.deepEqual([hall.labels, hall.description], [['work', 'waiting'], `Passed to Ms X on ${day(0)}`], size);
    assert.ok(under.filter(Boolean).length >= 6, `some of these have a button under the finger at ${size}: ${under.map((u) => u || '-').join(' ')}`);
    assert.equal(all.slice(2).every((t) => !t.checked && !t.handed && t.labels.length === 1), true, `${size}: no other task was touched`);
    assert.deepEqual(errors, [], size);
    await ctx.close();
  }
});

test('a second tap a little beside the first does nothing either, after every one of these messages and the buttons that bring them up', async () => {
  // A finger does not come down twice on the same point. On a low and wide screen the message lies on the row it is about.
  const beside = [[0, 0], ...[10, 24, 36].flatMap((d) => [[0, -d], [0, d], [-d, 0], [d, 0]])];
  for (const [width, height] of [[844, 390], [740, 360], [390, 844]]) {
    const size = `${width}x${height}`;
    const api = fakeSheet();
    const all = ['Book the hall', 'Order the chairs', 'Print the banner', 'Sweep the yard', 'Write the list', 'Fold the napkins'].map((t, i) => api.add(t, { day: day(0), labels: ['work'], at: { ...AT, impact: 95 - i * 10 } }));
    const chairs = all[1];
    const { ctx, page, errors } = await open(api, { mode: 'work', all: false, width, height, touch: true, init: `${PICKUP}${CLOCK}${LINKS}${knows(...PEOPLE, ...MORE_PEOPLE)}` });
    await settle(page);
    const { under, twice, tap } = tapTwice(page, size);
    for (const off of beside) {
      await twice('handed over on the card', '[data-act="card-hand"]', 450, handed, off);
      await twice('"Take it back" in the message', '.toast [data-act="undo"]', 450, quietly, off);
    }
    await tap('[data-act="all"]');
    const of = (act) => `.task [data-act="${act}"][data-id="${chairs.id}"]`;
    const unfold = async () => {
      if (await page.locator(of('pass')).count() === 0) await tap(of('toggle'));
    };
    for (const off of beside) {
      await unfold();
      await twice('handed over in the options', of('hand'), 450, handed, off);
      await twice('"Take it back" in the message, over a list', '.toast [data-act="undo"]', 450, quietly, off);
      await unfold();
      await twice('handed over in the options', of('hand'), 450, handed, off);
      await twice('taken back in the options', of('take-back'), 450, takenBack, off);
      await twice('Undo of that', '.toast [data-act="undo"]', 450, quietly, off);
      await tap(of('take-back'));
      await unfold();
      await tap(of('pass'));
      await twice('a name', '.sheet .to[data-id="p1"]', 450, passed, off);
      await twice('Undo in the message', '.toast [data-act="undo"]', 450, quietly, off);
    }
    await settle(page);
    assert.deepEqual([chairs.labels, chairs.due.date, chairs.handed || '', chairs.description || ''], [['work'], day(0), '', ''], size);
    await tap('.tab[data-view="ledger"]');
    for (const off of beside) {
      await twice('Remove', '[data-act="person-remove"][data-id="p3"]', 450, removed, off);
      await twice('Undo of it', '.toast [data-act="undo"]', 450, quietly, off);
    }
    assert.ok(under.filter(Boolean).length >= 6, `some of these have a button under the finger at ${size}`);
    await settle(page);
    assert.equal(all.every((t) => !t.checked && !t.handed && t.labels.length === 1), true, `${size}: no task was touched`);
    assert.deepEqual(errors, [], size);
    await ctx.close();
  }
});

test('a click that no finger made counts where it is, whatever was touched before it', async () => {
  // A tool that clicks for somebody sends the click alone. Two of them on two different buttons are not a double tap.
  const api = fakeSheet();
  const all = ['Book the hall', 'Order the chairs', 'Print the banner'].map((t, i) => api.add(t, { day: day(0), labels: ['work'], at: { ...AT, impact: 95 - i * 10 } }));
  const { ctx, page, errors } = await open(api, { mode: 'work', width: 390, height: 844, touch: true, init: PICKUP });
  await settle(page);
  await optionsOf(page, all[1]); // touched, so there is a touch before it
  await page.waitForTimeout(1100);
  const click = (act, id) => page.evaluate(([a, i]) => {
    const el = document.querySelector(`.task [data-act="${a}"][data-id="${i}"]`);
    const b = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX: b.x + b.width / 2, clientY: b.y + b.height / 2 }));
  }, [act, id]);
  await click('hand', all[1].id);
  await page.waitForTimeout(200);
  await click('toggle', all[2].id);
  await page.waitForSelector(`.task [data-act="pass"][data-id="${all[2].id}"]`);
  await settle(page);
  assert.equal(all[1].handed, 'asked');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('nobody saved yet: the form comes up under the finger, and a second tap there neither picks a way to reach them nor brings up the keyboard', async () => {
  const api = fakeSheet();
  const all = Array.from({ length: 24 }, (x, i) => api.add(`Order chair number ${i + 1}`, { day: day(3), labels: ['work'], at: { ...AT, impact: 95 - i } }));
  const { ctx, page, errors } = await open(api, { mode: 'work', width: 390, height: 844, touch: true, init: `${CLOCK}${LINKS}` });
  await settle(page);
  await optionsOf(page, all[12], 'ahead'); // with enough above and below it to be brought to any height
  const pass = `.task [data-act="pass"][data-id="${all[12].id}"]`;
  const box = (selector) => page.evaluate((s) => { const b = [...document.querySelectorAll(s)].at(-1).getBoundingClientRect(); return { x: b.x, y: b.y, right: b.right, middle: b.y + b.height / 2 }; }, selector);
  // Where the form puts things, seen once.
  await page.touchscreen.tap(...await still(page, pass));
  await page.waitForSelector('#person-form');
  const marks = [];
  for (const s of ['.sheet label:nth-of-type(1)', '.sheet label:nth-of-type(2)', '.sheet label:nth-of-type(3)', '#person-name', '#person-to']) marks.push([s, await box(s)]);
  let tried = 0;
  for (const [what, at] of marks) {
    await ahead(page, 1200);
    if (await page.locator('.sheet').count()) await page.keyboard.press('Escape');
    await noSheet(page);
    await page.evaluate(() => document.activeElement.blur());
    // The button is brought to that height, and tapped where both lie.
    await page.evaluate(([s, y]) => { const b = document.querySelector(s).getBoundingClientRect(); window.scrollBy(0, b.y + b.height / 2 - y); }, [pass, at.middle]);
    const b = await box(pass);
    const [from, to] = [Math.max(b.x, at.x) + 3, Math.min(b.right, at.right) - 3];
    if (from > to || Math.abs(b.middle - at.middle) > 8) continue;
    tried += 1;
    const [x, y] = [(from + to) / 2, at.middle];
    await ahead(page, 1200);
    await page.touchscreen.tap(x, y);
    await page.waitForSelector('#person-form');
    const state = () => page.evaluate(() => [document.querySelector('.sheet input:checked').value, document.activeElement.id, document.activeElement.tagName].join(' '));
    const once = await state();
    await ahead(page, 450);
    assert.ok(await page.evaluate(([a, c, s]) => Boolean(document.elementFromPoint(a, c).closest(s.replace(/:nth.*/, ''))), [x, y, what]), what);
    await page.touchscreen.tap(x, y);
    await page.waitForTimeout(60);
    assert.equal(await state(), once, what);
  }
  assert.ok(tried >= 2, `tried ${tried} of them`);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('with letters twice as large and on small screens every row of the new sheets can be reached, and nothing is cut off', async () => {
  for (const [width, height, large] of [[320, 568, false], [568, 320, false], [844, 390, false], [390, 844, true], [320, 568, true]]) {
    const size = `${width}x${height}${large ? ', large' : ''}`;
    const api = fakeSheet();
    const hall = api.add('Book the hall', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } });
    const long = { id: 'p9', name: 'Donaudampfschifffahrtsgesellschaft Mr V', how: 'email', to: 'a.very.long.address.of.somebody@mail.example.com', at: 99 };
    const { ctx, page, errors } = await open(api, { mode: 'work', view: 'home', width, height, touch: true, init: `${PICKUP}${CLOCK}${LINKS}${withKey()}${knows(long, ...PEOPLE)}` });
    await settle(page);
    if (large) await page.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
    const reach = async (what) => {
      const bad = await page.evaluate(() => {
        const sheet = document.querySelector('.sheet');
        return [...sheet.querySelectorAll('.stack > *, .stack input:not([type="radio"]), .stack label, .say')].flatMap((el) => {
          if (!el.innerText && !/INPUT|BUTTON/.test(el.tagName)) return [];
          el.scrollIntoView({ block: 'center' });
          const b = el.getBoundingClientRect();
          const at = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
          const ok = at && (el.contains(at) || at.contains(el)) && b.left >= 0 && b.right <= innerWidth + 0.5 && el.scrollWidth <= el.clientWidth + 1;
          return ok || /INPUT/.test(el.tagName) ? [] : [el.outerHTML.slice(0, 80)];
        }).concat(sheet.scrollWidth > sheet.clientWidth ? ['the sheet is too wide'] : []);
      });
      assert.deepEqual(bad, [], `${what} at ${size}`);
    };
    await askNow(page);
    await openWays(page);
    assert.equal((await sheetRows(page)).length, 5);
    // On a phone held sideways all five are in sight at once.
    if (height === 390) assert.deepEqual(await page.evaluate(() => { const s = document.querySelector('.sheet'); return [s.scrollTop, s.scrollHeight <= s.clientHeight]; }), [0, true]);
    await reach('Get it moving');
    await page.locator('.sheet [data-act="move-pass"]').tap();
    await ahead(page, 1200);
    await reach('Who takes it?');
    await page.locator('.sheet [data-act="pass-else"]').tap();
    await ahead(page, 1200);
    await page.locator('#person-go').tap();
    await reach('the form');
    await page.fill('#person-name', 'Ms X');
    await page.locator('.sheet label:has-text("Text")').tap(); // email was used last, so it is what the form begins with
    await page.fill('#person-to', '555 010 0123');
    await ahead(page, 1200);
    await page.locator('#person-go').tap();
    await page.waitForSelector('#dump');
    assert.equal((await links(page)).length, 1, size);
    await settle(page);
    assert.ok(hall.labels.includes('waiting'), size);
    assert.deepEqual(errors, [], size);
    await ctx.close();
  }
});

test('the one thing never turns into another one by itself', async () => {
  const api = fakeSheet();
  const first = api.add('First thing', { day: day(0), labels: ['work'], at: { ...AT, impact: 60 } });
  const second = api.add('Second thing', { day: day(0), labels: ['work'], at: { ...AT, impact: 20 } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  await settle(page);
  await askNow(page);
  assert.equal(await stepText(page), 'First thing');
  const soon = new Date(Date.now() + 5 * 60000);
  if (soon.getDate() === new Date().getDate()) {
    await elsewhere(page, api, second, { time: `${pad(soon.getHours())}:${pad(soon.getMinutes())}` });
    assert.equal(await stepText(page), 'First thing', 'something with a time is near, and still it stays');
  }
  await elsewhere(page, api, first, { checked: true, status: 'done', finished_at: new Date().toISOString() });
  assert.equal(await onHome(page), true, 'finished on another device: the page is empty, not on to the next');
  assert.equal(second.checked, false);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a thought that is still being sorted is not the one thing, and its question waits', async () => {
  const api = fakeSheet();
  api.add('First thing', { day: day(0), labels: ['work'], at: { ...AT, impact: 10, urgency: 10 } });
  const claude = fakeClaude();
  claude.delay = 900;
  claude.answer = () => sorted({ title: 'Call Sam', day: day(5) }, { question: { ask: 'Which Sam?', options: [{ label: 'From work', means: '' }, { label: 'Next door', means: '' }] } });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', claude, init: withKey() });
  await settle(page);
  await page.fill('#dump', 'Call Sam, that’s all, what now?');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.one');
  assert.equal(await stepText(page), 'First thing');
  await settle(page);
  await settle(page);
  assert.equal(await stepText(page), 'First thing');
  assert.equal(await page.locator('.sheet').count(), 0, 'no question on top of it');
  await page.click('.one-write');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);
  await page.click('.home-list');
  await page.waitForSelector('[data-act="ask"]');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a step changed after Smaller is finished as itself', async () => {
  const api = fakeSheet();
  const t = api.add('Answer the letter', { day: day(0), labels: ['personal'], at: AT, step: 'Write the first paragraph' });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal' });
  await settle(page);
  await askNow(page);
  await makeSmaller(page);
  await page.waitForFunction(() => /Two minutes/.test(document.querySelector('.one-step').innerText));
  await page.click('.one-step');
  await page.click('.one-about [data-act="sheet-step"]');
  await page.waitForTimeout(450);
  await page.fill('#step-text', 'Find the envelope');
  await page.press('#step-text', 'Enter');
  await settle(page);
  await page.waitForTimeout(450);
  assert.equal(await stepText(page), 'Find the envelope');
  await page.click('[data-act="card-done"]');
  await page.waitForSelector('#dump');
  await settle(page);
  assert.equal(t.step, '');
  assert.match(t.description, /Find the envelope/, 'what was done is in the notes');
  assert.equal(t.checked, false);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Smaller goes on from what was done, and never takes letters away from someone typing', async () => {
  const api = fakeSheet();
  api.add('Answer the letter', { day: day(0), labels: ['personal'], at: AT, step: 'Write the first paragraph' });
  const claude = fakeClaude();
  const steps = ['Open the letter', 'Read the first line', 'Tiny'];
  claude.answer = () => ({ text: JSON.stringify({ step: steps.shift() }) });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal', claude, init: withKey() });
  await settle(page);
  await askNow(page);
  await makeSmaller(page);
  await page.waitForFunction(() => /Open the letter/.test(document.querySelector('.one-step').innerText));
  await page.waitForTimeout(450);
  await page.click('[data-act="card-done"]');
  await page.waitForSelector('#dump');
  await page.waitForTimeout(450);
  await askNow(page);
  assert.equal(await stepText(page), 'Write the first paragraph');
  await makeSmaller(page);
  await page.waitForFunction(() => /Read the first line/.test(document.querySelector('.one-step').innerText));
  assert.match(JSON.stringify(claude.requests.at(-1)), /Done today already: Open the letter/);

  claude.delay = 1200;
  await page.waitForTimeout(450);
  await makeSmaller(page);
  await page.click('.one-step');
  await page.click('.one-about [data-act="sheet-step"]');
  await page.waitForTimeout(450);
  await page.fill('#step-text', '');
  const words = 'Find the envelope in the drawer upstairs';
  await page.type('#step-text', words, { delay: 45 });
  assert.equal(await page.inputValue('#step-text'), words);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('putting the app away hides the one thing and its sheet, however the phone does it', async () => {
  const api = fakeSheet();
  api.add('First thing', { day: day(0), labels: ['work'], at: AT });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  await settle(page);
  await askNow(page);
  await flip(page, 'hidden');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForTimeout(200);
  assert.equal(await page.locator('.one-step').isVisible(), false, 'the connection coming back does not open it');
  await flip(page, 'visible', 60);
  assert.equal(await onHome(page), true);

  await page.waitForTimeout(450);
  await askNow(page);
  await flip(page, 'hidden');
  await flip(page, 'visible');
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  assert.equal(await page.locator('.one-step').isVisible(), false);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  assert.equal(await page.locator('.one-step').isVisible(), true, 'back at once, also seconds after the last look');

  const sheet = async () => {
    await page.click('.one-step');
    await page.click('.one-about [data-act="sheet-step"]');
    await page.waitForSelector('.sheet');
    await page.waitForTimeout(450);
  };
  await sheet();
  await flip(page, 'hidden');
  assert.equal(await page.locator('.sheet').isVisible(), false);
  await flip(page, 'visible', 3);
  assert.equal(await onHome(page), true);
  assert.equal(await page.locator('.sheet').count(), 0);
  await page.waitForTimeout(450);
  await askNow(page);
  await sheet();
  await page.fill('#step-text', 'half a wo');
  await flip(page, 'hidden');
  await flip(page, 'visible', 3);
  assert.equal(await page.inputValue('#step-text'), 'half a wo', 'typed words are never dropped');
  await page.goBack();
  await page.waitForSelector('#dump');
  assert.equal(await page.locator('.sheet').count(), 0, 'Back takes the sheet along');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Back and Forward do not bring up the one thing, and asking often leaves no empty pages behind', async () => {
  const api = fakeSheet();
  api.add('First thing', { day: day(0), labels: ['work'], at: AT });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  await settle(page);
  const before = await page.evaluate(() => history.length);
  for (let i = 0; i < 4; i += 1) {
    await askNow(page);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#dump');
    await page.waitForTimeout(450);
  }
  assert.ok(await page.evaluate(() => history.length) <= before + 1);
  await askNow(page);
  await page.goBack();
  await page.waitForSelector('#dump');
  await page.goForward();
  await page.waitForTimeout(300);
  assert.equal(await onHome(page), true);
  assert.equal(await page.evaluate(() => location.hash), '');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the line is there only with its thought, and counts only when it was seen', async () => {
  const api = fakeSheet();
  api.add('First thing', { day: day(0), labels: ['work'], at: AT });
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Water the plants', day: day(3) });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', claude, init: withKey() });
  const offered = () => page.evaluate(() => (JSON.parse(localStorage.getItem('keel.use')) || {}).offered || 0);
  await settle(page);
  await page.fill('#dump', 'water the plants');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.what-now');
  assert.equal(await offered(), 1);
  await page.waitForTimeout(450);
  await page.click('.home-list');
  await page.waitForSelector('.tabs');
  await page.waitForTimeout(450);
  await page.click('.tab[data-view="home"]');
  await page.waitForSelector('#dump');
  assert.equal((await page.locator('.home').innerText()).trim(), '', 'Home opens empty again');

  claude.delay = 900;
  await page.fill('#dump', 'water the plants again');
  await page.press('#dump', 'Enter');
  await page.waitForTimeout(300);
  await flip(page, 'hidden');
  await settle(page);
  await settle(page);
  await flip(page, 'visible', 5);
  await settle(page);
  assert.equal((await page.locator('.home').innerText()).trim(), '');
  assert.equal(await offered(), 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('with very large letters or on its side, every button of the one thing can be reached', async () => {
  const api = fakeSheet();
  api.add('Write the first paragraph of the report for the spring meeting', { day: day(0), labels: ['work'], at: AT });
  for (const [width, height, size] of [[568, 320, 24], [320, 568, 32], [844, 390, 32], [390, 844, 16]]) {
    const { ctx, page } = await open(api, { view: 'home', mode: 'work', width, height });
    await settle(page);
    await page.evaluate((px) => { document.documentElement.style.fontSize = `${px}px`; }, size);
    await askNow(page);
    for (const act of ['card-done', 'card-rest', 'one-stuck']) {
      const seen = await page.locator(`[data-act="${act}"]`).evaluate((b) => {
        b.scrollIntoView({ block: 'nearest' });
        const r = b.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= window.innerHeight + 1 && r.right <= window.innerWidth;
      });
      assert.equal(seen, true, `${act} at ${width}x${height} with ${size}px`);
    }
    await ctx.close();
  }
});

test('a double tap on Not now does not start the microphone', async () => {
  const api = fakeSheet();
  api.add('First thing', { day: day(0), labels: ['work'], at: AT });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', init: TALKS, width: 320, height: 568 });
  await settle(page);
  await askNow(page);
  await page.click('[data-act="card-rest"]');
  await page.evaluate(() => document.querySelector('#home-go').click());
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => window.__started), 0);
  await page.waitForTimeout(450);
  await page.click('#home-go');
  assert.equal(await page.evaluate(() => window.__started), 1, 'a tap that is meant does');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// The clock of the page moves on, with nothing drawn again.
const clockOn = (page, iso) => page.evaluate((to) => {
  const Real = Date;
  const shift = new Real(to).getTime() - Real.now();
  window.Date = class extends Real {
    constructor(...a) {
      if (a.length) super(...a);
      else super(Real.now() + shift);
    }
    static now() {
      return Real.now() + shift;
    }
  };
}, iso);

test('Done is only ever for what is on the screen', async () => {
  const api = fakeSheet();
  const t = api.add('Clear out the garage', { day: day(0), labels: ['personal'], at: AT });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal' });
  await settle(page);
  await askNow(page);
  await makeSmaller(page);
  await page.waitForFunction(() => /Two minutes/.test(document.querySelector('.one-step').innerText));
  await page.waitForTimeout(450);
  await clockOn(page, `${day(1)}T07:30:00`); // the night is over, and with it the smaller step
  await page.click('[data-act="card-done"]');
  await settle(page);
  assert.equal(t.checked, false);
  assert.equal(await stepText(page), 'Clear out the garage', 'what it would be about now is shown first');
  await page.waitForTimeout(450);
  await page.click('[data-act="card-done"]');
  await settle(page);
  assert.equal(t.checked, true);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a step inside something, finished on another device, leaves an empty page and not the whole', async () => {
  const api = fakeSheet();
  const trip = api.add('Plan the trip', { day: day(0), labels: ['personal'], at: AT });
  const trains = api.add('Look up trains', { parent: trip.id, order: 1 });
  api.add('Book the hotel', { parent: trip.id, order: 2, day: day(5), labels: ['personal'] });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'personal' });
  await settle(page);
  await askNow(page);
  assert.equal(await stepText(page), 'Look up trains');
  await elsewhere(page, api, trains, { checked: true, status: 'done', finished_at: new Date().toISOString() });
  assert.equal(await onHome(page), true);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a double tap on "All of it is done" does not undo it', async () => {
  const api = fakeSheet();
  const t = api.add('Write the report', { day: day(0), labels: ['work'], at: AT, minutes: 120, step: 'Open the old one', stepMinutes: 5 });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  await settle(page);
  await askNow(page);
  await page.click('[data-act="card-done"]');
  await page.waitForTimeout(900);
  const b = await page.locator('[data-act="toast-more"]').boundingBox();
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await page.waitForTimeout(150);
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await settle(page);
  assert.equal(t.checked, true);
  assert.match(await page.locator('.toast').innerText(), /Undo/, 'and the way back is still there');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('when "Make it smaller" is used up the three buttons stay where they are, and "Get it moving" no longer offers it', async () => {
  const api = fakeSheet();
  api.add('Answer the letter', { day: day(0), labels: ['personal'], at: AT, step: 'Write the first paragraph' });
  for (const width of [320, 390]) {
    const { ctx, page } = await open(api, { view: 'home', mode: 'personal', width });
    await settle(page);
    await askNow(page);
    const places = () => page.evaluate(() => ['card-done', 'card-rest', 'one-stuck'].map((a) => JSON.stringify(document.querySelector(`[data-act="${a}"]`).getBoundingClientRect())));
    const before = await places();
    await makeSmaller(page);
    await page.waitForFunction(() => /Two minutes/.test(document.querySelector('.one-step').innerText));
    assert.deepEqual(await places(), before);
    await page.waitForTimeout(450);
    await page.click('[data-act="one-stuck"]');
    await page.waitForSelector('.sheet.moving');
    assert.deepEqual(await whyTexts(page), ['Pass it to someone', 'More ways', 'Not today']);
    await ctx.close();
  }
});

test('the one thing is never what the app opens with', async () => {
  const api = fakeSheet();
  api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work' });
  const ask = async () => {
    await page.fill('#dump', 'what now');
    await page.press('#dump', 'Enter');
    await page.waitForSelector('.one');
    await settle(page);
  };
  await settle(page);
  await ask();
  await flip(page, 'hidden');
  assert.equal(await page.locator('.one-step').isVisible(), false, 'out of sight as soon as the app is put away');
  await flip(page, 'visible', 1);
  assert.equal(await page.locator('.one-step').isVisible(), true, 'a short look elsewhere keeps it');
  await flip(page, 'hidden');
  await flip(page, 'visible', 3);
  await page.waitForSelector('#dump');
  assert.equal((await page.locator('.home').innerText()).trim(), '');
  await ask();
  await page.reload();
  await page.waitForSelector('#dump');
  assert.equal(await page.locator('.one').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('with nothing to do, asking says so and leads back', async () => {
  const api = fakeSheet();
  const { ctx, page } = await open(api, { view: 'home', mode: 'work' });
  await settle(page);
  await page.fill('#dump', 'what now?');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.one');
  assert.match(await page.locator('.one').innerText(), /^Làm gì\?\s+Nothing needs you right now\.$/);
  await page.waitForTimeout(450);
  await page.click('[data-act="one-back"]');
  await page.waitForSelector('#dump');
  await ctx.close();
});

test('left open on the lists, the app is back on an empty Home after a while', async () => {
  const api = fakeSheet();
  api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
  const { ctx, page, errors } = await open(api, { view: 'now', all: false, mode: 'work' });
  const away = async (minutes) => {
    await flip(page, 'hidden');
    await flip(page, 'visible', minutes);
  };
  await away(5);
  assert.equal(await page.locator('.card').count(), 1, 'back from doing it, to press Done');
  await away(25);
  await page.waitForSelector('#dump');
  assert.equal((await page.locator('.home').innerText()).trim(), '');
  assert.equal(new URL(page.url()).hash, '');

  // The same when the phone dropped the app from its memory and starts it anew at the last address.
  await page.click('.home-list');
  await page.waitForSelector('.card');
  await ctx.addInitScript(() => localStorage.setItem('keel.lastOpen', new Date(Date.now() - 5 * 3600000).toISOString()));
  const anew = await ctx.newPage();
  await anew.goto(page.url());
  await anew.waitForSelector('#dump');
  assert.equal(new URL(anew.url()).hash, '');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a step of something long: Done asks whether all of it is done, and keeps what was', async () => {
  const api = fakeSheet();
  const t = api.add('Write the report', { day: day(0), labels: ['work', 'deep'], minutes: 120, step: 'Open the old one', stepMinutes: 5, description: 'For the board', at: { ...AT, focus: 80 } });
  const { ctx, page, errors } = await open(api, { view: 'now', all: false, mode: 'work' });
  const row = () => api.rows().get(t.id);
  await page.click('[data-act="card-done"]');
  assert.match(await page.locator('.sheet').innerText(), /Is all of “Write the report” done\?/);
  await beat(page);
  await page.click('[data-act="part-more"]');
  await page.fill('#step-form [name="step"]', 'Write the first heading');
  await page.press('#step-form [name="step"]', 'Enter');
  await settle(page);
  assert.deepEqual([row().checked, row().step, row().description], [false, 'Write the first heading', 'For the board\nDone: Open the old one']);
  assert.equal(await page.locator('.card-step').innerText(), 'Write the first heading');
  assert.equal(api.lessons().length, 0, 'going on to the next step corrects nobody');

  await page.click('[data-act="card-done"]');
  await beat(page);
  await page.click('[data-act="part-more"]');
  await page.keyboard.press('Escape');
  await settle(page);
  assert.equal(row().step, '');
  await page.click('#toast button');
  await settle(page);
  assert.deepEqual([row().step, row().description], ['Write the first heading', 'For the board\nDone: Open the old one'], 'Undo puts the step back');
  await page.click('[data-act="card-done"]');
  await beat(page);
  await page.click('[data-act="part-all"]');
  await settle(page);
  assert.equal(row().checked, true);
  assert.equal(await page.locator('.card').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the second half of a double tap does not skip the question what comes next', async () => {
  const api = fakeSheet();
  const t = api.add('Write the report', { day: day(0), labels: ['work'], minutes: 90, step: 'Open the old one', stepMinutes: 5, at: AT });
  const { ctx, page, errors } = await open(api, { view: 'now', all: false, mode: 'work' });
  for (const second of ['#step-form button[type="submit"]', '.scrim']) {
    await page.click('[data-act="card-done"]');
    await beat(page);
    await page.evaluate((next) => {
      document.querySelector('[data-act="part-more"]').click();
      setTimeout(() => document.querySelector(next).click(), 150);
    }, second);
    await beat(page);
    assert.equal(await page.locator('#step-form').count(), 1, `still asking after a second tap on ${second}`);
    const toast = await page.evaluate(() => document.querySelector('#toast').getBoundingClientRect().bottom);
    const sheet = await page.evaluate(() => document.querySelector('.sheet').getBoundingClientRect().top);
    assert.ok(toast <= sheet, 'and the message stands clear of it');
    await page.keyboard.press('Escape');
    await page.click('#toast button');
    await settle(page);
    assert.equal(api.rows().get(t.id).step, 'Open the old one');
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a sheet broken by hand, with a task that is a step of itself, does not freeze the app', async () => {
  const api = fakeSheet();
  const a = api.add('Goes round', { labels: ['work'] });
  const b = api.add('And round', { labels: ['work'], parent: a.id });
  const c = api.add('By itself', { labels: ['work'] });
  api.change(a.id, { parent_id: b.id });
  api.change(c.id, { parent_id: c.id });
  const { ctx, page, errors } = await open(api, { view: 'ledger' });
  for (const t of [c, a]) {
    await page.fill('#search', t.content);
    await finish(page, t.id);
    await settle(page);
    assert.equal(api.rows().get(t.id).checked, true);
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the steps inside a task come one by one, and the first step can be put in your own words', async () => {
  const api = fakeSheet();
  const trip = api.add('Plan the trip', { day: day(0), labels: ['work'], at: { ...AT, impact: 80 } });
  const a = api.add('Pick a week', { parent: trip.id, order: 1 });
  const b = api.add('Book a room', { parent: trip.id, order: 2 });
  const form = api.add('Send the form', { day: day(0), labels: ['work'], step: 'Find the form', stepMinutes: 5, minutes: 5, at: { ...AT, impact: 40 } });
  const { ctx, page, errors } = await open(api, { view: 'now', all: false, mode: 'work' });
  const big = () => page.locator('.card-step').innerText();
  assert.equal(await big(), 'Pick a week');
  await page.click('[data-act="card-done"]');
  await settle(page);
  assert.equal(await big(), 'Book a room');
  await page.click('[data-act="card-done"]');
  await settle(page);
  assert.match(await page.locator('#toast').innerText(), /That was the last step/);
  assert.equal(await big(), 'Plan the trip');
  assert.deepEqual([a, b, trip].map((t) => api.rows().get(t.id).checked), [true, true, false], 'finishing the steps does not finish the task behind their back');
  await page.click('[data-act="card-done"]');
  await settle(page);

  await page.click('.card-step');
  await page.fill('#step-form [name="step"]', 'Ask Priya for the form');
  await page.click('#step-form button[type="submit"]');
  await settle(page);
  assert.equal(api.rows().get(form.id).step, 'Ask Priya for the form');
  assert.equal(await big(), 'Ask Priya for the form');
  assert.match(api.lessons()[0], /first step they want is “Ask Priya for the form”, not “Find the form”/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the Ledger says how many tasks Claude has not sorted yet, and why, with a way to put it right', async () => {
  const api = fakeSheet();
  api.add('Copied from before', { day: day(0), labels: ['work'] });
  api.add('Placed', { day: day(0), labels: ['work'], at: AT });
  const claude = fakeClaude();
  const plain = await open(api, { claude, view: 'ledger' });
  assert.match(await plain.page.locator('#unplaced').innerText(), /1 task\. Claude is not connected on this device/);
  await plain.page.click('#unplaced [data-act="claude-connect"]');
  await plain.page.waitForSelector('#overlay .sheet');
  assert.deepEqual(plain.errors, []);
  await plain.ctx.close();

  let broken = true;
  claude.places = (body) => {
    if (broken) throw new Error('no');
    return [{ ref: claude.ref(body, 'Copied from before'), ...AT, on: undefined, step: 'Open it', step_minutes: 2, bundle: '', fixed_day: false }];
  };
  claude.key = 'another';
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'ledger' });
  await settle(page);
  await page.click('.tab[data-view="now"]');
  await page.click('.tab[data-view="ledger"]');
  assert.match(await page.locator('#unplaced').innerText(), /The last try did not work\. Anthropic did not accept the API key/);
  claude.key = 'sk-ant-good-key';
  broken = false;
  await page.click('[data-act="place-again"]');
  await settle(page);
  assert.equal(api.find('Copied from before').step, 'Open it');
  await page.click('.tab[data-view="now"]');
  await page.click('.tab[data-view="ledger"]');
  assert.equal(await page.locator('#unplaced').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a bundle is one line in the list, opens with a tap, and a task can be taken out of it', async () => {
  const api = fakeSheet();
  const names = ['Pick the three venues', 'Order lunch', 'Print the name tags'];
  const [, lunch] = names.map((n, i) => api.add(n, { day: day(0), labels: ['work'], bundle: 'March gathering', at: { ...AT, impact: 80 - i * 10 } }));
  api.add('Reply to Dana', { day: day(0), labels: ['work'], at: { ...AT, impact: 30 } });
  const { ctx, page, errors } = await open(api);
  assert.match(await pill(page), /All 4 in place/, 'what is tucked away still counts');
  assert.equal(await page.locator('.bundle').innerText(), 'March gathering: show 2 more');
  assert.equal(await page.getByText('Order lunch').count(), 0);
  await page.click('.bundle');
  assert.equal(await page.locator('.mates > li').count(), 2);
  await page.locator('.mates .title', { hasText: 'Order lunch' }).click();
  await page.waitForTimeout(1050); // the page is scrolled to that button, and a tap on the spot of the one before is a second one for a second
  await page.click('[data-act="unbundle"]');
  await settle(page);
  assert.equal(api.rows().get(lunch.id).bundle, '-');
  assert.match(api.lessons()[0], /“Order lunch” is not part of “March gathering”/);
  assert.equal(await page.locator('.mates > li').count(), 1);
  await page.click('#toast button');
  await settle(page);
  assert.equal(api.rows().get(lunch.id).bundle, 'March gathering');
  assert.equal(api.lessons().length, 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a new thought gets its first step and joins what it belongs to, and Undo takes both back', async () => {
  const api = fakeSheet();
  const cake = api.add('Order the cake', { day: day(1), labels: ['personal'], at: { ...AT, work: 10 } });
  const claude = fakeClaude();
  claude.answer = (body) => sorted({ title: 'Buy candles', work: 8, step: 'Count how many are needed', step_minutes: 2, bundle: 'Birthday party', bundle_with: [claude.ref(body, 'Order the cake')] });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home', mode: 'personal' });
  await page.fill('#dump', 'candles for the birthday');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.receipt');
  await settle(page);
  const made = api.find('Buy candles');
  assert.deepEqual([made.step, made.step_minutes, made.bundle], ['Count how many are needed', 2, 'Birthday party']);
  assert.equal(api.rows().get(cake.id).bundle, 'Birthday party');
  assert.match(await page.locator('.receipt').innerText(), /Birthday party/);
  await page.click('.receipt [data-act="fix"]');
  await page.waitForTimeout(450);
  await page.click('[data-act="sort-undo"]');
  await settle(page);
  assert.equal(api.rows().get(cake.id).bundle, '', 'the one that was there before stands alone again');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('with a key, a day typed stays theirs whatever Claude answers, and a picked day that passed is not named', async () => {
  const api = fakeSheet();
  api.add('Sort the garage', { day: day(-6), labels: ['personal'] });
  const claude = fakeClaude();
  claude.answer = (body) => {
    const said = JSON.stringify(body.messages);
    if (/call the bank/.test(said)) return sorted({ title: 'Call the bank', day: day(0), fixed_day: false });
    if (/water the plants/.test(said)) return sorted({ title: 'Water the plants', day: day(0), fixed_day: false });
    return sorted({ title: 'Sort the garage', already: claude.ref(body, 'Sort the garage') });
  };
  const { ctx, page, errors } = await open(api, { claude, init: withKey() });
  const told = (re) => page.waitForFunction((src) => new RegExp(src).test(document.querySelector('#toast').innerText), re.source);
  await page.fill('#capture', 'call the bank today');
  await page.press('#capture', 'Enter');
  await told(/Sorted: /);
  await settle(page);
  await page.fill('#capture', 'water the plants');
  await page.press('#capture', 'Enter');
  await page.waitForFunction(() => /Water the plants/.test(document.body.innerText));
  await settle(page);
  assert.deepEqual([api.find('Call the bank').due.date, api.find('Call the bank').fixed], [day(0), true], 'they typed today');
  assert.deepEqual([api.find('Water the plants').due.date, api.find('Water the plants').fixed], [day(0), false], 'the app filled today in');
  await page.fill('#capture', 'sort the garage');
  await page.press('#capture', 'Enter');
  await told(/Already on your list[^:]*: personal, any time/);
  assert.doesNotMatch(await page.locator('#toast').innerText(), /last (Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|\d days? ago/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the receipt for a thought already on the list does not name a day that has gone', async () => {
  const api = fakeSheet();
  api.add('Idea: a reading corner', { day: day(-5), labels: ['personal', 'thought'] });
  api.add('Idea: a herb shelf', { day: day(9), labels: ['personal', 'thought'] });
  const claude = fakeClaude();
  claude.answer = (body) => (/herb/.test(JSON.stringify(body.messages))
    ? sorted({ title: 'A herb shelf', already: claude.ref(body, 'Idea: a herb shelf') })
    : sorted({ title: 'A reading corner', already: claude.ref(body, 'Idea: a reading corner') }));
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'idea: a reading corner');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.receipt');
  const gone = await page.locator('.receipt').innerText();
  assert.match(gone, /Already on your list\. Personal · A thought · to look at again/);
  assert.doesNotMatch(gone, /back |last (Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day/);
  await page.fill('#dump', 'idea: a herb shelf');
  await page.press('#dump', 'Enter');
  await page.waitForFunction(() => { const r = document.querySelector('.receipt'); return Boolean(r) && /herb shelf/.test(r.innerText); });
  assert.match(await page.locator('.receipt').innerText(), /Personal · A thought · back /, 'one that still rests says when it comes back');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('something they wait on, put down again: the receipt and the toast say "check today", never a late day', async () => {
  const api = fakeSheet();
  api.add('Waiting on Kim for the draft', { day: day(-4), labels: ['work', 'waiting'], fixed: true });
  api.add('Waiting on Lee for the key', { day: day(-2), labels: ['personal', 'waiting'] });
  const claude = fakeClaude();
  claude.answer = (body) => (/kim/i.test(JSON.stringify(body.messages))
    ? sorted({ title: 'Waiting on Kim for the draft', already: claude.ref(body, 'Waiting on Kim for the draft') })
    : sorted({ title: 'Waiting on Lee for the key', already: claude.ref(body, 'Waiting on Lee for the key') }));
  const late = /any time|yesterday|last (Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|\d days? ago/i;
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'waiting on kim for the draft');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.receipt');
  const own = await page.locator('.receipt').innerText();
  assert.match(own, /Already on your list\. Work · check today · Waiting on someone/, 'a day of their own that has passed is still only the day to check');
  assert.doesNotMatch(own, late);
  await page.fill('#dump', 'waiting on lee for the key');
  await page.press('#dump', 'Enter');
  await page.waitForFunction(() => { const r = document.querySelector('.receipt'); return Boolean(r) && /Lee/.test(r.innerText); });
  const picked = await page.locator('.receipt').innerText();
  assert.match(picked, /Personal · check today · Waiting on someone/);
  assert.doesNotMatch(picked, late);
  assert.deepEqual(errors, []);
  await ctx.close();

  // The toast, where the thought is typed into the Add box on Now.
  const second = await open(api, { claude, init: withKey() });
  await second.page.fill('#capture', 'waiting on kim for the draft');
  await second.page.press('#capture', 'Enter');
  await second.page.waitForFunction(() => /Already on your list[^:]*: work, check today/.test(document.querySelector('#toast').innerText));
  assert.doesNotMatch(await second.page.locator('#toast').innerText(), late);
  assert.deepEqual(second.errors, []);
  await second.ctx.close();
});

test('on the receipt, a thought made from a task typed for today and made a task again is on a day that is not theirs', async () => {
  const api = fakeSheet();
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Sort the garage', day: day(0), fixed_day: false });
  const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home' });
  await page.fill('#dump', 'sort the garage today');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.receipt');
  await settle(page);
  const t = api.find('Sort the garage');
  assert.deepEqual([t.due.date, t.fixed], [day(0), true], 'they typed today');
  await page.click('.receipt [data-act="fix"]');
  await page.click('#fix-form label:has([name="thought"][value="yes"])');
  await settle(page);
  assert.deepEqual([api.find('Sort the garage').due.date, api.find('Sort the garage').labels.includes('thought'), api.find('Sort the garage').fixed], [day(21), true, false], 'the app picks when to look at it again');
  await page.click('#fix-form label:has([name="thought"][value="no"])');
  await settle(page);
  assert.deepEqual([api.find('Sort the garage').due.date, api.find('Sort the garage').labels.includes('thought'), api.find('Sort the garage').fixed], [day(21), false, false], 'a task again, three weeks out, and that day is not theirs');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ---------- the mark beside a task ----------

// The row of a task that is in sight last on the page: in the Ledger one task can stand in more than one list.
const rowOf = (page, id) => page.locator(`.task[data-row="${id}"]`).last();
const isOpen = (page, id) => rowOf(page, id).locator('> .task-line .title').getAttribute('aria-expanded').then((v) => v === 'true');
const choicesOf = (page, id) => rowOf(page, id).locator('> .detail > .choices').first().locator('button').allInnerTexts();
const asLists = (all) => JSON.stringify(all.map((t) => [t.checked, t.due && t.due.date, t.labels, t.updated_at]));

test('a tap on the mark beside a task opens its options, as the words do, and finishes nothing, in every list', async () => {
  const api = fakeSheet();
  const add = (text, impact, more = {}) => api.add(text, { day: day(0), labels: ['work'], at: { ...AT, impact }, ...more });
  const [lead, chairs] = [add('Book the hall', 95), add('Order the chairs', 85)];
  const signs = add('Paint the signs', 80, { bundle: 'Open day' });
  const flags = add('Hang the flags', 20, { bundle: 'Open day' });
  add('Print the banner', 60);
  const yard = add('Sweep the yard', 40);
  const report = add('Write the yearly report', 50, { labels: ['work', 'deep'], minutes: 120 });
  const loose = api.add('Loose note about the shed', { labels: ['work'] });
  const all = [lead, chairs, signs, flags, yard, report, loose];
  const { ctx, page, errors } = await open(api, { mode: 'work', touch: true });
  await settle(page);
  const was = asLists(all);
  const seen = [];
  const tryIt = async (where, t, { inRow = false } = {}) => {
    const mark = rowOf(page, t.id).locator('> .task-line > .opens');
    await page.waitForTimeout(1050); // each one is scrolled to the same place, where the tap before it was
    const turned = () => mark.evaluate((el) => getComputedStyle(el, '::after').transform);
    const closed = await turned();
    assert.equal(await isOpen(page, t.id), false, where);
    // As large as a finger, and nothing else lies on it.
    const half = inRow ? 25.6 : 21.6; // half of what the circle before it took: 51.2 px in the first row, 43.2 in the others
    const reach = await mark.evaluate((el, by) => {
      el.scrollIntoView({ block: 'center' });
      const b = el.getBoundingClientRect();
      const [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
      return [[0, 0], [-by, 0], [by, 0], [0, -by], [0, by]].every(([dx, dy]) => document.elementFromPoint(x + dx, y + dy) === el);
    }, half);
    assert.equal(reach, true, `${where}: ${half} px each way take the tap`);
    await mark.tap();
    assert.equal(await isOpen(page, t.id), true, `${where}: open`);
    assert.notEqual(await turned(), closed, `${where}: the mark turns`);
    assert.equal(await page.locator('.is-leaving').count(), 0, `${where}: nothing slides away`);
    const first = await choicesOf(page, t.id);
    if (inRow) assert.equal(first.includes('Done'), false, `${where}: no second Done`);
    else {
      assert.equal(first[0], 'Done', `${where}: Done comes first`);
      assert.equal(first.includes('Tomorrow'), true, where);
      assert.equal(await rowOf(page, t.id).locator('> .detail > .choices > button').first().evaluate((el) => getComputedStyle(el).backgroundColor === getComputedStyle(document.querySelector('.capture .primary')).backgroundColor), true, `${where}: in the look of the main button`);
    }
    await page.waitForTimeout(350); // a row that is finished slides away for 260 ms
    assert.equal(await isOpen(page, t.id), true, `${where}: still there and open`);
    await mark.tap();
    assert.equal(await isOpen(page, t.id), false, `${where}: a tap on the mark of an open row closes it`);
    assert.equal(await turned(), closed, `${where}: and the mark turns back`);
    // The words lead to the same.
    await page.waitForTimeout(1050);
    await rowOf(page, t.id).locator('> .task-line .title').tap();
    assert.deepEqual([await isOpen(page, t.id), await choicesOf(page, t.id)], [true, first], `${where}: the words do the same`);
    await mark.tap();
    assert.equal(await isOpen(page, t.id), false, where);
    // No tick in a closed row: the only thing there that finishes is the button Done of the first row.
    assert.deepEqual(await page.locator('.task-line [data-act="done"]').allInnerTexts(), await page.locator('.lead').count() ? ['Done'] : [], where);
    seen.push(where);
  };
  await tryIt('Now, the first row', lead, { inRow: true });
  await tryIt('Now, the second row', chairs);
  await tryIt('Now, a row with others behind it', signs);
  await page.locator('.bundle').tap();
  await tryIt('Now, a row of a bundle', flags);
  await tryIt('Now, deep work', report);
  await page.locator('[data-act="rest"]').tap();
  await tryIt('Now, the rest of today', yard);
  await page.locator('.tab[data-view="deep"]').tap();
  await tryIt('Deep', report);
  await page.locator('.tab[data-view="ledger"]').tap();
  await tryIt('Ledger, no date yet', loose);
  await page.fill('#search', 'the');
  await tryIt('the search', chairs);
  await settle(page);
  assert.equal(seen.length, 9);
  assert.equal(asLists(all), was, 'nothing was changed on any task');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Done in the options finishes the task, with Undo, in the lists and in the search', async () => {
  const api = fakeSheet();
  const names = ['Book the hall', 'Order the chairs', 'Print the banner'];
  const [, chairs, banner] = names.map((n, i) => api.add(n, { day: day(0), labels: ['work'], at: { ...AT, impact: 90 - i * 10 } }));
  const call = api.add('Call the caterer', { day: day(9), labels: ['work'] });
  const report = api.add('Write the yearly report', { day: day(0), labels: ['work', 'deep'], minutes: 120 });
  const keys = api.add('Waiting on Ms Y for the keys', { day: day(2), labels: ['work', 'waiting'] });
  const { ctx, page, errors } = await open(api, { mode: 'work' });
  for (const [view, t] of [['now', chairs], ['deep', report], ['ahead', call], ['waiting', keys], ['ledger', banner]]) {
    if (view !== 'now') await page.click(`.tab[data-view="${view}"]`);
    if (view === 'ledger') await page.fill('#search', t.content);
    await rowOf(page, t.id).locator('> .task-line .title').click();
    assert.equal((await choicesOf(page, t.id))[0], 'Done', view);
    // A reader hears which task it finishes, and the name starts with the word on it, so speech control finds it.
    await rowOf(page, t.id).getByRole('button', { name: `Done: ${t.content}`, exact: true }).click();
    await settle(page);
    assert.equal(t.checked, true, view);
    assert.equal(await toastText(page), 'Done. Undo', view);
    await page.click('.toast [data-act="undo"]');
    await settle(page);
    assert.equal(t.checked, false, `${view}: Undo brings it back`);
    assert.equal(await isOpen(page, t.id), false, `${view}: with its options closed`);
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the small circles of the steps inside an opened task still tick a step at the first tap', async () => {
  const api = fakeSheet();
  const party = api.add('Get the open day ready', { day: day(0), labels: ['work'], at: { ...AT, impact: 60 } });
  const [list, signs] = ['Write the guest list', 'Print the signs'].map((n, i) => api.add(n, { parent: party.id, order: i + 1 }));
  api.add('Book the hall', { day: day(0), labels: ['work'], at: { ...AT, impact: 95 } });
  const { ctx, page, errors } = await open(api, { mode: 'work', touch: true });
  await page.locator(`.task[data-row="${party.id}"] > .task-line > .opens`).tap();
  const tick = (t) => page.locator(`.kids .check.small[data-id="${t.id}"]`);
  assert.equal(await tick(list).getAttribute('aria-label'), 'Finish Write the guest list');
  assert.deepEqual(await tick(list).evaluate((el) => [getComputedStyle(el).borderRadius, Math.round(el.getBoundingClientRect().width * 10)]), ['50%', 184]);
  // One right after the other: they lie close together, and both count.
  await page.waitForTimeout(1050);
  await tick(list).tap();
  await page.waitForFunction((id) => !document.querySelector(`.kids [data-id="${id}"]`), list.id);
  await tick(signs).tap();
  await settle(page);
  assert.deepEqual([list.checked, signs.checked, party.checked], [true, true, false], 'the steps are done and the task is not');
  assert.equal(await isOpen(page, party.id), true, 'and it is still open');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('opening and closing leaves the row that was tapped where it is on the screen', async () => {
  for (const [width, height] of [[390, 844], [320, 568], [844, 390]]) {
    const size = `${width}x${height}`;
    const api = fakeSheet();
    const all = ['Book the hall', 'Order the chairs', 'Print the banner', 'Sweep the yard', 'Write the list', 'Fold the napkins'].map((t, i) => api.add(t, { day: day(0), labels: ['work'], description: 'One line\nand another\nand one more', at: { ...AT, impact: 95 - i * 10 } }));
    const loose = api.add('Loose note about the shed', { labels: ['work'], description: 'One line\nand another\nand one more' });
    const { ctx, page, errors } = await open(api, { mode: 'work', touch: true, width, height });
    await settle(page);
    const top = (t) => rowOf(page, t.id).locator('> .task-line .title').evaluate((el) => el.getBoundingClientRect().top);
    const stays = async (what, t, { place = 'center' } = {}) => {
      const mark = rowOf(page, t.id).locator('> .task-line > .opens');
      for (const now of ['opens', 'closes']) {
        await page.waitForTimeout(1050);
        if (now === 'opens') await mark.evaluate((el, block) => el.scrollIntoView({ block }), place);
        else if (place === 'end') await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        const before = await top(t);
        const [x, y] = await mark.evaluate((el) => [el.getBoundingClientRect().x + 12, el.getBoundingClientRect().y + 12]);
        // Scrolled so far down that the row itself is out of sight, only the words can be asked: a key opens it there.
        if (await mark.evaluate((el, at) => document.elementFromPoint(...at) !== el, [x, y])) await mark.evaluate((el) => el.click());
        else await page.touchscreen.tap(x, y);
        assert.equal(await isOpen(page, t.id), now === 'opens', `${what} ${now} at ${size}`);
        const moved = await top(t) - before;
        assert.ok(Math.abs(moved) < 1, `${what} ${now} at ${size}: it moved ${moved} px`);
      }
    };
    await stays('the first row', all[0]);
    await stays('the second row', all[1]);
    await page.locator('[data-act="rest"]').tap();
    // The page ends right below the last row, so it gets too short when that one closes.
    await stays('the last row, scrolled to the end', all[5], { place: 'end' });
    const extra = () => page.evaluate(() => document.querySelector('#app').style.paddingBottom);
    if (height === 390) assert.notEqual(await extra(), '', 'the page was too short for that, so it has some room at its end');
    await page.locator('.tab[data-view="ledger"]').tap();
    assert.equal(await extra(), '', 'which is gone with the next page');
    await page.fill('#search', 'loose');
    assert.ok(await page.locator(`.task[data-row="${loose.id}"]`).count() >= 2, 'it stands higher up as well, and opens there too');
    await stays('a row in the search', loose);
    assert.deepEqual(errors, [], size);
    await ctx.close();
  }
});

test('the second half of a double tap finishes nothing: not on the mark, not on the words, not where Done has just come up', async () => {
  let nextDone = 0;
  for (const [width, height] of [[390, 844], [320, 568], [844, 390]]) {
    const size = `${width}x${height}`;
    const api = fakeSheet();
    const all = ['Book the hall', 'Order the chairs', 'Print the banner', 'Sweep the yard', 'Write the list', 'Fold the napkins'].map((t, i) => api.add(t, { day: day(0), labels: ['work'], at: { ...AT, impact: 95 - i * 10 } }));
    const [hall, chairs, banner] = all;
    const party = api.add('Get the open day ready', { labels: ['work'] });
    let steps = [];
    const water = api.add('Water the plants', { day: day(9), labels: ['work'], every: 'every day' });
    const call = api.add('Call the caterer', { day: day(9), labels: ['work'] });
    const offer = api.add('Read the offer', { labels: ['work'], description: 'https://example.com/offer' });
    const { ctx, page, errors } = await open(api, { mode: 'work', touch: true, width, height, init: `${CLOCK}${LINKS}` });
    await settle(page);
    const facts = () => JSON.stringify([...all, party, ...steps, water, call, offer].map((t) => [t.checked, t.due && t.due.date, t.labels]));
    const under = {};
    // A tap at a place in a button, and a second one as much later as a slow double tap can be, some pixels beside it.
    // [fx, fy] is the place: 0 is the left or upper edge, 1 the right or lower one.
    const twice = async (what, button, [fx, fy], [dx, dy], gap, ready) => {
      await ahead(page, 1200);
      await button.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      const b = await button.boundingBox();
      const [x, y] = [b.x + 3 + (b.width - 6) * fx, b.y + 2 + (b.height - 4) * fy];
      const first = await page.evaluate(() => Date.now());
      await page.touchscreen.tap(x, y);
      await page.waitForFunction(ready[0], ready[1]);
      await page.waitForTimeout(30);
      const openOnes = () => page.evaluate(() => [...document.querySelectorAll('[aria-expanded="true"]')].map((el) => el.dataset.id).join(' '));
      const opened = await openOnes();
      await page.evaluate((at) => { window.ahead += Math.max(0, at - Date.now()); }, first + gap);
      const hit = await page.evaluate(([a, c]) => {
        const el = (document.elementFromPoint(a, c) || document.body).closest('[data-act], a[href]');
        return el ? [el.dataset.act || 'link', el.dataset.id].join(' ').trim() : '';
      }, [x + dx, y + dy]);
      under[what] = [...(under[what] || []), hit];
      await page.touchscreen.tap(x + dx, y + dy);
      await page.waitForTimeout(60);
      const say = `${what}, ${gap} ms later, ${dx} and ${dy} px beside it, at ${size}, on ${hit || 'nothing'}`;
      assert.equal(await page.locator('.is-leaving').count(), 0, `nothing slides away: ${say}`);
      return { opened, now: await openOnes(), say };
    };
    const expanded = ([id, yes]) => [...document.querySelectorAll(`.title[data-id="${id}"]`)].at(-1).getAttribute('aria-expanded') === String(yes);
    const shut = async (t) => {
      await ahead(page, 1200);
      if (await isOpen(page, t.id)) await rowOf(page, t.id).locator('> .task-line .title').tap();
    };
    const beside = [[0, 0], [0, 12], [0, 24], [0, 38], [24, 24], [-24, 24], [0, -24]];

    // On the mark and on the words, right at their lower edge, from where the options are nearest.
    const start = facts();
    const opening = async (list, t) => {
      for (const [what, part] of [['the mark', '> .task-line > .opens'], ['the words', '> .task-line .title']]) {
        const button = rowOf(page, t.id).locator(part);
        if (!(await button.count())) continue; // Ahead has the day there
        for (const [i, off] of beside.entries()) {
          const { say } = await twice(`${what} in ${list}`, button, [what === 'the mark' ? 0.5 : 0, 1], off, [80, 450, 900][i % 3], [expanded, [t.id, true]]);
          await page.waitForTimeout(300); // what is finished or moved slides away for 260 ms first
          assert.equal(facts(), start, say);
          assert.equal(await page.locator('.toast').count(), 0, say);
          await shut(t);
        }
      }
    };
    await opening('Now, the first row', hall);
    await opening('Now, the second row', chairs);
    await page.locator('.tab[data-view="ahead"]').tap();
    await opening('Ahead', call);
    assert.ok(under['the words in Ahead'].includes(`done ${call.id}`), `Done lies that close there: ${under['the words in Ahead']}`);
    // The other choices lie as close. Not one of them is taken either.
    await rowOf(page, call.id).locator('> .task-line .title').tap();
    const [left, wide, to] = await rowOf(page, call.id).evaluate((el) => {
      const [t, b] = ['.title', '[data-act="move"][data-days="1"]'].map((q) => el.querySelector(q).getBoundingClientRect());
      return [t.x, t.width, b.x + b.width / 2];
    });
    await shut(call);
    for (const gap of [80, 900]) {
      const { say } = await twice('the words over Tomorrow', rowOf(page, call.id).locator('> .task-line .title'), [(to - left - 3) / (wide - 6), 1], [0, 38], gap, [expanded, [call.id, true]]);
      await page.waitForTimeout(300);
      assert.equal(facts(), start, say);
      await shut(call);
    }
    assert.deepEqual(under['the words over Tomorrow'], [`move ${call.id}`, `move ${call.id}`]);
    await page.locator('.tab[data-view="ledger"]').tap();
    await page.fill('#search', party.content);
    await opening('the search', party);
    // A link at the top of the notes, a little below the mark and to the right of it.
    await page.fill('#search', offer.content);
    await twice('the mark, over a link', rowOf(page, offer.id).locator('> .task-line > .opens'), [1, 1], [16, 32], 450, [expanded, [offer.id, true]]);
    assert.deepEqual([under['the mark, over a link'], await links(page)], [['link'], []], 'the link lies there and was not followed');
    await page.fill('#search', party.content);

    // The last step ticked: its line goes, and Done of the whole task comes up where it was.
    for (const [i, off] of [[0, 0], [0, 12], [0, 24]].entries()) {
      steps = [...steps, api.add(`Bring table ${i + 1}`, { parent: party.id })];
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.waitForFunction((id) => document.querySelector(`.task[data-row="${id}"]`).innerText.includes('1 item inside'), party.id);
      await ahead(page, 1200);
      if (!(await isOpen(page, party.id))) await rowOf(page, party.id).locator('> .task-line .title').tap();
      const tick = rowOf(page, party.id).locator('.kids .check.small');
      const { say } = await twice('the last step', tick, [0.5, 0.5], off, 450, [() => !document.querySelector('.kids')]);
      await settle(page);
      assert.deepEqual([steps[i].checked, party.checked, party.due], [true, false, null], say);
    }
    assert.ok(under['the last step'].includes(`done ${party.id}`), `Done comes up there: ${under['the last step']}`);

    // One that repeats stays in the search when it is done, so its own Done could be there again.
    await page.fill('#search', water.content);
    for (const [i, off] of [[0, 0], [0, 12], [12, 0]].entries()) {
      await ahead(page, 1200);
      await rowOf(page, water.id).locator('> .task-line .title').tap();
      const { say } = await twice('Done of one that repeats', rowOf(page, water.id).locator('> .detail .primary'), [0.5, 0.5], off, 450, [expanded, [water.id, false]]);
      await settle(page);
      assert.equal(water.due.date, day(10 + i), `one day further, not two: ${say}`);
    }

    // Done moves the list up. The next one is open too, so its Done comes to lie where the first one was.
    await page.locator('.tab[data-view="now"]').tap();
    await ahead(page, 1200);
    if (await page.locator('[data-act="all"][aria-expanded="false"]').count()) await page.locator('[data-act="all"]').tap();
    await ahead(page, 1200);
    const back = async (t) => {
      await settle(page);
      await page.locator('.toast [data-act="undo"]').tap();
      await settle(page);
      assert.equal(t.checked, false);
    };
    // Or it is closed, and then the words of one further down lie there.
    for (const [off, both] of [[[0, 0], true], [[0, 24], true], [[24, 0], true], [[0, 0], false], [[0, -14], false], [[0, -28], false], [[24, 24], false]]) {
      await shut(banner);
      for (const t of both ? [chairs, banner] : [chairs]) {
        await ahead(page, 1200);
        if (!(await isOpen(page, t.id))) await rowOf(page, t.id).locator('> .task-line > .opens').tap();
      }
      const { opened, now, say } = await twice('Done in the options', rowOf(page, chairs.id).locator('> .detail .primary'), [0.5, 0.5], off, 450, [(id) => !document.querySelector(`.task[data-row="${id}"]`), chairs.id]);
      assert.equal(now, opened, `nothing opens or closes: ${say}`);
      await page.waitForTimeout(300);
      assert.equal(await toastText(page), 'Done. Undo', say);
      await settle(page);
      assert.deepEqual(all.map((t) => [t.checked, t.due.date]), all.map((t) => [t === chairs, day(0)]), say);
      await back(chairs);
    }
    assert.ok(under['Done in the options'].includes(`done ${banner.id}`), `the Done of the next one lies there: ${under['Done in the options']}`);
    assert.ok(under['Done in the options'].some((what) => what.startsWith('toggle')), `and the words of another one: ${under['Done in the options']}`);
    await shut(banner);
    // The first row has its Done in the row, and the next one takes its place there.
    const { say } = await twice('Done in the first row', rowOf(page, hall.id).locator('.lead-actions .primary'), [0.5, 0.5], [0, 0], 450, [(id) => !document.querySelector(`.task[data-row="${id}"]`), hall.id]);
    await settle(page);
    assert.deepEqual([hall.checked, ...all.slice(1).map((t) => t.checked)], [true, false, false, false, false, false], say);
    if (under['Done in the first row'][0] === `done ${chairs.id}`) nextDone += 1;
    // A second later it counts again.
    await ahead(page, 1200);
    await rowOf(page, chairs.id).locator('.lead-actions .primary').tap();
    await settle(page);
    assert.equal(chairs.checked, true);
    assert.deepEqual(errors, [], size);
    await ctx.close();
  }
  assert.ok(nextDone >= 2, `after Done in the first row the Done of the next one lies there: at ${nextDone} of 3 sizes`);
});

test('with a keyboard and a reader the words are the one button that opens a task, and Done is the next step from there', async () => {
  const api = fakeSheet();
  const [hall, chairs] = ['Book the hall', 'Order the chairs'].map((n, i) => api.add(n, { day: day(0), labels: ['work'], at: { ...AT, impact: 90 - i * 10 } }));
  const { ctx, page, errors } = await open(api, { mode: 'work' });
  // The mark is neither named nor reached. What opens the task says its name, and whether it is open.
  const row = rowOf(page, chairs.id);
  assert.deepEqual(await row.locator('.opens').evaluate((el) => [el.getAttribute('aria-hidden'), el.tabIndex]), ['true', -1]);
  assert.equal(await row.getByRole('button').count(), 1);
  assert.equal(await row.getByRole('button', { name: 'Order the chairs', expanded: false }).count(), 1);
  const on = () => page.evaluate(() => [document.activeElement.innerText, document.activeElement.dataset.act, document.activeElement.dataset.id]);
  await page.locator('.lead-actions button').last().focus();
  await page.keyboard.press('Tab');
  assert.deepEqual(await on(), ['Order the chairs', 'toggle', chairs.id], 'from the first row straight to the words of the second');
  await page.keyboard.press('Enter');
  assert.equal(await row.getByRole('button', { name: 'Order the chairs', expanded: true }).count(), 1);
  assert.deepEqual(await on(), ['Order the chairs', 'toggle', chairs.id], 'the keyboard is still there');
  await page.keyboard.press('Tab');
  assert.deepEqual(await on(), ['Done', 'done', chairs.id]);
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Done: Order the chairs', 'a reader hears which task Done is for');
  assert.equal(await row.getByRole('button', { name: 'Done: Order the chairs', exact: true }).count(), 1);
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Space');
  assert.deepEqual([await isOpen(page, chairs.id), await on()], [false, ['Order the chairs', 'toggle', chairs.id]], 'and closed the same way');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter'); // keys one right after the other: none of them is taken for a second tap
  await settle(page);
  assert.deepEqual([chairs.checked, hall.checked], [true, false]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a day you choose is kept: the card offers other things early, but not that one', async () => {
  const api = fakeSheet();
  const a = api.add('Call the bank', { day: day(0), labels: ['work'], at: { ...AT, impact: 90 } });
  api.add('Draft the letter', { day: day(4), labels: ['work'], at: { ...AT, impact: 60 } });
  const { ctx, page, errors } = await open(api);
  await page.click(`[data-row="${a.id}"] .title`);
  await page.click(`[data-row="${a.id}"] .detail [data-act="move"][data-days="1"]`);
  await settle(page);
  assert.equal(api.rows().get(a.id).fixed, true);
  assert.match(await card(page), /Draft the letter/, 'with nothing else for today, there is only the card');
  assert.match(await card(page), /Comes up /, 'a day the app picked says from when');
  assert.doesNotMatch(await card(page), /Set for|Due /);
  assert.deepEqual(errors, []);
  await ctx.close();
});

for (const width of [320, 390, 1280]) {
  test(`Home fits a ${width}px screen: nothing scrolls sideways and every button can be tapped`, async () => {
    const api = fakeSheet();
    api.add('Write down everything that the visiting team needs to know before they arrive', { day: day(0), labels: ['work', 'deep'], minutes: 90, deadline: day(2), step: 'Open last year’s document and copy the headings that still apply', stepMinutes: 5, bundle: 'The long planned visit of the team', why: 'They are packing this week and have asked twice.', at: { ...AT, focus: 80 } });
    api.add('Book the van', { day: day(0), labels: ['work'], bundle: 'The long planned visit of the team', at: AT });
    const claude = fakeClaude();
    claude.answer = (body, n) => (n === 1 ? sorted({ title: 'A rather long title for one small thing that has to wrap onto lines', why: 'A reason.' }) : sorted({ title: 'X' }, { question: { ask: 'Which one do you mean by that?', options: [{ label: 'The first of the two', means: '' }, { label: 'The second', means: '' }] } }));
    const { ctx, page, errors } = await open(api, { claude, init: withKey(), view: 'home', mode: 'work', width, height: width === 320 ? 568 : 844 });
    const check = async (where) => {
      const r = await page.evaluate(() => {
        const small = [...document.querySelectorAll('.home button, .card button, .sheet button, .sheet label')].filter((b) => b.offsetParent && b.getBoundingClientRect().height < 24).map((b) => b.innerText);
        return { wide: document.documentElement.scrollWidth - document.documentElement.clientWidth, small };
      });
      assert.deepEqual(r, { wide: 0, small: [] }, where);
    };
    await check('empty');
    const room = await page.evaluate(() => ({ bottom: document.querySelector('#home-go').getBoundingClientRect().bottom, height: innerHeight, page: document.querySelector('.home main').clientHeight }));
    assert.ok(room.bottom <= room.height, 'the button is not pushed off the screen');
    assert.ok(room.page >= 80, `there is room to write: ${room.page}`);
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
    await page.click('.card-step');
    await check('first step');
    await page.keyboard.press('Escape');
    await page.click('[data-act="card-done"]');
    await check('all of it?');
    await page.keyboard.press('Escape');
    await page.click('[data-act="all"]');
    await check('everything for today');
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

// ---------- v21, the round after the independent check ----------

test('while the five minutes run a swipe turns no page, in either direction, and the clock goes on', async () => {
  const api = fakeSheet();
  api.add('Book the hall', { day: day(0), labels: ['work'], step: 'Email the caretaker', at: AT });
  for (const [width, height] of PHONES) {
    const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', touch: true, width, height, init: CLOCK });
    const { left, right, swipe } = await finger(ctx, page);
    await settle(page);
    await askNow(page);
    await openWays(page, 'move-ways', 'ways-five');
    await page.waitForSelector('.five');
    await ahead(page, 1200);
    const clock = () => page.evaluate(() => [Boolean(document.querySelector('.five')), Boolean(document.querySelector('#five-clock[role="timer"]')), document.querySelectorAll('[data-act="five-stop"]').length]);
    for (const [name, move] of [['left', left], ['right', right], ['left, a long way', () => swipe(-(width - 80))], ['right, a long way', () => swipe(width - 80)]]) {
      await move();
      const at = `a finger that moves ${name} at ${width}x${height}`;
      assert.equal(await pageNow(page), 'one', `${at} turns no page`);
      assert.deepEqual(await clock(), [true, true, 1], `${at} leaves the clock running`);
      assert.equal(await sprungBack(page), 0, `${at}: the page sprang back`);
    }
    assert.equal(await askedTimes(page), 1, 'and nothing more was asked');
    // Its own button is the way out, and from the step the pages turn again.
    await ahead(page, 1200);
    await page.tap('[data-act="five-stop"]');
    await page.waitForSelector('[data-act="one-stuck"]');
    await ahead(page, 1200);
    await left();
    assert.equal(await pageNow(page), 'now', 'after Stop a swipe turns the page as before');
    await settle(page);
    assert.equal(api.open().length, 1, 'no swipe finished the task');
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('"Asked for N times" counts asking only: from Home by swipe or line, the tab, and words. Passing through from Now is not asking', async () => {
  const api = fakeSheet();
  api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
  const claude = fakeClaude();
  claude.answer = () => sorted({ title: 'Water the plants', day: day(3) });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', touch: true, claude, init: withKey() });
  const { left, right } = await finger(ctx, page);
  await settle(page);
  const shows = async (n, how) => {
    assert.equal(await pageNow(page), 'one', how);
    assert.match(await stepText(page), /Book the venue/, `the step is shown ${how}`);
    assert.equal(await askedTimes(page), n, how);
  };

  await left();
  await shows(1, 'by a swipe from Home');
  await left();
  assert.equal(await pageNow(page), 'now');
  await right();
  await shows(1, 'by a swipe from Now, on the way back: shown, and not counted');
  await left();
  await right();
  await shows(1, 'and the same a second time');
  await right();
  assert.equal(await pageNow(page), 'home');
  assert.equal(await askedTimes(page), 1, 'back on Home nothing was added');

  // The line under a saved thought.
  await page.fill('#dump', 'water the plants');
  await page.press('#dump', 'Enter');
  await page.waitForSelector('.what-now');
  await page.tap('.what-now');
  await page.waitForSelector('.one');
  await shows(2, 'by the line "Show me one step"');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('keel.use')).taken), 1, 'and the line knows it was used');

  // The tab, from a list.
  await left();
  await left();
  assert.equal(await pageNow(page), 'waiting');
  await page.waitForTimeout(450);
  await page.tap('.tab[data-view="one"]');
  await page.waitForSelector('.one');
  await shows(3, 'by a tap on the tab "One step"');
  // And from Now, where a swipe does not count, the tab does.
  await left();
  await page.waitForTimeout(450);
  await page.tap('.tab[data-view="one"]');
  await page.waitForSelector('.one');
  await shows(4, 'by a tap on the tab from Now');

  // Words that ask.
  await right();
  assert.equal(await pageNow(page), 'home');
  await askNow(page);
  await shows(5, 'by typed words that ask');

  // The Ledger says the same number.
  await page.waitForTimeout(450);
  await page.tap('.tab[data-view="ledger"]');
  await page.waitForSelector('.view-ledger');
  assert.match(await page.locator('#app').innerText(), /Asked for 5 times on this device/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('with a keyboard, Enter or Space on a tab of the row leaves the keyboard on that tab in the new row', async () => {
  const api = fakeSheet();
  api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
  const { ctx, page, errors } = await open(api, { mode: 'work' });
  const on = () => page.evaluate(() => {
    const el = document.activeElement;
    return [el.tagName, el.className, el.dataset.view || el.id, el.getAttribute('aria-current'), document.body.dataset.view, el.isConnected && el.closest('.tabs') !== null];
  });
  for (const [view, key] of [['waiting', 'Enter'], ['deep', 'Space'], ['ledger', 'Enter'], ['one', 'Space'], ['ahead', 'Enter'], ['one', 'Enter'], ['now', 'Space']]) {
    await page.waitForTimeout(450);
    await page.focus(`.tab[data-view="${view}"]`);
    await page.keyboard.press(key);
    await page.waitForFunction((v) => document.body.dataset.view === v, view);
    assert.deepEqual(await on(), ['BUTTON', 'tab is-on', view, 'page', view, true], `${key} on the tab ${view}`);
  }
  // From there the next key goes on along the row, not to the top of the page.
  await page.keyboard.press('Tab');
  assert.deepEqual((await on()).slice(0, 3), ['BUTTON', 'tab', 'waiting'], 'Tab leads on to the next tab');
  // Home has no row: there the keyboard is in the box, as always.
  await page.focus('.tab[data-view="home"]');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#dump');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'dump');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a touch the phone takes away (touchcancel) leaves the page where it was, at 0 px, on Home, One step and Now', async () => {
  const api = fakeSheet();
  api.add('Book the venue', { day: day(0), labels: ['work'], at: AT });
  const { ctx, page, errors } = await open(api, { view: 'home', mode: 'work', touch: true });
  const cdp = await ctx.newCDPSession(page);
  const { left } = await finger(ctx, page);
  await settle(page);
  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchCancel' ? [] : [{ x, y }] });
  const moved = () => page.evaluate(() => {
    const el = document.querySelector('.home') || document.querySelector('.one') || document.querySelector('#main');
    return new DOMMatrix(getComputedStyle(el).transform).e;
  });
  for (const view of ['home', 'one', 'now']) {
    assert.equal(await pageNow(page), view);
    const asked = await askedTimes(page);
    for (const dx of [-200, 200]) {
      const x = dx < 0 ? 330 : 60;
      await touch('touchStart', x, 422);
      for (let i = 1; i <= 6; i += 1) {
        await touch('touchMove', x + (dx * i) / 6, 422);
        await page.waitForTimeout(16);
      }
      assert.notEqual(await moved(), 0, `the page follows the finger on ${view}`);
      await touch('touchCancel');
      await page.waitForTimeout(420);
      assert.equal(await moved(), 0, `after the touch was taken away the page is at 0 px on ${view}, finger ${dx < 0 ? 'left' : 'right'}`);
      assert.equal(await pageNow(page), view, `and no page was turned on ${view}`);
    }
    assert.equal(await askedTimes(page), asked, 'nothing was asked');
    // The next swipe is a whole one again.
    await left();
    assert.equal(await pageNow(page), PAGES[PAGES.indexOf(view) + 1], `from ${view} the next swipe turns the page`);
  }
  await settle(page);
  assert.equal(api.open().length, 1, 'nothing was finished');
  assert.deepEqual(errors, []);
  await ctx.close();
});
