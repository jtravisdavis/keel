// The check page without the browser. Every request is built and sent by the app's own assistant, and every answer
// is read with the app's own reading code. The page's own: the pace, asking a sorting sentence again (mirrored from
// the app's sorter, see SORT_RETRY), ending a run that costs too much or cannot succeed, and the words on the page.
// The page (check.js) and the tests share this one copy.

import { parseCapture } from './core.js';
import { MODEL, INSTRUCTIONS, TOOLS, describeTasks, readStep } from './assistant.js';
import { SORT_SCHEMA, sortRequest, readSorted, typedDayKept } from './triage.js';
import { TODAY, VIEW, rows, item, TELL, SORT } from './check-cases.js';

export const CASES = [...TELL.map((c) => ({ ...c, kind: 'tell' })), ...SORT.map((c) => ({ ...c, kind: 'sort' }))];
const NEW_THOUGHT = 'the-new-thought';
const sortOf = (c) => sortRequest({ said: c.say, via: 'typed', taskId: NEW_THOUGHT }, { rows: rows(), lessons: [], ...VIEW });

// ---------- what an answer comes to ----------

/** One Tell Claude answer. steps: [{ step, input }], the step as readStep() gives it and what Claude passed in. */
export function scoreTell(c, steps) {
  const notes = [];
  const own = (s) => (s.input && typeof s.input === 'object' ? `own_day ${s.input.own_day}` : '');
  let got;
  let said = '';
  if (c.target) {
    const before = Boolean(item(c.target).fixed);
    const hit = steps.find((s) => s.step.kind === 'edit' && s.step.id === c.target);
    if (!hit) {
      got = c.expect === 'repeat' ? 'no repeat' : before;
      notes.push(steps.length ? 'no change to this task' : 'no tool call');
    } else if (!hit.step.ok) {
      got = c.expect === 'repeat' ? 'no repeat' : before;
      notes.push(`the app left it out: ${hit.step.problem}`);
    } else {
      const { args } = hit.step;
      said = own(hit);
      if (args.due) notes.push(`day ${String(args.due.date).slice(0, 16)}`);
      const repeats = Boolean(args.due && args.due.is_recurring);
      got = c.expect === 'repeat' ? (repeats ? 'repeat' : 'no repeat') : ('fixed' in args ? args.fixed : before);
    }
  } else {
    const hit = steps.find((s) => s.step.kind === 'add' && s.step.ok);
    if (!hit) {
      got = 'no task added';
      notes.push(...steps.filter((s) => !s.step.ok).map((s) => `the app left it out: ${s.step.problem}`));
    } else {
      said = own(hit);
      notes.push(`day ${hit.step.add.day}`);
      got = c.expect === 'repeat' ? (hit.step.add.repeat ? 'repeat' : 'no repeat') : hit.step.add.fixed;
    }
  }
  if (steps.length > 1) notes.push(`${steps.length} tool calls`);
  return { got, said, notes };
}

/** One sorting answer: the JSON as Claude gave it. */
export function scoreSort(c, a) {
  const { refs } = sortOf(c);
  const read = readSorted(a, { refs, today: TODAY });
  const it = read.items[0];
  const notes = [];
  let got;
  let said = '';
  if (!it) {
    got = 'nothing the app could read';
  } else if (it.type === 'change') {
    got = 'read as a change to the list';
  } else {
    // As the app saves the words before Claude has read them (capture() in triage.js).
    const typed = parseCapture(c.say, TODAY, 'personal');
    const kept = typedDayKept({ fixed: typed.named, due: { date: typed.day } }, read.items);
    said = `fixed_day ${a && Array.isArray(a.items) && a.items[0] ? a.items[0].fixed_day : undefined}`;
    notes.push(`${it.type}, day ${it.day}${it.time ? ` ${it.time}` : ''}`);
    if (it.waiting) notes.push('waiting');
    if (it.deadline) notes.push(`deadline ${it.deadline}`);
    if (kept && !it.fixed) notes.push('kept by the app: the day was typed');
    got = c.expect === 'repeat' ? (it.repeat ? 'repeat' : 'no repeat') : Boolean(it.fixed) || kept;
  }
  if (read.items.length > 1) notes.push(`${read.items.length} things`);
  if (read.question) notes.push('asked a question first');
  return { got, said, notes };
}

