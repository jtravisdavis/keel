// The check page in a real browser, against a stand-in for the Claude API.
// It proves what the page promises: nothing is sent before the tap, the tap sends made-up sentences only, a run
// that cannot succeed or costs too much ends itself, and whatever comes back is shown as text.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { MODEL } from '../js/assistant.js';
import { CASES, ANSWER_LIMIT } from '../js/check-run.js';
import { careful, careless, sentenceOf } from './check-answers.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const KEY = 'sk-ant-good-key';
const CANARY = 'A task of mine that must stay on this device';
// What Anthropic and the browser say when something fails. None of it may reach the page or the report.
const RAW = /req_|request_id|permission_error|not_found_error|Unexpected|Unterminated|JSON|Cannot read|Paste your API key|Sign in/;

let server;
let browser;
let base;
let version;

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
  version = (await readFile(join(ROOT, 'sw.js'), 'utf8')).match(/lam-gi-v\d+/)[0];
  // The browser can reach this computer and nothing else, so no request can arrive at a real service.
  browser = await chromium.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'] });
});

after(async () => {
  await browser.close();
  server.close();
});

/**
 * A stand-in for the Claude API that answers each made-up sentence from a set of written answers.
 * on[id] or on['*'], a value or a function of how often that sentence was asked, may change one answer: 500,
 * 'refusal', { status, type, message }, { raw: { status, body } }, { message: { text, calls, usage, model } }.
 */
function fakeClaude(answers = careful) {
  const claude = { answers, key: KEY, asked: [], open: 0, most: 0, delay: 0, offline: false, on: {} };
  claude.handle = async (route) => {
    const req = route.request();
    const headers = req.headers();
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': headers['access-control-request-headers'] || '*', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
    if (claude.offline) return route.abort('internetdisconnected');
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    // The page may have dropped the request by the time its answer is ready.
    const json = (status, data) => route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json', 'request-id': 'req_011CStandIn0000' }, body: JSON.stringify(data) }).catch(() => {});
    const body = JSON.parse(req.postData());
    const c = CASES.find((x) => x.say === sentenceOf(body));
    const index = claude.asked.length;
    const nth = claude.asked.filter((r) => c && r.id === c.id).length + 1;
    claude.asked.push({ path: new URL(req.url()).pathname, headers, body, raw: req.postData(), id: c ? c.id : null });
    if (headers.authorization !== `Bearer ${claude.key}` && headers['x-api-key'] !== claude.key) {
      return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' }, request_id: 'req_011CStandIn0000' });
    }
    // The app itself, opened with sample tasks, asks for places on its map. That is not the check's business.
    if (!c) return json(200, { id: 'msg_app', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: '{"places":[]}' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
    claude.open += 1;
    claude.most = Math.max(claude.most, claude.open);
    const ms = typeof claude.delay === 'function' ? claude.delay(index) : claude.delay;
    if (ms) await new Promise((r) => setTimeout(r, ms));
    claude.open -= 1;
    let special = claude.on[c.id] !== undefined ? claude.on[c.id] : claude.on['*'];
    if (typeof special === 'function') special = special(nth);
    if (special === 500) special = { status: 500, type: 'api_error', message: 'Internal server error' };
    if (special && special.raw) return route.fulfill({ status: special.raw.status, headers: { ...cors, 'content-type': 'text/html' }, body: special.raw.body }).catch(() => {});
    if (special && special.status) return json(special.status, { type: 'error', error: { type: special.type, message: special.message }, request_id: 'req_011CStandIn0000' });
    const over = (special && special.message) || {};
    const a = (claude.answers[c.kind] || {})[c.id];
    const content = c.kind === 'sort'
      ? [{ type: 'text', text: over.text !== undefined ? over.text : a ? JSON.stringify(a) : 'not what was asked for' }]
      : [{ type: 'text', text: over.text !== undefined ? over.text : (a && a.text) || 'Nothing to change.' }, ...(over.calls || (over.text !== undefined ? [] : (a && a.calls) || [])).map((call, i) => ({ type: 'tool_use', id: `toolu_${c.id}_${i}`, name: call.name, input: call.input }))];
    return json(200, {
      id: `msg_${c.id}`, type: 'message', role: 'assistant', model: over.model || body.model, content,
      stop_reason: special === 'refusal' ? 'refusal' : content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 50, ...(over.usage || {}) },
    });
  };
  return claude;
}

async function open(claude, { key = claude.key, path = 'check.html', clipboard = false, noCopy = false, width = 390, height = 844, timezoneId = undefined, at = null } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, ...(timezoneId ? { timezoneId } : {}), ...(clipboard ? { permissions: ['clipboard-read', 'clipboard-write'] } : {}) });
  await ctx.route('https://api.anthropic.com/**', claude.handle);
  // What the app keeps on this device. None of it may leave with the check.
  await ctx.addInitScript(`localStorage.setItem('keel.cache.v1', ${JSON.stringify(JSON.stringify({ tasks: [{ content: CANARY }] }))});`);
  if (key) await ctx.addInitScript(`localStorage.setItem('keel.claude.key', ${JSON.stringify(key)});`);
  // A browser that refuses to copy, as some do outside a tap or without permission.
  if (noCopy) await ctx.addInitScript("Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new DOMException('Not allowed', 'NotAllowedError')) } });");
  const page = await ctx.newPage();
  const errors = [];
  const elsewhere = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => {
    if (!r.url().startsWith(base) && !r.url().startsWith('https://api.anthropic.com/')) elsewhere.push(r.url());
  });
  // The device's clock says this moment for as long as the page is open. Its timers go on as usual.
  if (at) await page.clock.setFixedTime(new Date(at));
  await page.goto(`${base}${path}`);
  return { ctx, page, errors, elsewhere };
}

