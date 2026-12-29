// The brain dump page (dump/) in a real browser the size of an iPhone, against a stand-in for GitHub, and the whole
// way of a thought from that phone to the list. It proves what the page promises: thoughts go in, nothing comes out.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { fakeGitHub } from './fake-github.mjs';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const SECRET = 'A task of mine that this phone must never show';

let server;
let browser;
let base;
let closed = false; // the web server does not answer: no connection at all

before(async () => {
  server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname.replace(/\/$/, '/index.html');
    if (closed) return req.socket.destroy();
    try {
      const body = await readFile(join(ROOT, path));
      res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'text/plain' });
      return res.end(body);
    } catch {
      res.writeHead(404);
      return res.end();
    }
  });
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}/`;
  // The browser can reach this computer and nothing else, so no request can arrive at a real service.
  browser = await chromium.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'] });
});
after(async () => {
  await browser.close();
  server.close();
});

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'Authorization, Content-Type, If-Match, If-None-Match, X-GitHub-Api-Version, Accept',
  'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE',
  'access-control-expose-headers': 'ETag',
};
const answers = (api) => async (route) => {
  const req = route.request();
  if (api.offline) return route.abort('internetdisconnected');
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
  const url = new URL(req.url());
  const h = req.headers();
  const a = await api.handle({ method: req.method(), path: url.pathname, query: url.search, auth: h.authorization, etag: h['if-none-match'], body: req.postData() ? JSON.parse(req.postData()) : null });
  if (!a) return route.abort('connectionreset');
  return route.fulfill({ status: a.status, headers: { ...CORS, ...a.headers, 'content-type': 'application/json' }, body: a.data ? JSON.stringify(a.data) : '' });
};

/** A list with something in it, and nothing of it may ever reach the phone. */
function list() {
  const api = fakeGitHub();
  api.add(SECRET, { day: '2026-12-01', labels: ['work'] });
  api.inbox = () => [...api.files].filter(([p]) => p.startsWith('inbox/')).map(([, f]) => JSON.parse(f.text));
  return api;
}

/** The phone. icon: opened from the Home Screen. voice: what the phone hears, in place of a microphone. */
async function phone(api, { icon = true, connect = true, voice = null, device = 'iPhone 15', size = null } = {}) {
  const ctx = await browser.newContext({ ...devices[device], ...(size ? { viewport: size } : {}), defaultBrowserType: undefined });
  await ctx.route('https://api.github.com/**', answers(api));
  if (icon) await ctx.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
  await ctx.addInitScript((words) => {
    delete window.SpeechRecognition;
    delete window.webkitSpeechRecognition;
    if (!words) return;
    window.webkitSpeechRecognition = class {
      start() {
        window.mic = this;
        const next = words.shift();
        if (next) setTimeout(() => this.onresult({ results: [[{ transcript: next }]] }), 30);
      }
      stop() { setTimeout(() => this.onend(), 10); }
      abort() {}
    };
  }, voice);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => /Content Security Policy/.test(m.text()) && errors.push(m.text()));
  await page.goto(`${base}dump/`);
  if (connect) {
    await page.fill('#token', api.token);
    await page.click('#key-form button[type="submit"]');
    await page.waitForSelector('#dump');
  }
  return { ctx, page, errors };
}
const says = (page, words) => page.waitForFunction((w) => document.querySelector('#home-after').innerText.includes(w), words);
const until = async (check, what) => {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`never happened: ${what}`);
};
const away = (page, state) => page.evaluate((s) => {
  Object.defineProperty(document, 'visibilityState', { value: s, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}, state);
/** Everything the phone holds and shows. */
const allOf = (page) => page.evaluate(() => document.documentElement.outerHTML + JSON.stringify({ ...localStorage }));
/** What the phone asked GitHub for, apart from putting thoughts in the inbox. */
const asked = (api) => api.requests.filter((r) => !(r.method === 'PUT' && /\/contents\/inbox\/[\w-]+\.json$/.test(r.path))).map((r) => `${r.method} ${r.path}`);

test('in Safari the page is only the way to the icon, and asks for no key there', async () => {
  const api = list();
  const { ctx, page, errors } = await phone(api, { icon: false, connect: false });
  assert.match(await page.innerText('body'), /Put it on your Home Screen first[\s\S]*Add to Home Screen/);
  assert.equal(await page.locator('input, textarea').count(), 0);
  await page.click('#in-browser');
  assert.equal(await page.locator('#token').count(), 1, 'or use it there all the same');
  assert.deepEqual(api.requests, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a wrong key is refused in plain words and not kept, a good one opens the blank page', async () => {
  const api = list();
  const { ctx, page, errors } = await phone(api, { connect: false });
  await page.fill('#token', 'wrong');
  await page.click('#key-form button[type="submit"]');
  await page.waitForSelector('#key-error');
  assert.match(await page.innerText('#key-error'), /did not accept that token/);
  assert.equal(await page.evaluate(() => localStorage.length), 0);
  await page.fill('#token', api.token);
  await page.click('#key-form button[type="submit"]');
  await page.waitForSelector('#dump');
  assert.equal((await page.innerText('body')).trim(), '', 'not one word on it');
  assert.equal(await page.getAttribute('#dump', 'placeholder'), 'Làm gì?');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Home and nothing else: no arrow, no list, no other page, and no way to the app', async () => {
  const api = list();
  const { ctx, page, errors } = await phone(api, { voice: [] });
  assert.equal(await page.locator('.swipe-hint, .tabs, .home-list, .pill, a, nav').count(), 0);
  assert.deepEqual(await page.locator('button').evaluateAll((all) => all.map((b) => b.getAttribute('aria-label'))), ['Talk'], 'one button');
  // A swipe to the side, which turns the page in the app, does nothing here.
  const cdp = await ctx.newCDPSession(page);
  const touch = (type, x) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x === null ? [] : [{ x, y: 400 }] });
  for (const [from, to] of [[340, 40], [40, 340]]) {
    await touch('touchStart', from);
    for (let i = 1; i <= 6; i += 1) await touch('touchMove', from + ((to - from) * i) / 6);
    await touch('touchEnd', null);
  }
  await page.waitForTimeout(300);
  assert.equal(new URL(page.url()).pathname, '/dump/');
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.locator('#dump').count(), 1);
  assert.equal((await page.innerText('body')).trim(), '');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a thought goes into the inbox, and the phone never asks for the list, shows it or keeps it', async () => {
  const api = list();
  const { ctx, page, errors } = await phone(api);
  await page.fill('#dump', 'call the bank tomorrow');
  assert.equal(await page.innerText('#home-go'), 'Save');
  await page.tap('#home-go');
  await says(page, 'Saved.');
  assert.equal(await page.inputValue('#dump'), '');
  await page.fill('#dump', 'and a second one');
  await page.press('#dump', 'Enter');
  await until(() => api.inbox().length === 2, 'both in the inbox');
  await says(page, 'Saved.');
  assert.deepEqual(api.inbox().map((t) => [t.said, t.via]), [['call the bank tomorrow', 'typed'], ['and a second one', 'typed']]);
  let all = await allOf(page);
  assert.ok(!all.includes('call the bank') && !all.includes('second one'), 'what was sent is gone from the phone');

  // Opened again, put away and brought back: a blank page each time.
  await away(page, 'hidden');
  await away(page, 'visible');
  assert.equal((await page.innerText('body')).trim(), '');
  await page.reload();
  await page.waitForSelector('#dump');
  await page.waitForTimeout(300);
  assert.equal((await page.innerText('body')).trim(), '');
  all = await allOf(page);
  assert.ok(!all.includes(SECRET));
  assert.deepEqual(asked(api), ['GET /user', 'GET /repos/someone/lam-gi-data'], 'only who it is and whether the repository is private, once');
  assert.equal(api.writes().length, 0, 'and the list itself is not touched');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('with no connection it is kept on the phone, through closing it, and goes out once', async () => {
  const api = list();
  const { ctx, page, errors } = await phone(api);
  api.offline = true;
  await page.fill('#dump', 'thought on a plane');
  await page.press('#dump', 'Enter');
  await says(page, 'No connection. Your thought is kept on this phone');
  assert.ok(!(await page.innerText('body')).includes('plane'), 'said to be safe, not shown');
  await page.reload();
  await says(page, 'No connection. Your thought is kept on this phone');
  api.offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await until(() => api.inbox().length === 1, 'it went out');
  await page.waitForFunction(() => !document.querySelector('#home-after').innerText.trim());
  await page.reload();
  await page.waitForTimeout(300);
  assert.deepEqual(api.inbox().map((t) => t.said), ['thought on a plane']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('half a thought is still there after closing the page', async () => {
  const { ctx, page, errors } = await phone(list());
  await page.fill('#dump', 'half a thou');
  await page.reload();
  await page.waitForSelector('#dump');
  assert.equal(await page.inputValue('#dump'), 'half a thou');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a phone whose key was switched off keeps what is put down, and a new key sends it', async () => {
  const api = list();
  const { ctx, page, errors } = await phone(api);
  api.token = 'github_pat_new';
  await page.fill('#dump', 'after the key was switched off');
  await page.press('#dump', 'Enter');
  await says(page, 'The key on this phone does not work any more');
  await page.click('#new-key');
  await page.click('#key-later');
  await page.waitForSelector('#dump');
  await page.click('#new-key');
  await page.fill('#token', 'github_pat_new');
  await page.click('#key-form button[type="submit"]');
  await page.waitForSelector('#dump');
  await until(() => api.inbox().length === 1, 'sent with the new key');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('talking: one tap to start, one to stop, and what was said is in the inbox', async () => {
  const api = list();
  const { ctx, page, errors } = await phone(api, { voice: ['buy new tires'] });
  await page.tap('#home-go');
  assert.equal(await page.getAttribute('#home-go', 'aria-label'), 'Stop and save');
  await page.waitForFunction(() => document.querySelector('#dump').value === 'buy new tires');
  await page.tap('#home-go');
  await says(page, 'Saved.');
  await until(() => api.inbox().length === 1, 'in the inbox');
  assert.deepEqual(api.inbox().map((t) => [t.said, t.via]), [['buy new tires', 'voice']]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('put away while talking: what was said so far is saved, not left in the box', async () => {
  const api = list();
  const { ctx, page, errors } = await phone(api, { voice: ['remember the milk'] });
  await page.tap('#home-go');
  await page.waitForFunction(() => document.querySelector('#dump').value);
  await away(page, 'hidden');
  await until(() => api.inbox().length === 1, 'in the inbox');
  assert.equal(await page.inputValue('#dump'), '');
  assert.deepEqual(errors, []);
  await ctx.close();
});

for (const [width, height] of [[320, 568], [375, 667], [393, 852], [440, 956]]) {
  test(`fits an iPhone of ${width} by ${height}: nothing to the side, and a button a thumb can hit`, async () => {
    const size = { width, height };
    const fits = async (page, what) => {
      const { over, small } = await page.evaluate(() => ({
        over: document.documentElement.scrollWidth - window.innerWidth,
        small: [...document.querySelectorAll('button, input, a')].filter((b) => b.offsetParent && b.getBoundingClientRect().height < 43.5).map((b) => b.id || b.textContent),
      }));
      assert.ok(over <= 0, `${what}: ${over}px too wide`);
      assert.deepEqual(small, [], what);
    };
    const api = list();
    const safari = await phone(api, { icon: false, connect: false, size });
    await fits(safari.page, 'the steps');
    await safari.ctx.close();
    const { ctx, page, errors } = await phone(api, { connect: false, voice: [], size });
    await fits(page, 'the key');
    await page.fill('#token', api.token);
    await page.click('#key-form button[type="submit"]');
    await page.waitForSelector('#dump');
    await fits(page, 'the page');
    await page.fill('#dump', 'a long thought that goes on and on '.repeat(30));
    await fits(page, 'a long thought');
    const go = await page.locator('#home-go').boundingBox();
    assert.ok(go.y + go.height <= height && go.y > 0, 'the button stays in sight');
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

test('it opens without a connection once it was opened with one, and the app’s own files are left alone', async () => {
  const api = list();
  const { ctx, page, errors } = await phone(api);
  // On the web the page does this by itself. Here there is no https, so the test asks for it.
  await page.evaluate(async () => {
    await caches.open('lam-gi-v1');
    await caches.open('lam-gi-dump-old');
    await navigator.serviceWorker.register('./sw.js');
    await navigator.serviceWorker.ready;
    while (!navigator.serviceWorker.controller || (await caches.has('lam-gi-dump-old'))) await new Promise((r) => setTimeout(r, 50));
  });
  assert.equal((await page.evaluate(() => caches.keys())).includes('lam-gi-v1'), true);
  closed = true;
  api.offline = true;
  try {
    await page.reload();
    await page.waitForSelector('#dump');
    await page.fill('#dump', 'no signal in here');
    await page.press('#dump', 'Enter');
    await says(page, 'kept on this phone');
  } finally {
    closed = false;
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ---------- from the phone to the list ----------

const ITEM = { change: false, title: '', urgent: 42, impact: 38, focus: 27, act: 86, work: 14, weight: 25, sure: 72, loss: 20, clock: 'flat', step: '', step_minutes: 0, bundle: '', fixed_day: false, bundle_with: [], steps: [], day: null, time: null, deadline: null, minutes: null, waiting: false, repeat: null, note: '', why: '', already: null };

test('the app takes the thought in, Claude sorts it, and Home says nothing about it', async () => {
  const api = list();
  const dump = await phone(api);
  await dump.page.fill('#dump', 'bank thing');
  await dump.page.press('#dump', 'Enter');
  await until(() => api.inbox().length === 1, 'in the inbox');

  const sorts = [];
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.route('https://api.github.com/**', answers(api));
  await ctx.route('https://api.anthropic.com/**', async (route) => {
    const req = route.request();
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': req.headers()['access-control-request-headers'] || '*', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const body = JSON.parse(req.postData());
    const places = body.output_config.format.schema.properties.places;
    if (!places) sorts.push(JSON.stringify(body.messages));
    const text = JSON.stringify(places ? { places: [] } : { items: [{ ...ITEM, title: 'Call the bank' }], question: null, lesson: null });
    return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }) });
  });
  await ctx.addInitScript(() => localStorage.setItem('keel.claude.key', JSON.stringify('sk-ant-good-key')));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base);
  await page.fill('#token', api.token);
  await page.click('#signin-form button[type="submit"]');
  await page.waitForSelector('#dump');
  await until(() => api.find('Call the bank'), 'sorted and on the list');
  await until(() => api.inbox().length === 0, 'its file is gone');
  await page.waitForTimeout(500);
  assert.equal(sorts.length, 1);
  assert.match(sorts[0], /bank thing/);
  assert.equal(await page.locator('#home-after').innerText(), '', 'Home stays blank');
  assert.equal(await page.locator('.sheet, .toast').count(), 0);
  assert.equal(api.open().length, 2, 'one task more, not two');
  assert.deepEqual(errors, []);

  assert.equal((await dump.page.innerText('#home-after')).trim(), 'Saved.', 'and the phone hears nothing of what became of it');
  assert.ok(!(await allOf(dump.page)).includes('bank'));
  assert.deepEqual(dump.errors, []);
  await ctx.close();
  await dump.ctx.close();
});