const result = (c, r) => ({ c, ...r, same: r.got === c.expect });
const NO_ANSWER = 'no answer';
const UNREADABLE = 'nothing the app could read';

/**
 * Answers that were written down, in place of a run: { tell: { T01: { calls: [{ name, input }] } }, sort: { S01: {...} } }.
 * A sentence without an answer counts as no answer.
 */
export function scoreAnswers(answers) {
  const { refs } = describeTasks(rows(), VIEW);
  return CASES.map((c) => {
    const a = ((answers || {})[c.kind] || {})[c.id];
    if (a === undefined) return result(c, { got: NO_ANSWER, said: '', notes: [] });
    if (c.kind === 'sort') return result(c, scoreSort(c, a));
    const calls = Array.isArray(a) ? a : a.calls || [];
    return result(c, scoreTell(c, calls.map((call, i) => ({ input: call.input, step: readStep({ id: `toolu_${i}`, name: call.name, input: call.input }, { refs, item, today: TODAY }) }))));
  });
}

/** The counts behind the one line the page shows. A judgement call is shown and not counted. */
export function tally(results) {
  const counted = results.filter((r) => !r.c.gray);
  return {
    answered: results.length,
    counted: counted.length,
    ok: counted.filter((r) => r.same).length,
    different: counted.filter((r) => !r.same && r.got !== NO_ANSWER),
    unanswered: results.filter((r) => r.got === NO_ANSWER),
    calls: results.filter((r) => r.c.gray && r.got !== NO_ANSWER),
  };
}

const plural = (n, one, many) => (n === 1 ? one : many);

export function headline(results, { stopped = false, total = CASES.length } = {}) {
  const t = tally(results);
  const lead = stopped ? `Stopped after ${t.answered} of ${total}. ` : '';
  // Nothing was read at all: that is not a score.
  if (results.length && t.unanswered.length === results.length) {
    return `${lead}${results.length === 1 ? 'The 1 sentence asked got no answer.' : `None of the ${results.length} sentences asked got an answer.`}`;
  }
  const parts = [`Claude read whose day it is as expected in ${t.ok} of ${t.counted} sentences.`];
  if (t.different.length) parts.push(`${t.different.length} came out differently.`);
  if (t.unanswered.length) parts.push(`${t.unanswered.length} got no answer.`);
  if (t.calls.length) parts.push(`${t.calls.length} more ${plural(t.calls.length, 'was a judgement call', 'were judgement calls')}, not counted.`);
  return `${lead}${parts.join(' ')}`;
}

/** Expected and came out, in words. */
export const plain = (v) => (v === true ? 'an own day' : v === false ? 'not an own day' : v === 'repeat' ? 'repeats' : v === 'no repeat' ? 'does not repeat' : String(v));

/** What came with one answer, as one sentence with one full stop: what Claude reported and what the app made of it. */
export function detail(r) {
  const parts = [r.said, ...r.notes].filter(Boolean).map((p) => String(p).replace(/\.$/, ''));
  if (!parts.length) return '';
  const all = parts.join('; ');
  return /[.!?…]$/.test(all) ? all : `${all}.`;
}

// ---------- what it costs ----------

// US dollars for a million tokens of Claude Sonnet, at list price. An estimate only: the bill is Anthropic's.
export const PRICE = { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1, asOf: 'December 2026' };
const CHARS_A_TOKEN = 3.5; // the requests are plain English and JSON
/** What every request the app builds allows for its answer, thinking included (max_tokens in assistant.js). */
export const ANSWER_LIMIT = 16000;
// What the estimate takes an answer to be. An assumption, not a limit: no real run has measured it.
const ANSWER_GUESS = 800;
/** A run ends itself once the answers that arrived have cost more than this many dollars. */
export const LIMIT = 1;
/** How many sentences are with Claude at a time. */
export const AT_ONCE = 3;
export const money = (dollars) => `$${dollars.toFixed(2)}`;

/** The size of each request as the app would send it, in characters. No request is made for this. */
function requestChars() {
  const listing = describeTasks(rows(), VIEW);
  const tellFixed = JSON.stringify([INSTRUCTIONS, listing.text, listing.now, TOOLS]).length;
  return CASES.map((c) => {
    if (c.kind === 'tell') return tellFixed + c.say.length;
    const { system, text } = sortOf(c);
    return JSON.stringify([system, SORT_SCHEMA]).length + text.length;
  });
}

