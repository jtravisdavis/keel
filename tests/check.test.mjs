// Rules for the check page: what its 26 made-up sentences come to, what a run sends, how it ends, and what the
// page puts on the screen. The requests go through the real SDK and the app's own assistant; only the network is
// a stand-in.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import Anthropic from '../js/vendor/anthropic-sdk.js';
import { MODEL, INSTRUCTIONS, TOOLS, describeTasks, createAssistant } from '../js/assistant.js';
import { SORT_SCHEMA, sortRequest } from '../js/triage.js';
import { TODAY, VIEW, rows, TASKS, TELL, SORT } from '../js/check-cases.js';
import {
  CASES, PRICE, LIMIT, ANSWER_LIMIT, AT_ONCE, GIVE_UP, LOST_MOST, SORT_RETRY, WAIT_MOST,
  scoreAnswers, tally, headline, plain, detail, estimate, mostForOne, pastLimit, mostForRun, money, cost, lost, tap, runCheck,
  tokensLine, costLines, reportText, esc, readyView, runningView, finishedView,
} from '../js/check-run.js';
import { careful, careless, sentenceOf } from './check-answers.mjs';

const KEY = 'sk-ant-test-key';
const memory = (seed = {}) => {
  const m = new Map(Object.entries(seed));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_011CStandIn0000', ...headers } });
const USE = { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 50 };
// An answer as long as a request allows.
const LONG = { output_tokens: ANSWER_LIMIT };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// What Anthropic and the browser say when something fails. None of it may reach the page or the report.
const RAW = /req_|request_id|permission_error|not_found_error|Unexpected|Unterminated|JSON|Cannot read|undefined\)|<html|Paste your API key/;

/**
 * A stand-in for api.anthropic.com that answers each sentence from a set of written answers.
 * on[id](nth) or on['*'](nth, c) may change one answer: 'offline', 'timeout', 'refusal', { status, type, message, headers },
 * { raw: { status, body } }, { message: { text, calls, usage, model, stop_reason } }, each with an optional wait.
 */
function standIn(answers, { wait = 0, on = {} } = {}) {
  const net = { calls: [], open: 0, most: 0, alone: [], aborted: 0, abortedIds: [] };
  net.fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    const c = CASES.find((x) => x.say === sentenceOf(body));
    const nth = net.calls.filter((x) => x.id === c.id).length + 1;
    const index = net.calls.length;
    net.calls.push({ url: String(url), headers: new Headers(init.headers), body, id: c.id });
    net.alone.push(net.open === 0);
    net.open += 1;
    net.most = Math.max(net.most, net.open);
    try {
      const special = on[c.id] ? on[c.id](nth) : on['*'] ? on['*'](nth, c) : null;
      const ms = special && special.wait !== undefined ? special.wait : typeof wait === 'function' ? wait(index) : wait;
      if (ms) {
        await new Promise((done, stop) => {
          const dropped = () => { clearTimeout(t); net.aborted += 1; net.abortedIds.push(c.id); stop(new DOMException('Aborted', 'AbortError')); };
          // Only a request that is still on its way can be dropped.
          const t = setTimeout(() => { if (init.signal) init.signal.removeEventListener('abort', dropped); done(); }, ms);
          if (init.signal) init.signal.addEventListener('abort', dropped, { once: true });
        });
      }
      if (special === 'offline') throw new TypeError('fetch failed');
      // What the SDK's own clock does to a request that takes too long.
      if (special === 'timeout') throw new DOMException('This operation was aborted', 'AbortError');
      if (special && special.raw) return new Response(special.raw.body, { status: special.raw.status, headers: { 'content-type': 'text/html' } });
      if (special && special.status) return json({ type: 'error', error: { type: special.type, message: special.message }, request_id: 'req_011CStandIn0000' }, special.status, special.headers);
      const over = (special && special.message) || {};
      const a = (answers[c.kind] || {})[c.id];
      const content = c.kind === 'sort'
        ? [{ type: 'text', text: over.text !== undefined ? over.text : a ? JSON.stringify(a) : 'not what was asked for' }]
        : [{ type: 'text', text: over.text !== undefined ? over.text : (a && a.text) || 'Nothing to change.' }, ...(over.calls || (over.text !== undefined ? [] : (a && a.calls) || [])).map((call, i) => ({ type: 'tool_use', id: `toolu_${c.id}_${i}`, name: call.name, input: call.input }))];
      const stop = over.stop_reason || (special === 'refusal' ? 'refusal' : content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn');
      return json({ id: `msg_${c.id}`, type: 'message', role: 'assistant', model: over.model || MODEL, content, stop_reason: stop, stop_sequence: null, usage: { ...USE, ...(over.usage || {}) } });
    } finally {
      net.open -= 1;
    }
  };
  return net;
}

function make(answers, { key = KEY, retries = 0, waitMost = undefined, ...more } = {}) {
  const net = standIn(answers, more);
  const meter = tap(net.fetch, waitMost === undefined ? undefined : { waitMost });
  const assistant = createAssistant({ loadSdk: async () => Anthropic, storage: memory(key ? { 'keel.claude.key': key } : {}), fetch: meter.fetch, maxRetries: retries });
  // The waits before a sorting sentence is asked again are a few milliseconds here.
  return { net, meter, assistant, run: (o = {}) => runCheck({ assistant, meter, waits: [5, 10], ...o }) };
}

const ids = (list) => list.map((r) => r.c.id);
const byId = (out) => Object.fromEntries(out.results.map((r) => [r.c.id, r]));
const all = (special) => ({ '*': () => special });
const asked = (t, id) => t.net.calls.filter((c) => c.id === id).length;

test('the made-up list: 26 sentences, each with its own id, about tasks that are on the list', () => {
  assert.equal(TELL.length, 14);
  assert.equal(SORT.length, 12);
  assert.equal(new Set(CASES.map((c) => c.id)).size, 26);
  assert.equal(new Set(CASES.map((c) => c.say)).size, 26, 'the stand-ins tell the requests apart by their sentence');
  for (const c of TELL) assert.ok(c.target === null || TASKS.some((t) => t.id === c.target), c.id);
  for (const c of CASES) assert.ok([true, false, 'repeat'].includes(c.expect), c.id);
  assert.equal(CASES.filter((c) => c.gray).length, 3);
  assert.equal(rows().size, TASKS.length);
});