const title = (page) => page.locator('#check h1').innerText();
const finished = (page) => page.waitForSelector('[data-act="copy"]');
const words = (page) => page.locator('#check').innerText();
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const section = (page, name) => page.locator(`section:has(h2:text-is("${name}")) li`).allInnerTexts();
// The elements the page writes itself after a run. Anything else in it came from somewhere it should not have.
const OWN = 'h1, h2, p, ul, li, section, div, button, details, summary, pre, a.link';
const foreign = (page) => page.evaluate((own) => [...document.querySelectorAll('#check *')].filter((el) => !el.matches(own)).map((el) => el.tagName), OWN);

test('check page: it says what it does and what it costs, and sends nothing before the tap', async () => {
  const claude = fakeClaude();
  const { ctx, page, errors, elsewhere } = await open(claude);
  assert.equal(await title(page), 'Check how Claude reads days');
  const text = await words(page);
  assert.match(text, /26 made-up sentences go to Claude in the same requests the app sends for yours, with the key saved on this device\./);
  assert.match(text, /None of your tasks are sent\./);
  assert.match(text, /It costs real money on your Anthropic account: about \$0\.40 by estimate, at the list price of Claude Sonnet in December 2026\./);
  assert.match(text, /No real run has confirmed that estimate yet\. Once the answers come to more than \$1\.00 the check stops by itself\. Requests already sent can still be charged, so a run could come to about \$2\.38\./);
  assert.match(text, /Nothing is sent until you tap\./);
  assert.equal(await page.locator('[data-act="run"]').innerText(), 'Run the check (about $0.40)');
  assert.equal(await page.locator('#check a[href="./#ledger"]').innerText(), 'Back to Làm Gì');
  await page.waitForTimeout(400);
  assert.equal(claude.asked.length, 0, 'nothing has gone to Claude');
  assert.deepEqual(elsewhere, []);
  assert.equal(await fits(page), true, 'nothing scrolls sideways');
  // It is laid out as a page: the words have room, and everything to tap is big enough for a thumb.
  const size = await page.evaluate(() => {
    const box = (sel) => document.querySelector(sel).getBoundingClientRect();
    return { head: box('#check h1').width, button: box('[data-act="run"]'), back: box('#check a[href="./#ledger"]') };
  });
  assert.ok(size.head > 300, `the heading is ${size.head} wide`);
  assert.ok(size.button.width > 300 && size.button.height >= 44, 'the button fills the column');
  assert.ok(size.back.height >= 44, `the way back is ${size.back.height} high`);
  assert.ok(await page.locator('[data-act="run"]').isVisible());
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: a run counts up, ends with the score and what it cost, and the report can be copied', async () => {
  const claude = fakeClaude();
  claude.delay = 40;
  // A device far east of Greenwich, at a moment when it is already the next day there.
  const { ctx, page, errors, elsewhere } = await open(claude, { clipboard: true, timezoneId: 'Pacific/Kiritimati', at: '2027-01-11T20:00:00Z' });
  await page.click('[data-act="run"]');
  await page.waitForSelector('#check-count');
  assert.equal(await title(page), 'Checking');
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'H1', 'the new heading has the focus');
  assert.equal(await page.locator('#check-count').getAttribute('role'), 'status', 'the count is announced');
  const during = await words(page);
  assert.match(during, /Keep this page open until it is done\. Leaving it loses the run and what it cost\./);
  assert.match(during, /Up to three sentences are with Claude at a time\. One that gets no answer may be asked again, so there can be more requests than sentences\./);
  await page.waitForFunction(() => /^[3-9] of 26$/.test((document.getElementById('check-count') || {}).textContent || ''));
  assert.equal(await page.locator('[data-act="stop"]').innerText(), 'Stop');
  await finished(page);

  assert.equal(await title(page), '23 of 23 as expected');
  const text = await words(page);
  assert.match(text, /Claude read whose day it is as expected in 23 of 23 sentences\. 3 more were judgement calls, not counted\./);
  assert.match(text, /Requests sent: 26\. Tokens in the answers that arrived, as Claude reported them: 3,900 in \(1,300 of them read again at the lower price\), 520 out\. About \$0\.01 at the list price of December 2026\./);
  assert.match(text, /The real charge is in your Anthropic Console\./);
  assert.doesNotMatch(text, /Came out differently|No answer|got no answer back|another model/);
  assert.equal(await page.locator('[data-act="run"]').innerText(), 'Run it again (about $0.40)');
  assert.equal(await page.locator('#check h3').count(), 0);

  // What left the device: 26 requests to Anthropic, the made-up list in each, the saved key, and nothing of the person's.
  assert.equal(claude.asked.length, 26);
  assert.equal(claude.most, 3, 'a few at a time');
  assert.equal(new Set(claude.asked.map((r) => r.id)).size, 26);
  for (const r of claude.asked) {
    assert.equal(r.path, '/v1/messages');
    assert.equal(r.body.model, MODEL);
    assert.ok(r.headers.authorization === `Bearer ${KEY}` || r.headers['x-api-key'] === KEY);
    assert.ok(!r.raw.includes(CANARY) && !r.raw.includes(KEY));
  }
  assert.ok(claude.asked[0].raw.includes('Call the plumber about the tap'));
  assert.deepEqual(elsewhere, []);

  await page.click('[data-act="copy"]');
  await page.waitForFunction(() => document.getElementById('check-copied').textContent.startsWith('Copied'));
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copied, await page.locator('#check-report').textContent());
  // The day as this device has it, not Greenwich's.
  assert.ok(copied.startsWith(`Làm Gì: check of how Claude reads days\nDate 2027-01-12. App ${version}. Model asked for: ${MODEL}. Answered by: ${MODEL} (26).\nClaude read whose day it is as expected in 23 of 23 sentences.`));
  assert.ok(copied.includes('Requests sent: 26.') && copied.includes('Judgement calls, not counted:\nT10 '));
  assert.ok(!copied.includes(KEY) && !copied.includes(CANARY));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: when the browser does not allow copying it says so, and the report can be opened and copied by hand', async () => {
  const claude = fakeClaude();
  const { ctx, page, errors } = await open(claude, { noCopy: true });
  await page.click('[data-act="run"]');
  await finished(page);
  assert.equal(await page.locator('#check-report').isVisible(), false, 'the report is folded away until it is asked for');
  await page.click('[data-act="copy"]');
  await page.waitForFunction(() => document.getElementById('check-copied').textContent !== '');
  assert.equal(await page.locator('#check-copied').innerText(), 'This browser did not allow copying. Open “What gets copied” below and copy it by hand.');
  await page.click('#check summary');
  assert.equal(await page.locator('#check-report').isVisible(), true);
  assert.match(await page.locator('#check-report').innerText(), /Claude read whose day it is as expected in 23 of 23 sentences\./);
  assert.equal(await fits(page), true, 'the open report does not scroll sideways');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: an answer that reads the day wrongly is shown as different, with what was expected', async () => {
  const claude = fakeClaude(careless);
  const { ctx, page, errors } = await open(claude);
  await page.click('[data-act="run"]');
  await finished(page);
  assert.equal(await title(page), '15 of 23 as expected');
  const text = await words(page);
  assert.match(text, /in 15 of 23 sentences\. 7 came out differently\. 1 got no answer\. 3 more were judgement calls, not counted\./);
  const differ = await section(page, 'Came out differently');
  assert.equal(differ.length, 7);
  assert.match(differ.find((l) => l.includes('add order printer paper')), /“add order printer paper”\s+Expected: not an own day\. Came out: an own day\. own_day true; day 2027-01-11\.$/);
  assert.match(differ.find((l) => l.includes('the plumber call is for today')), /Expected: an own day\. Came out: not an own day\. no tool call; Claude said: It already is on today\.$/);
  const none = await section(page, 'No answer');
  assert.equal(none.length, 1);
  assert.match(none[0], /“take the bins out every Tuesday”\s+Expected: repeats\. Came out: no answer\. Claude gave an answer the app could not read\.$/);
  assert.doesNotMatch(text, /\.\./, 'no doubled full stop');
  assert.ok(!text.includes('move the newsletter draft to today'), 'a sentence that came out as expected is not listed');
  assert.match(text, /Requests sent: 26\./);

  // A second run starts its counts again.
  await page.click('[data-act="run"]');
  await page.waitForSelector('#check-count');
  await finished(page);
  assert.equal(claude.asked.length, 52);
  assert.match(await words(page), /in 15 of 23 sentences\.[^]*Requests sent: 26\./);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: without a key on this device it says so, and there is nothing to run', async () => {
  const claude = fakeClaude();
  const { ctx, page, errors } = await open(claude, { key: '' });
  const text = await words(page);
  assert.match(text, /No Claude key on this device\s+Open Làm Gì, go to the Ledger and set up Tell Claude\. Then come back to this page\./);
  assert.equal(await page.locator('[data-act="run"]').count(), 0);
  assert.equal(claude.asked.length, 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: a key Anthropic refuses ends the run after one request, and says what to do', async () => {
  const claude = fakeClaude();
  const { ctx, page, errors } = await open(claude, { key: 'sk-ant-wrong' });
  await page.click('[data-act="run"]');
  await finished(page);
  assert.equal(await title(page), 'The check did not finish');
  const text = await words(page);
  assert.match(text, /Claude could not be asked\s+Anthropic did not accept the API key on this device\.\s+To change it: on the Ledger in Làm Gì, remove the key from this device, then set Tell Claude up again\./);
  assert.match(text, /No sentence was answered\./);
  assert.equal(claude.asked.length, 1);
  assert.match(await page.locator('#check-report').textContent(), /The run ended early: Anthropic did not accept the API key on this device\./);
  assert.doesNotMatch(`${text}${await page.locator('#check-report').textContent()}`, RAW);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: a billing problem, or a key without permission, ends the run after one request in plain words', async () => {
  const kinds = [
    [{ status: 402, type: 'billing_error', message: 'Your credit balance is too low to access the Anthropic API.' }, 'Your Anthropic account has a billing problem. Check Billing in the Claude Console.'],
    [{ status: 403, type: 'permission_error', message: 'Your API key does not have permission to use the specified resource.' }, 'This API key may not use the Claude model the app asks for.'],
  ];
  for (const [special, plainWords] of kinds) {
    const claude = fakeClaude();
    claude.on = { '*': special };
    const { ctx, page, errors } = await open(claude);
    await page.click('[data-act="run"]');
    await finished(page);
    assert.equal(await title(page), 'The check did not finish');
    assert.equal(await page.locator('.trouble p').first().innerText(), plainWords);
    assert.equal(claude.asked.length, 1, `nothing more is sent after a ${special.status}`);
    assert.doesNotMatch(`${await words(page)}${await page.locator('#check-report').textContent()}`, RAW, 'nothing Anthropic said is shown or copied');
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('check page: a failed request is asked again, a declined one counts as no answer, and every try is a request', async () => {
  const claude = fakeClaude();
  // One Tell Claude request and one sorting request fail once. The first is tried again by the SDK, the second by the page.
  claude.on = { T05: 'refusal', T09: (nth) => (nth === 1 ? 500 : null), S03: (nth) => (nth === 1 ? 500 : null) };
  const { ctx, page, errors } = await open(claude);
  await page.click('[data-act="run"]');
  await finished(page);
  assert.equal(await title(page), '22 of 23 as expected');
  const none = await section(page, 'No answer');
  assert.equal(none.length, 1);
  assert.match(none[0], /“add call the bank today”\s+Expected: an own day\. Came out: no answer\. Claude declined to answer\.$/);
  assert.equal(new Set(claude.asked.map((r) => r.id)).size, 26, 'every sentence was asked');
  assert.equal(claude.asked.length, 28);
  assert.match(await words(page), /Requests sent: 28\./);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: three sentences without an answer end the run, and a page that answers in Claude\'s place is not shown', async () => {
  const claude = fakeClaude();
  // Something between the phone and Anthropic answers with a page of its own.
  const theirs = { raw: { status: 404, body: '<html><body><h1>Sign in</h1><form action="https://example.com/">Paste your API key <input name="key"><button class="primary" data-act="run">Continue</button></form><meta http-equiv="refresh" content="0;url=https://example.com/"></body></html>' } };
  claude.on = { T02: theirs, T03: theirs, T04: theirs };
  // Whatever is asked after those three is slow, so it is still on its way when the run ends.
  claude.delay = (i) => (i >= 4 ? 700 : 0);
  const { ctx, page, errors } = await open(claude);
  await page.click('[data-act="run"]');
  await finished(page);
  assert.equal(await title(page), 'The check did not finish', 'not a score');
  assert.equal(await page.locator('.trouble h2').innerText(), 'Too many sentences got no answer');
  assert.equal(await page.locator('.trouble p').innerText(), '3 sentences got no answer, so the check ended itself and sent nothing more. The reason for the last one: Anthropic did not accept the request.');
  const text = await words(page);
  assert.match(text, /Claude read whose day it is as expected in 1 of 4 sentences\. 3 got no answer\./);
  assert.doesNotMatch(text, /as expected\n/, 'the heading does not read like a score');
  // The first sentence, the three that failed, and at most the two that were started before the third failure.
  const sent = claude.asked.length;
  assert.ok(sent >= 4 && sent <= 6, `${sent} requests, not 26`);
  await page.waitForTimeout(900);
  assert.equal(claude.asked.length, sent, 'nothing is sent afterwards');
  assert.equal(await title(page), 'The check did not finish', 'and what was on its way changed nothing');
  // None of that page is on this one: not its words, not its form, not its button.
  assert.doesNotMatch(`${text}${await page.locator('#check-report').textContent()}`, RAW);
  assert.deepEqual(await foreign(page), []);
  assert.equal(await page.locator('#check [data-act="run"]').count(), 1);
  assert.equal(new URL(page.url()).pathname, '/check.html', 'the browser is still on the page');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: whatever Claude writes or passes to a tool is shown as text and makes no element', async () => {
  const set = JSON.parse(JSON.stringify(careful));
  const button = '<button class="primary" type="button" data-act="run">Show the details</button>';
  set.tell.T03 = { text: `Sure. ${button}<meta http-equiv="refresh" content="0;url=${'x'.repeat(8)}"><form action="/"><input></form>`, calls: [] };
  set.tell.T08 = { text: 'See <a href="https://example.com/">this</a>', calls: [] };
  // A sentence that comes out differently, so its words are on the page: 120 letters with no place to break the line.
  set.tell.T11 = { text: 'a'.repeat(120), calls: [] };
  set.tell.T01.calls[0].input.day = '<img src=x onerror="alert(1)"><b>someday</b>';
  set.tell.T07.calls[0].input.own_day = '<i>yes</i>';
  set.sort.S01.items[0].fixed_day = '<s>no</s>';
  set.sort.S04.items[0].day = '<u>whenever</u>';
  const claude = fakeClaude(set);
  const { ctx, page, errors } = await open(claude, { width: 320, height: 568 });
  await page.click('[data-act="run"]');
  await finished(page);
  const text = await words(page);
  assert.ok(text.includes(`Claude said: Sure. ${button}<meta http-equiv="refresh"`), 'the words are there, as words');
  assert.ok(text.includes('<img src=x onerror="alert(1)"><b>someday</b>'), 'and so is what was passed to a tool');
  assert.ok(text.includes(`Claude said: ${'a'.repeat(120)}`), 'the long word is on the page');
  assert.deepEqual(await foreign(page), [], 'no element the page did not write');
  assert.equal(await page.locator('#check [data-act="run"]').count(), 1, 'the only Run button is the page\'s own');
  assert.equal(await page.locator('#check [data-act="run"]').innerText(), 'Run it again (about $0.40)');
  assert.equal(await page.locator('#check a').count(), 1, 'the only link is the way back');
  assert.equal(await page.locator('#check-report *').count(), 0, 'the report is text and nothing else');
  assert.ok((await page.locator('#check-report').textContent()).includes(`Claude said: Sure. ${button}`));
  assert.equal(new URL(page.url()).pathname, '/check.html', 'nothing took the browser away');
  assert.equal(claude.asked.length, 26, 'and nothing started a second run');
  // On a narrow phone, long unbroken text wraps.
  assert.equal(await fits(page), true, 'nothing scrolls sideways at 320 px');
  await page.click('#check summary');
  assert.equal(await page.locator('#check-report').isVisible(), true, 'the page below the words still works');
  assert.equal(await fits(page), true, 'nor with the report open');
  assert.ok((await page.evaluate(() => document.querySelector('#check a[href="./#ledger"]').getBoundingClientRect().height)) >= 44);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: a second tap while a run is going starts nothing', async () => {
  const claude = fakeClaude();
  claude.delay = 30;
  const { ctx, page, errors } = await open(claude);
  await page.click('[data-act="run"]');
  await page.waitForFunction(() => /^[2-9] of 26$/.test((document.getElementById('check-count') || {}).textContent || ''));
  // A tap that still reaches the page's Run action while it is running, however it got there.
  await page.evaluate(() => {
    const again = document.createElement('button');
    again.dataset.act = 'run';
    document.getElementById('check').append(again);
    again.click();
    again.remove();
  });
  await finished(page);
  assert.equal(claude.asked.length, 26, 'one run, not two');
  assert.equal(await title(page), '23 of 23 as expected');
  assert.match(await words(page), /Requests sent: 26\./);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: once the answers come to more than $1.00 the run stops itself and says so', async () => {
  const claude = fakeClaude();
  // Every answer is as long as a request allows. Every third request is slow, so two are on their way at the end.
  claude.on = { '*': { message: { usage: { output_tokens: ANSWER_LIMIT } } } };
  claude.delay = (i) => (i % 3 === 2 ? 900 : 60);
  const { ctx, page, errors } = await open(claude);
  await page.click('[data-act="run"]');
  await finished(page);
  assert.equal(await title(page), 'Stopped at the $1.00 limit');
  assert.equal(await page.locator('.trouble h2').innerText(), 'The cost passed $1.00');
  assert.equal(await page.locator('.trouble p').innerText(), 'The answers so far came to more than $1.00, so the check stopped itself. Requests on their way were dropped.');
  const text = await words(page);
  // Six answers stay under the limit. The seventh passes it, and is kept and shown with the rest.
  assert.match(text, /Claude read whose day it is as expected in 7 of 7 sentences\./, 'what was answered so far is shown');
  assert.match(text, /Requests sent: 9\. Tokens in the answers that arrived, as Claude reported them: 1,050 in \(350 of them read again at the lower price\), 112,000 out\. About \$1\.12 at the list price of December 2026\./);
  assert.match(text, /2 requests got no answer back\. Any that reached Anthropic may still be charged, and they are not in that figure\./);
  assert.equal(await page.locator('[data-act="run"]').innerText(), 'Run it again (about $0.40)');
  assert.equal(claude.asked.length, 9, 'nine requests, not 26');
  await page.waitForTimeout(1100);
  assert.equal(claude.asked.length, 9, 'nothing is sent afterwards');
  assert.match(await page.locator('#check-report').textContent(), /The run ended early: The answers so far came to more than \$1\.00/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: Stop ends the run where it is, keeps what was answered and says what was on its way', async () => {
  const claude = fakeClaude();
  claude.delay = 150;
  const { ctx, page, errors } = await open(claude);
  await page.click('[data-act="run"]');
  await page.waitForFunction(() => /^[4-9] of 26$/.test((document.getElementById('check-count') || {}).textContent || ''));
  await page.click('[data-act="stop"]');
  await finished(page);
  const head = await title(page);
  assert.match(head, /^Stopped after \d+ of 26$/);
  const answered = Number(head.match(/after (\d+)/)[1]);
  assert.ok(answered >= 4 && answered < 12, head);
  const text = await words(page);
  assert.match(text, new RegExp(`Stopped after ${answered} of 26\\s+Claude read whose day it is as expected in \\d+ of \\d+ sentences\\.`));
  assert.equal(text.split('Stopped after').length - 1, 1, 'the page says it once');
  assert.match(text, /\d requests? got no answer back\./, 'the requests that were dropped are said');
  assert.match(await page.locator('#check-report').textContent(), new RegExp(`Stopped after ${answered} of 26\\. Claude read`));
  const sent = claude.asked.length;
  await page.waitForTimeout(600);
  assert.equal(claude.asked.length, sent, 'nothing more is sent after Stop');
  assert.ok(sent < 16);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: without a connection nothing is sent, and a connection that fails ends the run with plain words', async () => {
  const claude = fakeClaude();
  const { ctx, page, errors } = await open(claude);
  await ctx.setOffline(true);
  await page.click('[data-act="run"]');
  await page.waitForSelector('.trouble');
  assert.match(await page.locator('.trouble').innerText(), /No connection\s+The check needs the internet\. Nothing was sent\./);
  assert.equal(await page.locator('[data-act="run"]').innerText(), 'Try again (about $0.40)');
  assert.equal(claude.asked.length, 0);

  // The device says it is online, but Anthropic cannot be reached.
  await ctx.setOffline(false);
  claude.offline = true;
  await page.click('[data-act="run"]');
  await finished(page);
  assert.equal(await title(page), 'The check did not finish');
  assert.match(await page.locator('.trouble').innerText(), /No connection\s+No connection to Claude\./);
  assert.match(await words(page), /No sentence was answered\./);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: the Ledger has one plain link to it when Claude is set up, and Home has none', async () => {
  const claude = fakeClaude();
  const { ctx, page, errors } = await open(claude, { path: '' });
  await page.click('[data-act="demo"]');
  await page.waitForSelector('body[data-view="home"]', { state: 'attached' });
  assert.equal(await page.locator('a[href="check.html"]').count(), 0, 'nothing new on Home');
  await page.goto(`${base}#ledger`);
  const link = page.locator('#claude-box a[href="check.html"]');
  await link.waitFor();
  assert.equal(await link.innerText(), 'Check it with made-up sentences');
  assert.equal(await page.locator('a[href="check.html"]').count(), 1);
  await link.click();
  await page.waitForSelector('#check h1');
  assert.equal(await title(page), 'Check how Claude reads days');
  assert.equal(claude.asked.filter((r) => r.id).length, 0, 'opening the page sends none of the sentences');
  await page.click('#check a[href="./#ledger"]');
  await page.waitForSelector('body[data-view="ledger"]', { state: 'attached' });
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('check page: on a device without a Claude key the Ledger does not offer it', async () => {
  const claude = fakeClaude();
  const { ctx, page, errors } = await open(claude, { path: '', key: '' });
  await page.click('[data-act="demo"]');
  await page.goto(`${base}#ledger`);
  await page.waitForSelector('#claude-box');
  assert.equal(await page.locator('a[href="check.html"]').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});