/** Before a run: from the size of the requests, and a guess at the size of the answers. */
export function estimate() {
  const input = Math.round(requestChars().reduce((sum, n) => sum + n, 0) / CHARS_A_TOKEN);
  const output = CASES.length * ANSWER_GUESS;
  const dollars = (input * PRICE.input + output * PRICE.output) / 1e6;
  return { input, output, dollars, about: money(Math.max(0.05, Math.round(dollars * 20) / 20)) };
}

/**
 * The most one request can cost: the longest request's own text at the dearest price for text going in (written
 * down for reuse), and an answer as long as a request allows. The answer's part is exact; the text is counted the
 * way the estimate counts it.
 */
export function mostForOne() {
  const input = Math.ceil(Math.max(...requestChars()) / CHARS_A_TOKEN);
  return (input * PRICE.cacheWrite + ANSWER_LIMIT * PRICE.output) / 1e6;
}

/**
 * What can still be charged once the limit is passed: the answer that passed it, and the others on their way at
 * that moment. Rounded up to a cent.
 */
export const pastLimit = () => Math.ceil(AT_ONCE * mostForOne() * 100 - 1e-9) / 100;

/**
 * The most a run could come to by the page's own count: the limit, the requests under way when it is passed, and
 * the requests without an answer that can be open beside them, each charged the most a request can cost. Another
 * model writing an answer again is outside it.
 */
export const mostForRun = () => LIMIT + (AT_ONCE + LOST_MOST - 1) * mostForOne();