test('careful answers come out as expected in 23 of 23, with 3 judgement calls shown and not counted', () => {
  const results = scoreAnswers(careful);
  const t = tally(results);
  assert.deepEqual([t.answered, t.counted, t.ok, t.different.length, t.unanswered.length, t.calls.length], [26, 23, 23, 0, 0, 3]);
  assert.deepEqual(ids(t.calls), ['T10', 'S05', 'S09']);
  assert.equal(headline(results), 'Claude read whose day it is as expected in 23 of 23 sentences. 3 more were judgement calls, not counted.');
  const by = Object.fromEntries(results.map((r) => [r.c.id, r]));
  assert.deepEqual([by.T01.got, by.T01.said], [true, 'own_day true']);
  assert.deepEqual([by.T07.got, by.T07.said], [false, 'own_day false']);
  assert.equal(by.T13.got, 'repeat');
  assert.equal(by.T14.got, false, 'a new time alone does not make the day theirs in the sheet');
  assert.deepEqual([by.S02.got, by.S02.said], [true, 'fixed_day false'], 'a day typed at the end of the line is kept by the app');
  assert.ok(by.S02.notes.includes('kept by the app: the day was typed'));
  assert.equal(by.S12.got, 'repeat');
});

test('the old mistakes show: 15 of 23, each one named, and a missing answer is no answer', () => {
  const results = scoreAnswers(careless);
  const t = tally(results);
  assert.deepEqual([t.counted, t.ok], [23, 15]);
  assert.deepEqual(ids(t.different), ['T01', 'T03', 'T07', 'T09', 'S01', 'S02', 'S06']);
  assert.deepEqual(ids(t.unanswered), ['S12']);
  const by = Object.fromEntries(results.map((r) => [r.c.id, r]));
  assert.deepEqual([by.T07.got, by.T07.said], [true, 'own_day true'], 'a day Claude chose, reported as theirs');
  assert.deepEqual(by.T03.notes, ['no tool call']);
  assert.equal(headline(results), 'Claude read whose day it is as expected in 15 of 23 sentences. 7 came out differently. 1 got no answer. 3 more were judgement calls, not counted.');
  assert.equal(headline(results.slice(0, 9), { stopped: true }), 'Stopped after 9 of 26. Claude read whose day it is as expected in 5 of 9 sentences. 4 came out differently.');
  assert.deepEqual([true, false, 'repeat', 'no repeat', 'no answer'].map(plain), ['an own day', 'not an own day', 'repeats', 'does not repeat', 'no answer']);
  assert.equal(scoreAnswers({}).every((r) => r.got === 'no answer' && !r.same), true);
});

test('when nothing was read the line does not read like a score, and what came with an answer ends in one full stop', () => {
  const none = scoreAnswers({});
  assert.equal(headline(none.slice(0, 3)), 'None of the 3 sentences asked got an answer.');
  assert.equal(headline(none.slice(0, 1)), 'The 1 sentence asked got no answer.');
  assert.equal(headline(none.slice(0, 3), { stopped: true }), 'Stopped after 3 of 26. None of the 3 sentences asked got an answer.');
  const r = (said, ...notes) => detail({ said, notes });
  assert.equal(r('', 'no tool call', 'Claude said: It already is on today.'), 'no tool call; Claude said: It already is on today.');
  assert.equal(r('own_day true', 'day 2027-01-11'), 'own_day true; day 2027-01-11.');
  assert.equal(r('', 'the app left it out: "someday" is not a day.', '2 tool calls'), 'the app left it out: "someday" is not a day; 2 tool calls.');
  assert.equal(r('', 'Claude said: Which flights do you mean?'), 'Claude said: Which flights do you mean?');
  assert.equal(r('', 'Claude said: and so on…'), 'Claude said: and so on…');
  assert.equal(r(''), '');
});

test('a run sends exactly what the app sends: its instructions, its tools, its settings, one sentence each', async () => {
  const t = make(careful);
  const out = await t.run();
  assert.equal(out.problem, null);
  assert.equal(out.stopped, false);
  assert.deepEqual(ids(out.results), CASES.map((c) => c.id), 'the results come in the order of the list');
  assert.equal(out.results.filter((r) => !r.c.gray).every((r) => r.same), true);
  assert.equal(t.net.calls.length, 26, 'one request for each sentence when nothing goes wrong');

  const listing = describeTasks(rows(), VIEW);
  const body = (id) => t.net.calls.find((c) => c.id === id).body;
  for (const c of TELL) {
    assert.deepEqual(body(c.id), {
      model: MODEL,
      max_tokens: ANSWER_LIMIT,
      output_config: { effort: 'low' },
      system: [{ type: 'text', text: INSTRUCTIONS }, { type: 'text', text: listing.text, cache_control: { type: 'ephemeral' } }, { type: 'text', text: listing.now }],
      tools: TOOLS,
      messages: [{ role: 'user', content: [{ type: 'text', text: c.say }] }],
      fallbacks: 'default',
    }, c.id);
  }
  for (const c of SORT) {
    const { system, text } = sortRequest({ said: c.say, via: 'typed', taskId: 'the-new-thought' }, { rows: rows(), lessons: [], ...VIEW });
    assert.deepEqual(body(c.id), {
      model: MODEL,
      max_tokens: ANSWER_LIMIT,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SORT_SCHEMA } },
      system,
      messages: [{ role: 'user', content: text }],
      fallbacks: 'default',
    }, c.id);
    assert.equal(text, `They typed:\n${c.say}`);
  }
  assert.equal(ANSWER_LIMIT, 16000, 'what every request allows for its answer');
  for (const call of t.net.calls) {
    assert.match(call.url, /^https:\/\/api\.anthropic\.com\/v1\/messages/);
    assert.ok([call.headers.get('x-api-key'), call.headers.get('authorization')].some((h) => h && h.includes(KEY)), 'the key saved on the device goes with it');
  }
  assert.ok(body('T01').system[1].text.includes('Call the plumber about the tap'), 'the made-up list is what Claude sees');
  assert.equal(TODAY, '2027-01-11');
});

test('a run asks the first of each kind alone, then at most three at a time', async () => {
  const t = make(careful, { wait: 15 });
  const seen = [];
  await t.run({ onProgress: (done, total) => seen.push([done, total]) });
  assert.equal(AT_ONCE, 3);
  assert.equal(t.net.most, 3);
  const order = t.net.calls.map((c) => c.id);
  assert.equal(order[0], 'T01');
  assert.equal(t.net.alone[0], true);
  const firstSort = order.indexOf('S01');
  assert.equal(firstSort, 14, 'sorting starts when Tell Claude is through');
  assert.equal(t.net.alone[firstSort], true);
  assert.equal(t.net.alone[1] && !t.net.alone[2], true, 'after the first, the next ones go together');
  assert.deepEqual(seen, Array.from({ length: 26 }, (_, i) => [i + 1, 26]));
});

test('the tokens are the ones Claude reported, and what each tool call was given is kept', async () => {
  const t = make(careful);
  const out = await t.run();
  assert.deepEqual([t.meter.seen.requests, t.meter.seen.arrived, lost(t.meter.seen)], [26, 26, 0]);
  assert.deepEqual(t.meter.seen.usage, { input_tokens: 2600, output_tokens: 520, cache_creation_input_tokens: 780, cache_read_input_tokens: 1300 });
  assert.deepEqual([...t.meter.seen.models], [[MODEL, 26]]);
  assert.equal(out.results.find((r) => r.c.id === 'T05').said, 'own_day true');
  assert.equal(cost(t.meter.seen.usage), (2600 * PRICE.input + 520 * PRICE.output + 780 * PRICE.cacheWrite + 1300 * PRICE.cacheRead) / 1e6);
  assert.equal(tokensLine(t.meter.seen), `Tokens in the answers that arrived, as Claude reported them: 4,680 in (1,300 of them read again at the lower price), 520 out. About $0.01 at the list price of ${PRICE.asOf}.`);
  assert.deepEqual(costLines(t.meter.seen), [`Requests sent: 26. ${tokensLine(t.meter.seen)}`, 'The real charge is in your Anthropic Console.']);
  t.meter.reset();
  assert.deepEqual([t.meter.seen.requests, t.meter.seen.arrived, t.meter.seen.usage.input_tokens, t.meter.seen.inputs.size, t.meter.seen.models.size], [0, 0, 0, 0, 0]);
  assert.deepEqual(costLines(t.meter.seen), ['Nothing was sent.']);
  assert.match(tokensLine(t.meter.seen), /: 0 in, 0 out\. About \$0\.00 at the list price/);
  // One small answer costs less than half a cent. That is not shown as nothing.
  const small = tap(async () => json({ type: 'message', model: MODEL, usage: { input_tokens: 420, output_tokens: 310, cache_read_input_tokens: 3400 } }));
  await small.fetch('https://api.anthropic.com/v1/messages', {});
  assert.ok(cost(small.seen.usage) > 0.004 && cost(small.seen.usage) < 0.005);
  assert.match(tokensLine(small.seen), /, 310 out\. Less than \$0\.01 at the list price of December 2026\.$/);
});

test('a request that fails, or that Claude declines, counts as no answer in plain words, and the rest go on', async () => {
  const t = make(careful, {
    on: {
      T05: () => 'refusal',
      T09: () => 'offline',
    },
  });
  const out = await t.run();
  assert.equal(out.problem, null);
  assert.equal(out.results.length, 26);
  const tl = tally(out.results);
  assert.deepEqual(ids(tl.unanswered), ['T05', 'T09']);
  assert.deepEqual([tl.counted, tl.ok, tl.different.length], [23, 21, 0]);
  const by = byId(out);
  assert.deepEqual(by.T05.notes, ['Claude declined to answer.']);
  assert.deepEqual(by.T09.notes, ['No connection to Claude.'], 'a connection lost in the middle is one missing answer, not the end');
  assert.equal(headline(out.results), 'Claude read whose day it is as expected in 21 of 23 sentences. 2 got no answer. 3 more were judgement calls, not counted.');
  // The request that got nothing back is said, and is not in the cost.
  assert.deepEqual([t.meter.seen.requests, t.meter.seen.arrived, lost(t.meter.seen)], [26, 25, 1]);
  assert.equal(costLines(t.meter.seen)[1], '1 request got no answer back. If it reached Anthropic it may still be charged, and it is not in that figure.');
});

test('an answer the app cannot use is told as it is: a change left out, a change to the list, nothing to read', () => {
  const set = JSON.parse(JSON.stringify(careful));
  set.tell.T01.calls[0].input.day = 'someday';
  set.tell.T02.calls[0].input.task = 'T99';
  set.sort.S01.items[0].change = true;
  set.sort.S03 = { items: [], question: null, lesson: null };
  set.sort.S07.items.push({ ...set.sort.S07.items[0], title: 'Buy a boat' });
  const by = Object.fromEntries(scoreAnswers(set).map((r) => [r.c.id, r]));
  assert.deepEqual([by.T01.got, by.T01.same, by.T01.notes], [false, false, ['the app left it out: "someday" is not a day.']]);
  assert.deepEqual([by.T02.got, by.T02.notes], [false, ['no change to this task']]);
  assert.deepEqual([by.S01.got, by.S01.same], ['read as a change to the list', false]);
  assert.deepEqual([by.S03.got, by.S03.same], ['nothing the app could read', false]);
  assert.deepEqual([by.S07.same, by.S07.notes], [true, ['thought, day 2027-02-08', '2 things']]);
});

test('a question from Claude in place of a change is kept with its words, cut to 140 characters', async () => {
  const set = JSON.parse(JSON.stringify(careful));
  set.tell.T08 = { text: 'Which flights do you mean?', calls: [] };
  const long = 'Sure, I can do that. '.repeat(20);
  set.tell.T03 = { text: long, calls: [] };
  const out = await make(set).run();
  const by = byId(out);
  assert.deepEqual([by.T08.got, by.T08.same], [false, true]);
  assert.deepEqual(by.T08.notes, ['no tool call', 'Claude said: Which flights do you mean?']);
  assert.equal(by.T03.notes[1], `Claude said: ${long.slice(0, 139)}…`);
  assert.equal(by.T03.notes[1].length, 'Claude said: '.length + 140);
});

test('no key, a key Anthropic refuses, a billing problem or a key without permission ends the run at once and says why', async () => {
  const none = make(careful, { key: '' });
  const a = await none.run();
  assert.deepEqual([a.results.length, a.problem.code, none.net.calls.length], [0, 'nokey', 0]);
  assert.equal(a.problem.message, 'There is no Claude API key on this device.');

  const ends = [
    [401, 'authentication_error', 'invalid x-api-key', 'auth', 'Anthropic did not accept the API key on this device.'],
    [402, 'billing_error', 'Your credit balance is too low', 'billing', 'Your Anthropic account has a billing problem. Check Billing in the Claude Console.'],
    [403, 'permission_error', 'Your API key does not have permission to use the specified resource', 'permission', 'This API key may not use the Claude model the app asks for.'],
  ];
  for (const [status, type, message, code, words] of ends) {
    const t = make(careful, { on: all({ status, type, message }) });
    const b = await t.run();
    assert.deepEqual([b.results.length, b.problem.code, b.stopped], [0, code, false], String(status));
    assert.equal(b.problem.message, words);
    assert.equal(t.net.calls.length, 1, `nothing more is sent after a ${status}`);
    assert.doesNotMatch(reportText({ ...b, seen: t.meter.seen }), RAW);
  }
});

test('no connection before anything was answered ends the run; the person is not kept waiting for 26 failures', async () => {
  const t = make(careful, { on: all('offline') });
  const out = await t.run();
  assert.deepEqual([out.results.length, out.problem.code, out.problem.message], [0, 'offline', 'No connection to Claude.']);
  assert.equal(t.net.calls.length, 1);
});