const NO_USE = () => ({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
const KINDS = Object.keys(NO_USE());
const count = (x) => (Number(x) > 0 && Number.isFinite(Number(x)) ? Number(x) : 0);

/**
 * The tokens one answer reports. When another model stepped in, the answer lists every attempt behind it and its
 * own line covers the last one only, so the attempts are added up; never less than the answer's own line.
 */
function usageOf(data) {
  const own = (data && data.usage) || {};
  const out = NO_USE();
  for (const kind of KINDS) {
    const attempts = Array.isArray(own.iterations) ? own.iterations.reduce((sum, it) => sum + count(it && it[kind]), 0) : 0;
    out[kind] = Math.max(count(own[kind]), attempts);
  }
  return out;
}

/** After a run: from the tokens Claude reported. */
export const cost = (u) => (u.input_tokens * PRICE.input + u.output_tokens * PRICE.output + u.cache_creation_input_tokens * PRICE.cacheWrite + u.cache_read_input_tokens * PRICE.cacheRead) / 1e6;

/**
 * The longest wait, in seconds, the page follows when the API asks for one before a second try. The bundled SDK
 * would follow any wait up to 24 days, and the page would sit still for all of it.
 */
export const WAIT_MOST = 60;

/**
 * Wraps the network so the page can say what happened: how many requests went out, how many answers came back,
 * the tokens and the model each answer reports, and what each tool call was given. The request goes out
 * unchanged. The answer is handed on as it arrived, once all of it is here; only a wait it asks for is cut to
 * waitMost seconds.
 * close() shuts the way out: after it nothing more is sent, whatever is still trying.
 */
export function tap(fetchFn, { waitMost = WAIT_MOST } = {}) {
  const seen = { requests: 0, arrived: 0, usage: NO_USE(), inputs: new Map(), models: new Map() };
  let open = true;
  let onChange = null;
  const fetch = async (url, init) => {
    if (!String(url).includes('/v1/messages')) return fetchFn(url, init);
    if (!open) throw new DOMException('The check has ended.', 'AbortError');
    seen.requests += 1;
    let res;
    let text;
    try {
      res = await fetchFn(url, init);
      text = await res.clone().text();
    } catch (err) {
      // Stopped, timed out, dropped, or broken off on its way: no answer arrived.
      if (onChange) onChange();
      throw err;
    }
    seen.arrived += 1;
    try {
      const data = JSON.parse(text);
      const use = usageOf(data);
      for (const kind of KINDS) seen.usage[kind] += use[kind];
      if (data.type === 'message' && typeof data.model === 'string') seen.models.set(data.model, (seen.models.get(data.model) || 0) + 1);
      for (const block of Array.isArray(data.content) ? data.content : []) if (block && block.type === 'tool_use') seen.inputs.set(block.id, block.input);
    } catch {
      // An answer that is not JSON has nothing to count.
    }
    if (onChange) onChange();
    const headers = new Headers(res.headers);
    for (const [name, most] of [['retry-after', waitMost], ['retry-after-ms', waitMost * 1000]]) {
      // Seconds, milliseconds, or a date: anything that is not a number up to the most is cut to the most.
      if (headers.has(name) && !(Number(headers.get(name)) <= most)) headers.set(name, String(most));
    }
    // A copy that no longer hangs on the request, so an answer that is here stays readable when the run ends.
    return new Response([101, 204, 205, 304].includes(res.status) ? null : text, { status: res.status, statusText: res.statusText, headers });
  };
  const reset = () => {
    Object.assign(seen, { requests: 0, arrived: 0, usage: NO_USE() });
    seen.inputs.clear();
    seen.models.clear();
    open = true;
  };
  return {
    fetch,
    seen,
    reset,
    close: () => {
      open = false;
    },
    // fn is called each time an answer arrives, and each time a request ends without one.
    watch: (fn) => {
      onChange = fn;
    },
  };
}

/** Requests that went out and got nothing back: stopped, timed out or dropped. */
export const lost = (seen) => Math.max(0, seen.requests - seen.arrived);

// ---------- a run ----------

// Why a sentence got no answer, in the page's own words. Nothing Anthropic or the browser sends back is passed on.
const WHY = {
  nokey: 'There is no Claude API key on this device.',
  auth: 'Anthropic did not accept the API key on this device.',
  billing: 'Your Anthropic account has a billing problem. Check Billing in the Claude Console.',
  permission: 'This API key may not use the Claude model the app asks for.',
  limit: 'Anthropic is limiting requests on this key, or its monthly spend limit is reached.',
  timeout: 'Claude took too long to answer.',
  offline: 'No connection to Claude.',
  busy: 'Claude was busy.',
  request: 'Anthropic did not accept the request.',
  shape: 'Claude gave an answer the app could not read.',
  refused: 'Claude declined to answer.',
  cutoff: 'The answer was longer than a request allows.',
  unknown: 'Something went wrong while asking Claude.',
};
const why = (code) => WHY[code] || WHY.unknown;

// With one of these no sentence can be answered, so the run ends at once and says why.
const ENDS_THE_RUN = ['nokey', 'auth', 'billing', 'permission'];
/** So many sentences without an answer, and the run ends itself. */
export const GIVE_UP = 3;
/** So many requests that got nothing back, and the run ends itself: each of them may still be charged. */
export const LOST_MOST = 6;

/**
 * When the app's sorter tries a thought again by itself (hold() in createSorter, triage.js). That code lives inside
 * the sorter, next to the person's list, so the rule is mirrored here and a test holds the two together.
 * Mirrored: which problems may pass, that a slow or unexplained failure gets two tries in all, and the first two
 * waits. Not mirrored: the app keeps trying for as long as it takes, with waits growing to five minutes. The check
 * asks a sentence three times at most and then counts it as no answer.
 */
export const SORT_RETRY = { passing: ['offline', 'timeout', 'busy', 'limit', 'unknown'], twice: ['timeout', 'unknown'], waits: [3000, 15000], tries: 3 };

const short = (s) => (String(s).length > 140 ? `${String(s).slice(0, 139)}…` : String(s));

const pause = (ms, signal) => new Promise((resolve, reject) => {
  let timer = null;
  const gone = () => {
    clearTimeout(timer);
    reject(Object.assign(new Error('Stopped.'), { code: 'stopped' }));
  };
  if (signal.aborted) {
    gone();
    return;
  }
  timer = setTimeout(() => {
    signal.removeEventListener('abort', gone);
    resolve();
  }, ms);
  signal.addEventListener('abort', gone, { once: true });
});

/**
 * @param {object} o
 * @param {object} o.assistant from createAssistant(), so every request is built and sent the way the app does it
 * @param {object} o.meter tap() around the network the assistant uses
 * @param {AbortSignal} [o.signal] the person's Stop
 * @param {(done: number, total: number) => void} [o.onProgress]
 * @param {number[]} [o.waits] how long to wait before a sorting sentence is asked again, in milliseconds
 * @returns {{results: object[], total: number, stopped: boolean, problem: {code: string, message: string}|null}}
 */
export async function runCheck({ assistant, meter, signal = null, onProgress = () => {}, atOnce = AT_ONCE, limit = LIMIT, waits = SORT_RETRY.waits }) {
  const { seen } = meter;
  const done = new Map();
  const inner = new AbortController();
  let problem = null;
  let answered = 0;
  let none = 0;
  const stopped = () => Boolean(signal && signal.aborted);
  const halted = () => Boolean(problem) || stopped();
  // Nothing new goes out, and the requests on their way are dropped.
  const close = () => {
    inner.abort();
    meter.close();
  };
  const end = (code, message) => {
    if (!halted()) problem = { code, message };
    close();
  };

  meter.reset();
  meter.watch(() => {
    if (cost(seen.usage) > limit) end('spent', `The answers so far came to more than ${money(limit)}, so the check stopped itself. Requests on their way were dropped.`);
    else if (lost(seen) >= LOST_MOST) end('lost', `${LOST_MOST} requests got no answer back, so the check ended itself and sent nothing more.`);
  });
  if (signal) {
    if (signal.aborted) close();
    else signal.addEventListener('abort', close, { once: true });
  }

  // A sorting sentence, asked again the way the app's sorter would when the problem may pass.
  const sorted = async (c) => {
    const { system, text } = sortOf(c);
    let soft = 0;
    for (let tries = 1; ; tries += 1) {
      try {
        return await assistant.answer({ system, text, schema: SORT_SCHEMA, effort: 'medium', signal: inner.signal });
      } catch (err) {
        const code = (err && err.code) || 'unknown';
        if (SORT_RETRY.twice.includes(code)) soft += 1;
        // No connection before anything was answered ends the run instead (see below).
        const again = SORT_RETRY.passing.includes(code) && soft < 2 && tries < SORT_RETRY.tries && !(code === 'offline' && !answered);
        if (!again || halted()) throw err;
        await pause(waits[Math.min(tries - 1, waits.length - 1)], inner.signal);
      }
    }
  };

  const ask = async (c) => {
    if (c.kind === 'sort') {
      const a = await sorted(c);
      try {
        return scoreSort(c, a);
      } catch {
        // It arrived, and the app's reading code could not get through it.
        return { got: UNREADABLE, said: '', notes: [] };
      }
    }
    const chat = assistant.start({ rows: rows(), item, ...VIEW });
    const out = await chat.send(c.say, { signal: inner.signal });
    const steps = out.kind === 'plan' ? out.steps.map((step) => ({ step, input: seen.inputs.get(step.toolUseId) })) : [];
    const r = scoreTell(c, steps);
    if (out.kind === 'reply') r.notes.push(`Claude said: ${short(out.say)}`);
    return r;
  };

  const one = async (c) => {
    // A run that has ended starts no new sentence.
    if (halted()) return;
    let r;
    try {
      r = await ask(c);
      answered += 1;
    } catch (err) {
      const code = (err && err.code) || 'unknown';
      if (code === 'stopped' || halted()) return;
      // No connection before anything was answered: there is nothing to wait for.
      if (ENDS_THE_RUN.includes(code) || (code === 'offline' && !answered)) {
        end(code, why(code));
        return;
      }
      r = { got: NO_ANSWER, said: '', notes: [why(code)] };
    }
    done.set(c.id, result(c, r));
    onProgress(done.size, CASES.length);
    if (r.got === NO_ANSWER) {
      none += 1;
      // A run that cannot succeed does not send everything first.
      if (none >= GIVE_UP) end('noanswer', `${GIVE_UP} sentences got no answer, so the check ended itself and sent nothing more. The reason for the last one: ${r.notes[0]}`);
    }
  };

  try {
    // The first of each kind goes alone, so the ones after it can reuse what Claude has already read. Then a few at a time.
    for (const kind of ['tell', 'sort']) {
      const queue = CASES.filter((c) => c.kind === kind);
      await one(queue.shift());
      await Promise.all(Array.from({ length: Math.min(atOnce, queue.length) }, async () => {
        while (queue.length) await one(queue.shift());
      }));
    }
  } finally {
    meter.watch(null);
    meter.close();
  }
  return { results: CASES.filter((c) => done.has(c.id)).map((c) => done.get(c.id)), total: CASES.length, stopped: stopped() && !problem, problem };
}

// ---------- the cost and the report, in words ----------

const n = (x) => Number(x).toLocaleString('en-US');
// The model that was asked for, also when Anthropic names it with a date at the end.
const asked = (model) => model === MODEL || model.startsWith(`${MODEL}-`);
// A model's name comes from the network. Only what a name is made of is shown.
const named = (model) => String(model).replace(/[^A-Za-z0-9._:@-]/g, '?').slice(0, 60);

export function tokensLine(seen) {
  const u = seen.usage;
  const read = u.cache_read_input_tokens;
  const into = u.input_tokens + u.cache_creation_input_tokens + read;
  const sum = cost(u);
  // A cost too small to show as a cent is not shown as nothing.
  const about = sum > 0 && sum < 0.005 ? 'Less than $0.01' : `About ${money(sum)}`;
  return `Tokens in the answers that arrived, as Claude reported them: ${n(into)} in${read ? ` (${n(read)} of them read again at the lower price)` : ''}, ${n(u.output_tokens)} out. ${about} at the list price of ${PRICE.asOf}.`;
}

/** What a run sent and what that comes to, and what the figure leaves out. */
export function costLines(seen) {
  if (!seen.requests) return ['Nothing was sent.'];
  const out = [`Requests sent: ${seen.requests}. ${tokensLine(seen)}`];
  const gone = lost(seen);
  if (gone) out.push(`${gone} ${plural(gone, 'request', 'requests')} got no answer back. ${plural(gone, 'If it reached Anthropic it may still be charged, and it is', 'Any that reached Anthropic may still be charged, and they are')} not in that figure.`);
  const others = [...seen.models].filter(([model]) => !asked(model));
  if (others.length) {
    const sum = others.reduce((total, [, k]) => total + k, 0);
    out.push(`${sum} ${plural(sum, 'answer', 'answers')} came from another model (${others.map(([model, k]) => `${named(model)}: ${k}`).join(', ')}), so the cost shown may be off.`);
  }
  out.push('The real charge is in your Anthropic Console.');
  return out;
}

const line = (r) => {
  const more = detail(r);
  return `${r.c.id} "${r.c.say}" (${r.c.covers}): expected ${plain(r.c.expect)}, came out ${plain(r.got)}.${more ? ` ${more}` : ''}`;
};

/**
 * Plain text for pasting to Claude: the made-up sentences and what came out of each, Claude's own words where it
 * answered with words, the counts, the tokens and their cost, the models that answered, the app version and the
 * date. Nothing of the person's, no error text from Anthropic or the browser, and never the key.
 */
export function reportText({ results, stopped = false, problem = null, total = CASES.length, seen, version = '', date = '' }) {
  const t = tally(results);
  const models = seen ? [...seen.models].map(([model, k]) => `${named(model)} (${k})`).join(', ') : '';
  const out = [
    'Làm Gì: check of how Claude reads days',
    `Date ${date || 'unknown'}. App ${version || 'unknown'}. Model asked for: ${MODEL}.${models ? ` Answered by: ${models}.` : ''}`,
    problem ? `The run ended early: ${problem.message}` : '',
    results.length ? headline(results, { stopped, total }) : 'No sentence was answered.',
    ...(seen ? costLines(seen) : []),
  ].filter(Boolean);
  const part = (title, list) => {
    if (list.length) out.push('', title, ...list.map(line));
  };
  part('Came out differently:', t.different);
  part('No answer:', t.unanswered);
  part('Judgement calls, not counted:', t.calls);
  const fine = results.filter((r) => !r.c.gray && r.same).map((r) => r.c.id);
  if (fine.length) out.push('', `As expected: ${fine.join(' ')}`);
  return out.join('\n');
}

// ---------- what the page shows ----------

/** Everything that did not come from this file goes through here before it is put on the page. */
export const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

let guess = null;
const about = () => (guess || (guess = estimate())).about;
const BACK = '<p class="fine back"><a class="link" href="./#ledger">Back to Làm Gì</a></p>';
const runButton = (words, main = true) => `<button${main ? ' class="primary"' : ''} type="button" data-act="run">${words} (about ${about()})</button>`;

/** Before the tap. */
export function readyView({ hasKey, online }) {
  const go = !hasKey
    ? `<div class="trouble" role="alert"><h2>No Claude key on this device</h2>
        <p>Open Làm Gì, go to the Ledger and set up Tell Claude. Then come back to this page.</p></div>`
    : !online
      ? `<div class="trouble" role="alert"><h2>No connection</h2><p>The check needs the internet. Nothing was sent.</p></div>
        <div class="stack">${runButton('Try again')}</div>`
      : `<div class="stack">${runButton('Run the check')}</div>
        <p class="fine">Nothing is sent until you tap.</p>`;
  return `
    <h1 class="over-title" tabindex="-1">Check how Claude reads days</h1>
    <p>Only your own days can be late, so the app has to know whether you named a day or Claude picked it. This shows whether Claude tells the two apart.</p>
    <ul class="facts">
      <li>${CASES.length} made-up sentences go to Claude in the same requests the app sends for yours, with the key saved on this device.</li>
      <li>None of your tasks are sent.</li>
      <li>It costs real money on your Anthropic account: about ${about()} by estimate, at the list price of Claude Sonnet in ${PRICE.asOf}.</li>
      <li>No real run has confirmed that estimate yet. Once the answers come to more than ${money(LIMIT)} the check stops by itself. Requests already sent can still be charged, so a run could come to about ${money(mostForRun())}.</li>
    </ul>
    ${go}
    ${BACK}`;
}

/** While it runs. */
export function runningView({ done }) {
  return `
    <h1 class="over-title" tabindex="-1">Checking</h1>
    <p class="clock" id="check-count" role="status">${Number(done)} of ${CASES.length}</p>
    <p class="fine">Keep this page open until it is done. Leaving it loses the run and what it cost.</p>
    <p class="fine">Up to three sentences are with Claude at a time. One that gets no answer may be asked again, so there can be more requests than sentences.</p>
    <div class="stack"><button type="button" data-act="stop">Stop</button></div>`;
}

const row = (r) => {
  const more = detail(r);
  return `
  <li>“${esc(r.c.say)}”
    <p class="fine">Expected: ${esc(plain(r.c.expect))}. Came out: ${esc(plain(r.got))}.${more ? ` ${esc(more)}` : ''}</p>
  </li>`;
};
const list = (title, results) => (results.length ? `<section><h2>${title}</h2><ul class="facts">${results.map(row).join('')}</ul></section>` : '');

// A run that ended itself is not a score, and its heading does not read like one.
const TITLE = { spent: `Stopped at the ${money(LIMIT)} limit` };
const TROUBLE = { offline: 'No connection', spent: `The cost passed ${money(LIMIT)}`, noanswer: 'Too many sentences got no answer', lost: 'Too many requests got no answer back' };
const HINT = { auth: 'To change it: on the Ledger in Làm Gì, remove the key from this device, then set Tell Claude up again.' };

/** After a run, however it ended. */
export function finishedView({ run, seen, copied = '', version = '', date = '' }) {
  const { results, stopped, problem, total } = run;
  const t = tally(results);
  const title = problem
    ? TITLE[problem.code] || 'The check did not finish'
    : stopped
      ? `Stopped after ${t.answered} of ${total}`
      : `${t.ok} of ${t.counted} as expected`;
  const report = reportText({ ...run, seen, version, date });
  return `
    <h1 class="over-title" tabindex="-1">${esc(title)}</h1>
    ${problem ? `<div class="trouble" role="alert"><h2>${TROUBLE[problem.code] || 'Claude could not be asked'}</h2><p>${esc(problem.message)}</p>${HINT[problem.code] ? `<p class="fine">${HINT[problem.code]}</p>` : ''}</div>` : ''}
    <p>${results.length ? esc(headline(results, { total })) : 'No sentence was answered.'}</p>
    ${list('Came out differently', t.different)}
    ${list('No answer', t.unanswered)}
    ${costLines(seen).map((words) => `<p class="fine">${esc(words)}</p>`).join('\n    ')}
    <div class="stack">
      <button class="primary" type="button" data-act="copy">Copy result</button>
      ${runButton('Run it again', false)}
    </div>
    <p class="fine" id="check-copied" role="status">${esc(copied)}</p>
    <details><summary>What gets copied</summary><pre id="check-report">${esc(report)}</pre></details>
    ${BACK}`;
}