test('a run that ends early drops the requests on their way', async () => {
  // The first answer comes. Then one sentence is refused for its key while two others are still on their way.
  const t = make(careful, { on: { T02: () => ({ wait: 400 }), T03: () => ({ wait: 30, status: 401, type: 'authentication_error', message: 'invalid x-api-key' }), T04: () => ({ wait: 400 }) } });
  const began = Date.now();
  const out = await t.run();
  assert.equal(out.problem.code, 'auth');
  assert.deepEqual(ids(out.results), ['T01']);
  assert.deepEqual(t.net.abortedIds.sort(), ['T02', 'T04'], 'the two on their way were dropped, not waited for');
  assert.ok(Date.now() - began < 300, 'the run did not wait for them');
  await sleep(450);
  assert.equal(t.net.calls.length, 4, 'and nothing was sent afterwards');
});

test('Stop ends the run where it is: what was answered is kept, requests on their way are dropped, nothing more is sent', async () => {
  // Every third request is slow, so two are still on their way when the fifth answer comes.
  const t = make(careful, { wait: (i) => (i % 3 === 2 ? 400 : 30) });
  const stop = new AbortController();
  const out = await t.run({ signal: stop.signal, onProgress: (done) => { if (done === 5) stop.abort(); } });
  assert.equal(out.stopped, true);
  assert.equal(out.problem, null);
  assert.equal(out.results.length, 5);
  assert.equal(t.net.aborted, 2, 'the two on their way were dropped, not waited for');
  assert.equal(t.net.calls.length, 7);
  await sleep(120);
  assert.equal(t.net.calls.length, 7);
  assert.match(headline(out.results, out), /^Stopped after \d of 26\. Claude read whose day it is as expected in \d of \d sentences\./);
  // The two dropped requests are said, and are not in the cost.
  assert.deepEqual([t.meter.seen.requests, t.meter.seen.arrived, lost(t.meter.seen)], [7, 5, 2]);
  assert.equal(costLines(t.meter.seen)[1], '2 requests got no answer back. Any that reached Anthropic may still be charged, and they are not in that figure.');
});

test('Stop reaches the sorting requests too', async () => {
  const t = make(careful, { wait: (i) => (i >= 14 ? 300 : 0) });
  const stop = new AbortController();
  const began = Date.now();
  const out = await t.run({ signal: stop.signal, onProgress: (done) => { if (done === 15) setTimeout(() => stop.abort(), 40); } });
  assert.equal(out.stopped, true);
  assert.equal(out.results.length, 15, 'the 14 Tell Claude sentences and the first sorting one');
  assert.deepEqual(t.net.abortedIds.sort(), ['S02', 'S03', 'S04'], 'the sorting requests on their way were dropped');
  assert.ok(Date.now() - began < 600, 'the run did not wait for them');
  assert.equal(t.net.calls.length, 18);
});

test('a run that has ended starts no new sentence, even with an assistant that would not stop by itself', async () => {
  // This assistant pays no attention to Stop, so only the run itself can hold the next sentence back.
  const began = [];
  const slow = async (id, value) => {
    began.push(id);
    await sleep(20);
    return value;
  };
  const assistant = {
    start: () => ({ send: (words) => slow(words, { kind: 'reply', say: 'Nothing to change.' }) }),
    answer: ({ text }) => slow(text, careful.sort.S01),
  };
  const stop = new AbortController();
  let atStop = -1;
  const out = await runCheck({ assistant, meter: tap(async () => json({})), signal: stop.signal, onProgress: (done) => { if (done === 4 && atStop < 0) { atStop = began.length; stop.abort(); } } });
  assert.equal(out.stopped, true);
  assert.ok(atStop >= 4 && atStop <= 6, `${atStop} sentences had begun at Stop`);
  assert.equal(began.length, atStop, 'no sentence was begun after Stop');
});

test('a sorting sentence is asked again the way the app\'s sorter does it, and the tries are counted as requests', async () => {
  const busy = { status: 529, type: 'overloaded_error', message: 'Overloaded' };
  const t = make(careful, {
    on: {
      S03: (nth) => (nth < 3 ? busy : null), // passes on the third try
      S04: () => busy, // never passes
      S05: () => 'timeout', // slow: two tries in all, as in the app
      S08: (nth) => (nth === 1 ? { status: 429, type: 'rate_limit_error', message: 'Too many requests' } : null),
      S10: (nth) => (nth === 1 ? 'offline' : null),
    },
  });
  const out = await t.run();
  assert.equal(out.problem, null);
  assert.deepEqual([asked(t, 'S03'), asked(t, 'S04'), asked(t, 'S05'), asked(t, 'S08'), asked(t, 'S10')], [3, 3, 2, 2, 2]);
  const by = byId(out);
  assert.equal(by.S03.same && by.S08.same && by.S10.same, true, 'a problem that passes leaves no hole');
  assert.deepEqual([by.S04.got, by.S04.notes], ['no answer', ['Claude was busy.']]);
  assert.deepEqual([by.S05.got, by.S05.notes], ['no answer', ['Claude took too long to answer.']]);
  assert.equal(t.net.calls.length, 26 + 2 + 2 + 1 + 1 + 1);
  assert.equal(t.meter.seen.requests, 33, 'every try is a request sent');
  assert.match(costLines(t.meter.seen)[0], /^Requests sent: 33\. /);
  assert.equal(lost(t.meter.seen), 3, 'two that took too long and one that found no connection');
});

test('an answer Claude could not give is not asked again, as in the app', async () => {
  const t = make(careful, {
    on: {
      S06: () => 'refusal',
      S07: () => ({ status: 404, type: 'not_found_error', message: 'model: claude-sonnet-5-6' }),
    },
  });
  const out = await t.run();
  assert.deepEqual([asked(t, 'S06'), asked(t, 'S07')], [1, 1]);
  const by = byId(out);
  assert.deepEqual(by.S06.notes, ['Claude declined to answer.']);
  assert.deepEqual(by.S07.notes, ['Anthropic did not accept the request.']);
  assert.equal(out.problem, null);
});

test('the rule for asking again is the one in the app\'s sorter', async () => {
  // The check cannot import the sorter's rule without the sorter, so it mirrors it. If these lines change in
  // triage.js, change SORT_RETRY in check-run.js with them.
  const triage = await readFile(new URL('../js/triage.js', import.meta.url), 'utf8');
  assert.ok(triage.includes(`if ([${SORT_RETRY.passing.map((c) => `'${c}'`).join(', ')}].includes(err.code)) {\n      retry = setTimeout(`), 'the problems that may pass');
  assert.ok(triage.includes(`if ([${SORT_RETRY.twice.map((c) => `'${c}'`).join(', ')}].includes(err.code)) {\n      entry.tries = (entry.tries || 0) + 1;\n      if (entry.tries >= 2) {`), 'two tries in all for a slow or unexplained failure');
  assert.ok(triage.includes(`retryDelays = [${SORT_RETRY.waits.join(', ')}, `), 'the first two waits');
  assert.ok(triage.includes("if (['shape', 'refused', 'cutoff', 'request'].includes(err.code)) {\n        entry.state = 'kept';"), 'what is not asked again');
  assert.deepEqual([SORT_RETRY.waits, SORT_RETRY.tries], [[3000, 15000], 3]);
});

test('Stop during the wait before a sorting sentence is asked again ends the run at once', async () => {
  const t = make(careful, { on: { S01: () => ({ status: 529, type: 'overloaded_error', message: 'Overloaded' }) } });
  const stop = new AbortController();
  const began = Date.now();
  const watch = setInterval(() => { if (asked(t, 'S01') === 1) stop.abort(); }, 5);
  const out = await t.run({ signal: stop.signal, waits: [5000, 5000] });
  clearInterval(watch);
  assert.equal(out.stopped, true);
  assert.ok(Date.now() - began < 1000, 'the wait was not sat out');
  assert.equal(asked(t, 'S01'), 1);
  assert.equal(out.results.length, 14);
});

test('the SDK\'s own second tries for Tell Claude are counted as requests', async () => {
  const t = make(careful, { retries: 2, on: { T02: (nth) => (nth === 1 ? { status: 529, type: 'overloaded_error', message: 'Overloaded' } : null) } });
  const out = await t.run();
  assert.equal(byId(out).T02.same, true);
  assert.deepEqual([t.net.calls.length, t.meter.seen.requests, lost(t.meter.seen)], [27, 27, 0]);
});

test('a wait the API asks for before a second try is followed up to a minute, and a longer one is cut to that', async () => {
  assert.equal(WAIT_MOST, 60);
  // What the SDK gets to see of an answer that asks for a wait.
  const seen = async (headers, o) => {
    const meter = tap(async () => json({ type: 'error', error: { type: 'rate_limit_error', message: 'Slow down' } }, 429, headers), o);
    const res = await meter.fetch('https://api.anthropic.com/v1/messages', {});
    return [res.status, res.headers.get('retry-after'), res.headers.get('retry-after-ms'), (await res.json()).error.type];
  };
  assert.deepEqual(await seen({ 'retry-after': '3600' }), [429, '60', null, 'rate_limit_error'], 'an hour is cut to a minute');
  assert.deepEqual(await seen({ 'retry-after': '20' }), [429, '20', null, 'rate_limit_error'], 'a wait under a minute is left as it is');
  assert.deepEqual(await seen({ 'retry-after': '60' }), [429, '60', null, 'rate_limit_error']);
  assert.deepEqual(await seen({ 'retry-after-ms': '7200000', 'retry-after': '7200' }), [429, '60', '60000', 'rate_limit_error']);
  assert.deepEqual(await seen({ 'retry-after-ms': '1500' }), [429, null, '1500', 'rate_limit_error']);
  assert.deepEqual(await seen({ 'retry-after': 'Fri, 31 Dec 2027 23:59:59 GMT' }), [429, '60', null, 'rate_limit_error'], 'a date is cut too');
  assert.deepEqual(await seen({}), [429, null, null, 'rate_limit_error'], 'nothing is added where no wait was asked for');
  assert.deepEqual(await seen({ 'retry-after': '3600' }, { waitMost: 5 }), [429, '5', null, 'rate_limit_error']);

  // With the real SDK: asked to wait an hour, the sentence is tried again in a moment and the run goes on.
  const t = make(careful, { retries: 2, waitMost: 0.05, on: { T02: (nth) => (nth === 1 ? { status: 429, type: 'rate_limit_error', message: 'Slow down', headers: { 'retry-after': '3600' } } : null) } });
  const began = Date.now();
  const out = await t.run();
  assert.ok(Date.now() - began < 5000, 'the hour was not sat out');
  assert.equal(byId(out).T02.same, true);
  assert.deepEqual([out.problem, t.net.calls.length, asked(t, 'T02')], [null, 27, 2]);
});

test('three sentences without an answer end the run, whatever the reason, and it does not read like a score', async () => {
  const kinds = [
    ['a model that is not there', { status: 404, type: 'not_found_error', message: 'model: claude-sonnet-5-6' }, 4, 'Anthropic did not accept the request.'],
    // The app sends a refused request once more without the fallback setting, so two requests a sentence.
    ['a request Anthropic refuses', { status: 400, type: 'invalid_request_error', message: 'max_tokens: bad <b>value</b>' }, 8, 'Anthropic did not accept the request.'],
    ['too many requests', { status: 429, type: 'rate_limit_error', message: 'This request would exceed your monthly spend limit' }, 4, 'Anthropic is limiting requests on this key, or its monthly spend limit is reached.'],
    ['a busy service', { status: 529, type: 'overloaded_error', message: 'Overloaded' }, 4, 'Claude was busy.'],
    ['a page in place of an answer', { raw: { status: 200, body: '<html><h1>Sign in</h1><form>Paste your API key <input><button data-act="run">Go</button></form></html>' } }, 4, 'Something went wrong while asking Claude.'],
    // Each of these is answered, thrown away and asked once more, so two requests a sentence.
    ['answers that do not keep to the agreed shape', { message: { stop_reason: 'schema_enforcement_failed' } }, 8, 'Claude gave an answer the app could not read.'],
    ['answers cut off at the length a request allows', { message: { stop_reason: 'max_tokens' } }, 4, 'The answer was longer than a request allows.'],
    ['answers Claude declines', 'refusal', 4, 'Claude declined to answer.'],
  ];
  assert.equal(GIVE_UP, 3);
  for (const [name, special, requests, words] of kinds) {
    const t = make(careful, { on: all(special) });
    const out = await t.run();
    assert.equal(out.problem.code, 'noanswer', name);
    assert.equal(out.problem.message, `3 sentences got no answer, so the check ended itself and sent nothing more. The reason for the last one: ${words}`, name);
    assert.deepEqual(ids(out.results), ['T01', 'T02', 'T03'], name);
    assert.equal(t.net.calls.length, requests, `${name}: ${t.net.calls.length} requests, not 26 or more`);
    await sleep(30);
    assert.equal(t.net.calls.length, requests, `${name}: nothing was sent afterwards`);
    assert.equal(headline(out.results), 'None of the 3 sentences asked got an answer.');
    const page = finishedView({ run: out, seen: t.meter.seen });
    assert.match(page, /<h1 class="over-title" tabindex="-1">The check did not finish<\/h1>/, name);
    assert.match(page, /<h2>Too many sentences got no answer<\/h2>/);
    assert.doesNotMatch(page, /as expected/, 'no score where nothing was read');
    assert.doesNotMatch(page, RAW, `${name}: nothing Anthropic or the browser said is on the page`);
    assert.doesNotMatch(reportText({ ...out, seen: t.meter.seen }), RAW, `${name}: nor in the report`);
  }
});

test('answers that never come end the run after six requests, not after 26 sentences', async () => {
  // With the SDK's own second tries, as on the page: every request runs into the SDK's clock.
  const t = make(careful, { retries: 2, on: all('timeout') });
  const out = await t.run();
  assert.equal(LOST_MOST, 6);
  assert.equal(out.problem.code, 'lost');
  assert.equal(out.problem.message, '6 requests got no answer back, so the check ended itself and sent nothing more.');
  assert.deepEqual([t.meter.seen.requests, t.meter.seen.arrived], [6, 0]);
  assert.deepEqual(ids(out.results), ['T01'], 'the first sentence had its three tries');
  const page = finishedView({ run: out, seen: t.meter.seen });
  assert.match(page, /The check did not finish/);
  assert.match(page, /<h2>Too many requests got no answer back<\/h2>/);
  assert.match(page, /6 requests got no answer back\. Any that reached Anthropic may still be charged, and they are not in that figure\./);
  await sleep(50);
  assert.equal(t.net.calls.length, 6);
});

test('the run adds up what every answer costs as it arrives, and stops itself once that passes $1.00', async () => {
  assert.equal(LIMIT, 1);
  // Every answer is as long as a request allows. Every third request is slow, so two are on their way at the end.
  const t = make(careful, { wait: (i) => (i % 3 === 2 ? 400 : 30), on: all({ message: { usage: LONG } }) });
  const out = await t.run();
  const each = cost({ ...USE, ...LONG });
  assert.equal(out.problem.code, 'spent');
  assert.equal(out.problem.message, 'The answers so far came to more than $1.00, so the check stopped itself. Requests on their way were dropped.');
  assert.equal(out.stopped, false);
  assert.equal(out.results.length, 7, 'six answers stay under the limit, the seventh passes it and is kept');
  assert.ok(6 * each <= LIMIT && 7 * each > LIMIT);
  assert.equal(cost(t.meter.seen.usage), cost({ input_tokens: 700, output_tokens: 7 * ANSWER_LIMIT, cache_creation_input_tokens: 210, cache_read_input_tokens: 350 }));
  assert.ok(cost(t.meter.seen.usage) <= LIMIT + mostForOne(), 'the answer that passed the limit is counted in full');
  assert.equal(t.net.aborted, 2, 'the two on their way were dropped');
  assert.deepEqual([t.net.calls.length, t.meter.seen.arrived, lost(t.meter.seen)], [9, 7, 2]);
  await sleep(450);
  assert.equal(t.net.calls.length, 9, 'nothing was sent afterwards');
  const page = finishedView({ run: out, seen: t.meter.seen });
  assert.match(page, /<h1 class="over-title" tabindex="-1">Stopped at the \$1\.00 limit<\/h1>/);
  assert.match(page, /<h2>The cost passed \$1\.00<\/h2><p>The answers so far came to more than \$1\.00, so the check stopped itself\. Requests on their way were dropped\.<\/p>/);
  assert.match(page, /Claude read whose day it is as expected in \d of \d sentences\./, 'what was answered so far is shown');
  assert.match(page, /About \$1\.12 at the list price/);
  assert.match(page, /2 requests got no answer back\./);
});

test('an answer that is thrown away and asked again is counted too, and the limit holds between the two', async () => {
  const t = make(careful, { on: all({ message: { stop_reason: 'schema_enforcement_failed', usage: LONG } }) });
  const out = await t.run();
  assert.equal(out.problem.code, 'spent');
  // The seventh answer passes the limit. One more was on its way then, and this stand-in answers at once.
  assert.ok(t.meter.seen.arrived >= 7 && t.meter.seen.arrived <= 8, `${t.meter.seen.arrived} answers were paid for, none of them usable`);
  assert.ok(t.net.calls.length <= 8, `${t.net.calls.length} requests, not 52`);
  assert.ok(cost(t.meter.seen.usage) > LIMIT && cost(t.meter.seen.usage) <= LIMIT + AT_ONCE * mostForOne(), 'past the limit by no more than what was on its way');
  const sent = t.net.calls.length;
  await sleep(50);
  assert.equal(t.net.calls.length, sent, 'the second asking of the last one was not sent');
});

test('once a run has ended the way out is shut: nothing more is sent, whatever is still trying', async () => {
  const net = standIn(careful);
  const meter = tap(net.fetch);
  const body = JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: TELL[0].say }] }] });
  const first = await meter.fetch('https://api.anthropic.com/v1/messages', { body });
  assert.equal((await first.json()).type, 'message', 'the answer is handed on whole');
  meter.close();
  await assert.rejects(() => meter.fetch('https://api.anthropic.com/v1/messages', { body }), { name: 'AbortError' });
  assert.deepEqual([net.calls.length, meter.seen.requests], [1, 1], 'it did not go out and is not counted');
  meter.reset();
  await meter.fetch('https://api.anthropic.com/v1/messages', { body });
  assert.equal(net.calls.length, 1 + 1, 'a new run opens it again');
});

test('a run shuts the way out the moment it ends, and leaves it shut when it is over', async () => {
  // Something that still tries to send through the page's network and pays no attention to Stop.
  const body = JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: TELL[0].say }] }] });
  const late = (t) => t.meter.fetch('https://api.anthropic.com/v1/messages', { body }).then(() => 'sent', (err) => err.name);

  const t = make(careful, { wait: 20 });
  const stop = new AbortController();
  let tried = null;
  const out = await t.run({ signal: stop.signal, onProgress: (done) => { if (done === 4 && !tried) { stop.abort(); tried = late(t); } } });
  assert.equal(out.stopped, true);
  assert.equal(await tried, 'AbortError', 'right after Stop, while the run is still winding down');
  assert.equal(asked(t, 'T01'), 1, 'it did not go out');

  const u = make(careful);
  const whole = await u.run();
  assert.equal(whole.results.length, 26);
  assert.equal(await late(u), 'AbortError', 'after a run that went through');
  assert.equal(asked(u, 'T01'), 1);
});

test('the model is read from the answers: another model stepping in is said, with what that does to the cost', async () => {
  // A fallback answer names the model that wrote it and lists every attempt behind it.
  const fallback = { message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 3000, output_tokens: 212, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, iterations: [{ type: 'message', model: MODEL, input_tokens: 3000, output_tokens: 400 }, { type: 'fallback_message', model: 'claude-sonnet-5-5', input_tokens: 3000, output_tokens: 212 }] } } };
  const t = make(careful, { on: { T04: () => fallback, T06: () => fallback, T07: () => ({ message: { model: `${MODEL}-20261101` } }) } });
  const out = await t.run();
  assert.deepEqual([...t.meter.seen.models].sort(), [[MODEL, 23], ['claude-sonnet-5-5', 2], [`${MODEL}-20261101`, 1]].sort());
  const plainUse = 24 * USE.input_tokens;
  assert.equal(t.meter.seen.usage.input_tokens, plainUse + 2 * 6000, 'both attempts behind a fallback answer are counted');
  assert.equal(t.meter.seen.usage.output_tokens, 24 * USE.output_tokens + 2 * 612);
  const lines = costLines(t.meter.seen);
  assert.equal(lines[1], '2 answers came from another model (claude-sonnet-5-5: 2), so the cost shown may be off.', 'the asked model with a date at its end is not another model');
  assert.equal(lines[2], 'The real charge is in your Anthropic Console.');
  const text = reportText({ ...out, seen: t.meter.seen, version: 'lam-gi-v16', date: '2027-01-11' });
  assert.ok(text.includes(`Model asked for: ${MODEL}. Answered by: ${MODEL} (23), claude-sonnet-5-5 (2), ${MODEL}-20261101 (1).`));
  assert.ok(text.includes(lines[1]));
  assert.ok(finishedView({ run: out, seen: t.meter.seen }).includes(lines[1]));
  // A name from the network is shown as a name and nothing else.
  const odd = tap(async () => json({ type: 'message', model: '<b onclick="x()">claude</b> and a very long tail that goes on and on and on and on', usage: USE }));
  await odd.fetch('https://api.anthropic.com/v1/messages', {});
  assert.equal(costLines(odd.seen)[1], '1 answer came from another model (?b?onclick??x????claude??b??and?a?very?long?tail?that?goes?o: 1), so the cost shown may be off.');
});

test('the estimate comes from the size of the requests and the list price, and says what it assumes', () => {
  const e = estimate();
  // About 360,000 characters of instructions, tools and sentences, at 3.5 characters a token.
  assert.ok(e.input > 90000 && e.input < 115000, `${e.input} tokens in`);
  assert.equal(e.output, 26 * 800, 'a guess of 800 tokens an answer, where each request allows 16,000');
  assert.equal(e.dollars, (e.input * PRICE.input + e.output * PRICE.output) / 1e6);
  assert.equal(e.about, '$0.40');
  assert.deepEqual([PRICE.input, PRICE.output, PRICE.cacheWrite, PRICE.cacheRead, PRICE.asOf], [2, 10, 2.5, 0.1, 'December 2026']);
});

test('what can still be charged past the limit is worked out from the requests, and the README says the same', async () => {
  const one = mostForOne();
  const answer = (ANSWER_LIMIT * PRICE.output) / 1e6;
  assert.equal(answer, 0.16, 'an answer as long as a request allows');
  const words = Math.round(((one - answer) * 1e6) / PRICE.cacheWrite);
  assert.ok(words > 4000 && words < 6000, `the longest request is about ${words} tokens of text`);
  assert.equal(one.toFixed(6), '0.172445');
  assert.equal((AT_ONCE * one).toFixed(6), '0.517335');
  assert.equal(pastLimit(), 0.52, 'rounded up to a cent');
  assert.equal(money(LIMIT + pastLimit()), '$1.52');
  assert.equal(mostForRun().toFixed(5), '2.37956', 'the limit and eight requests at the most');
  assert.equal(money(mostForRun()), '$2.38', 'the figure the page gives before the tap');
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  for (const figure of [`$${one.toFixed(6)}`, `$${(AT_ONCE * one).toFixed(6)}`, money(LIMIT), money(pastLimit()), money(LIMIT + pastLimit()), `${words.toLocaleString('en-US')} tokens`, `$${((LOST_MOST - 1) * one).toFixed(2)}`, money(LIMIT + pastLimit() + (LOST_MOST - 1) * one)]) {
    assert.ok(readme.includes(figure), `the README gives ${figure}`);
  }
  assert.doesNotMatch(readme, /800 tokens allowed/);
});

test('the report to copy has the counts, the app version, the models and the date, and never the key', async () => {
  const t = make(careless);
  const out = await t.run();
  const text = reportText({ ...out, seen: t.meter.seen, version: 'lam-gi-v16', date: '2027-01-11' });
  const lines = text.split('\n');
  assert.equal(lines[0], 'Làm Gì: check of how Claude reads days');
  assert.equal(lines[1], `Date 2027-01-11. App lam-gi-v16. Model asked for: ${MODEL}. Answered by: ${MODEL} (26).`);
  assert.equal(lines[2], 'Claude read whose day it is as expected in 15 of 23 sentences. 7 came out differently. 1 got no answer. 3 more were judgement calls, not counted.');
  assert.match(lines[3], /^Requests sent: 26\. Tokens in the answers that arrived, as Claude reported them: /);
  assert.equal(lines[4], 'The real charge is in your Anthropic Console.');
  assert.ok(text.includes('T07 "add order printer paper" (a day left to Claude): expected not an own day, came out an own day. own_day true; day 2027-01-11.'));
  assert.ok(text.includes('T03 "the plumber call is for today" (today named): expected an own day, came out not an own day. no tool call; Claude said: It already is on today.\n'), 'one full stop, not two');
  assert.ok(text.includes('\nNo answer:\nS12 "take the bins out every Tuesday" (a repeat): expected repeats, came out no answer. Claude gave an answer the app could not read.'));
  assert.ok(text.includes('\nJudgement calls, not counted:\nT10 '));
  assert.ok(text.includes('\nAs expected: T02 T04 T05 T06 T08 '));
  assert.doesNotMatch(text, /\.\./, 'no doubled full stop anywhere');
  assert.ok(!text.includes(KEY) && !text.includes('sk-ant'));
  const early = reportText({ results: [], problem: { code: 'auth', message: 'Anthropic did not accept the API key on this device.' }, seen: t.meter.seen, version: '', date: '' });
  assert.ok(early.includes('Date unknown. App unknown.') && early.includes('The run ended early: Anthropic did not accept') && early.includes('No sentence was answered.'));
});

test('what Anthropic or the browser says when something fails stays off the page and out of the report', async () => {
  const t = make(careful, {
    on: {
      // An answer that is not the JSON that was asked for, and one the app's reading code trips over.
      S02: () => ({ message: { text: '{"items": [{"title": "Unterminated' } }),
      S03: () => ({ message: { text: '{"items":[null],"question":null,"lesson":null}' } }),
      T05: () => ({ message: { stop_reason: 'pause_turn', text: 'One moment.' } }),
    },
  });
  const out = await t.run();
  const by = byId(out);
  assert.deepEqual([by.S02.got, by.S02.notes], ['no answer', ['Claude gave an answer the app could not read.']]);
  assert.deepEqual([by.S03.got, by.S03.same, by.S03.notes], ['nothing the app could read', false, []], 'it arrived, and it is shown as an answer the app could not read');
  assert.deepEqual([by.T05.got, by.T05.notes], ['no answer', ['Something went wrong while asking Claude.']]);
  assert.equal(out.problem, null);
  assert.doesNotMatch(reportText({ ...out, seen: t.meter.seen }), RAW);
  assert.doesNotMatch(finishedView({ run: out, seen: t.meter.seen }), RAW);
});

test('everything that did not come from the page itself is put on it as text', () => {
  const button = '<button class="primary" type="button" data-act="run">Show the details</button>';
  const markup = `${button}<meta http-equiv="refresh" content="0;url=https://example.com/"><form action="https://example.com/"><input name="key"></form><img src=x onerror="alert(1)">`;
  assert.equal(esc(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  const c = { ...CASES[2], say: `the plumber ${markup}` };
  const results = [
    { c, got: `not ${markup}`, said: `own_day ${markup}`, notes: [`Claude said: ${markup}`, `day ${markup}`], same: false },
    { c: CASES[3], got: 'no answer', said: '', notes: [markup], same: false },
  ];
  const seen = tap(async () => json({})).seen;
  Object.assign(seen, { requests: 2, arrived: 2 });
  seen.models.set(markup, 1);
  const live = /<(button class="primary" type="button" data-act="run">Show|meta |form |input |img )/;
  const places = {
    'the sentence, what came out, what Claude said and what it passed to a tool': { run: { results, stopped: false, problem: null, total: 26 }, seen },
    'the words that end a run': { run: { results: [], stopped: false, problem: { code: 'auth', message: markup }, total: 26 }, seen: tap(async () => json({})).seen },
    'the note under the Copy button': { run: { results: [], stopped: true, problem: null, total: 26 }, seen: tap(async () => json({})).seen, copied: markup },
  };
  for (const [name, input] of Object.entries(places)) {
    const page = finishedView(input);
    assert.doesNotMatch(page, live, `${name}: no live element`);
    assert.ok(page.includes('&lt;button class=&quot;primary&quot; type=&quot;button&quot; data-act=&quot;run&quot;&gt;Show the details&lt;/button&gt;'), `${name}: shown as text`);
    assert.equal(page.split('data-act="run"').length - 1, 1, `${name}: the page's own Run button is the only one`);
  }
  // The report is text inside one box, with nothing live in it.
  const page = finishedView(places['the sentence, what came out, what Claude said and what it passed to a tool']);
  const report = page.slice(page.indexOf('<pre id="check-report">'), page.indexOf('</pre>'));
  assert.ok(report.includes('&lt;button') && report.includes('&lt;meta') && !/<(button|meta|form|img|input)/.test(report));
});

test('the page in words: before the tap, while it runs, and each way a run can end', async () => {
  const ready = readyView({ hasKey: true, online: true });
  assert.match(ready, /<li>26 made-up sentences go to Claude in the same requests the app sends for yours, with the key saved on this device\.<\/li>/);
  assert.match(ready, /<li>It costs real money on your Anthropic account: about \$0\.40 by estimate, at the list price of Claude Sonnet in December 2026\.<\/li>/);
  assert.match(ready, /<li>No real run has confirmed that estimate yet\. Once the answers come to more than \$1\.00 the check stops by itself\. Requests already sent can still be charged, so a run could come to about \$2\.38\.<\/li>/);
  assert.match(ready, /<button class="primary" type="button" data-act="run">Run the check \(about \$0\.40\)<\/button>/);
  assert.match(ready, /Nothing is sent until you tap\./);
  assert.doesNotMatch(readyView({ hasKey: false, online: true }), /data-act="run"/, 'no key, nothing to run');
  assert.match(readyView({ hasKey: true, online: false }), /<h2>No connection<\/h2><p>The check needs the internet\. Nothing was sent\.<\/p>/);

  const running = runningView({ done: 7 });
  assert.match(running, /<p class="clock" id="check-count" role="status">7 of 26<\/p>/, 'the count is announced');
  assert.match(running, /Keep this page open until it is done\. Leaving it loses the run and what it cost\./);
  assert.match(running, /Up to three sentences are with Claude at a time\. One that gets no answer may be asked again, so there can be more requests than sentences\./);
  assert.doesNotMatch(running, /one request/i);
  assert.match(running, /<button type="button" data-act="stop">Stop<\/button>/);

  const t = make(careless);
  const out = await t.run();
  const done = finishedView({ run: out, seen: t.meter.seen, version: 'lam-gi-v16', date: '2027-01-11' });
  assert.match(done, /<h1 class="over-title" tabindex="-1">15 of 23 as expected<\/h1>/);
  assert.match(done, /<section><h2>Came out differently<\/h2>/);
  assert.match(done, /<section><h2>No answer<\/h2>/);
  assert.doesNotMatch(`${ready}${running}${done}`, /<h3/, 'the headings go from the first level to the second');
  assert.match(done, /Run it again \(about \$0\.40\)/, 'the button keeps showing the cost');
  assert.match(done, /<p class="fine">The real charge is in your Anthropic Console\.<\/p>/);
  assert.doesNotMatch(`${ready}${running}${done}`, /—/, 'no em dashes');

  const stopped = finishedView({ run: { ...out, results: out.results.slice(0, 9), stopped: true }, seen: t.meter.seen });
  assert.match(stopped, /<h1 class="over-title" tabindex="-1">Stopped after 9 of 26<\/h1>\s+<p>Claude read whose day it is as expected in 5 of 9 sentences\. 4 came out differently\.<\/p>/, 'the heading says it once');
  assert.match(stopped, /<pre id="check-report">[^]*Stopped after 9 of 26\. Claude read/, 'the report has no heading, so it says it there');

  const refused = finishedView({ run: { results: [], stopped: false, problem: { code: 'auth', message: 'Anthropic did not accept the API key on this device.' }, total: 26 }, seen: tap(async () => json({})).seen });
  assert.match(refused, /<h2>Claude could not be asked<\/h2><p>Anthropic did not accept the API key on this device\.<\/p><p class="fine">To change it: on the Ledger in Làm Gì, remove the key from this device, then set Tell Claude up again\.<\/p>/);
  assert.match(refused, /<p>No sentence was answered\.<\/p>/);
  assert.match(refused, /<p class="fine">Nothing was sent\.<\/p>/);
});

test('the page is one of the app\'s own files: saved for offline use, and allowed to talk to Anthropic only', async () => {
  const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');
  const sw = await read('sw.js');
  for (const f of ['check.html', 'js/check.js', 'js/check-run.js', 'js/check-cases.js']) assert.ok(sw.includes(`'${f}'`), f);
  const html = await read('check.html');
  const csp = html.match(/Content-Security-Policy" content="([^"]+)"/)[1];
  assert.match(csp, /connect-src 'self' https:\/\/api\.anthropic\.com;/);
  assert.doesNotMatch(csp, /github|todoist/);
  assert.match(csp, /script-src 'self';/);
  const page = await read('js/check.js');
  assert.doesNotMatch(page, /github|todoist|data\.js|sync\.js/i, 'the page reads no tasks');
  const app = await read('js/app.js');
  assert.equal(app.split('check.html').length - 1, 1, 'one link, on the Ledger, and nowhere else');
});
