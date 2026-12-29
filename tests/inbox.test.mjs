// Thoughts from the brain dump page: kept on the phone, left in the inbox, taken in by the app, sorted once.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createOutbox, inboxId, readThought, thoughtText, INBOX } from '../js/inbox.js';
import { createStore } from '../js/data.js';
import { asTask, createSorter, sortRequest } from '../js/triage.js';
import { derive } from '../js/core.js';
import { listen } from '../dump/listen.js';
import { fakeGitHub } from './fake-github.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TODAY = '2026-12-29';
const NOON = new Date(`${TODAY}T12:00:00`);

function fakeStorage() {
  const map = new Map();
  return { map, full: false, getItem: (k) => (map.has(k) ? map.get(k) : null), setItem(k, v) { if (this.full) throw new Error('full'); map.set(k, String(v)); }, removeItem: (k) => map.delete(k) };
}
function phone(gh, { storage = fakeStorage(), now = () => NOON, ...o } = {}) {
  return { storage, box: createOutbox({ storage, fetch: gh.fetch, now, retryDelays: [20], ...o }) };
}
/** A device with the app itself on it. */
function app(gh, { now = () => NOON, storage = fakeStorage() } = {}) {
  const d = { arrived: [], storage };
  d.store = createStore({
    onChange() {}, settleMs: 5, away: () => Boolean(d.away), now, fetch: gh.fetch, storage,
    intake: { task: (t) => asTask(t.said, { today: TODAY, saidOn: t.day, side: 'personal' }), arrived: (t) => d.arrived.push(t) },
  });
  return d;
}
const inInbox = (gh) => [...gh.files.keys()].filter((p) => p.startsWith(`${INBOX}/`));
const until = async (ok) => {
  for (let i = 0; i < 200 && !ok(); i += 1) await sleep(5);
  assert.ok(ok(), String(ok));
};

// ---------- the phone ----------

test('a thought goes from the phone as one small file, and the phone never asks for the list', async () => {
  const gh = fakeGitHub();
  gh.add('Secret of the list', { day: TODAY });
  const { box, storage } = phone(gh);
  assert.deepEqual(await box.connect(gh.token), { ok: true });
  assert.equal(box.keep('  call the plumber tomorrow ', 'voice'), true);
  await box.send();
  const [path] = inInbox(gh);
  assert.match(path, /^inbox\/2026-12-\d\d-\d\d-\d\d-\d\d-[0-9a-f]{8}\.json$/);
  assert.deepEqual(JSON.parse(gh.files.get(path).text), { said: 'call the plumber tomorrow', at: NOON.toISOString(), day: TODAY, via: 'voice' });
  assert.equal(box.status.waiting, 0);
  const asked = gh.requests.map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(asked, ['GET /user', 'GET /repos/someone/lam-gi-data', `PUT /repos/someone/lam-gi-data/contents/${path}`], 'who am I, is it private, and the one file');
  assert.ok(gh.requests.at(-1).keepalive, 'it may outlive the page');
  assert.equal(gh.requests.at(-1).body.message, 'dump: 1 thought', 'the note on the save says nothing about it');
  assert.ok(![...storage.map.values()].some((v) => /plumber|Secret/.test(v)), 'once it is sent the phone does not know it any more');
});

test('without a connection it waits on the phone, also when the page is closed, and goes out once', async () => {
  const gh = fakeGitHub();
  const { box, storage } = phone(gh, { retryDelays: [100000] });
  await box.connect(gh.token);
  gh.offline = true;
  box.keep('one');
  box.keep('two');
  await box.send();
  assert.deepEqual([box.status.state, box.status.waiting], ['offline', 2]);
  gh.offline = false;
  const again = phone(gh, { storage }).box;
  await again.send();
  assert.deepEqual([again.status.state, again.status.waiting], ['idle', 0]);
  assert.deepEqual(inInbox(gh).map((p) => JSON.parse(gh.files.get(p).text).said).sort(), ['one', 'two']);
});

test('it tries again by itself, a lost answer makes no second copy, and a crowded moment is waited out', async () => {
  const gh = fakeGitHub();
  const { box } = phone(gh);
  await box.connect(gh.token);
  gh.loseNextReply = true;
  box.keep('said once');
  await until(() => box.status.waiting === 0);
  assert.equal(inInbox(gh).length, 1);
  assert.equal(gh.requests.filter((r) => r.method === 'PUT').length, 2, 'sent again, and GitHub said it has it');
  gh.fail = 409;
  box.keep('at the same moment as another save');
  await sleep(50);
  gh.fail = 0;
  await until(() => box.status.waiting === 0);
  assert.equal(inInbox(gh).length, 2);
});

test('a key that stopped working keeps the thought, and a new one for the same place sends it', async () => {
  const gh = fakeGitHub();
  const { box } = phone(gh);
  await box.connect(gh.token);
  gh.token = 'github_pat_new';
  box.keep('do not lose me');
  await box.send();
  assert.deepEqual([box.status.state, box.status.waiting], ['auth', 1]);
  assert.equal((await box.connect('github_pat_wrong')).ok, false);
  assert.equal(box.status.waiting, 1);
  assert.equal((await box.connect('github_pat_new')).ok, true);
  await until(() => box.status.waiting === 0);
  assert.equal(inInbox(gh).length, 1);
});

test('a key that may only read, or that lost the repository, asks for a new one too, and the thought is kept', async () => {
  for (const [what, value] of [['readOnly', true], ['visible', false]]) {
    const gh = fakeGitHub();
    const { box } = phone(gh);
    await box.connect(gh.token);
    const was = gh[what];
    gh[what] = value;
    box.keep('still here');
    await box.send();
    assert.deepEqual([box.status.state, box.status.waiting], ['auth', 1], what);
    gh[what] = was;
    await box.connect(gh.token);
    await until(() => box.status.waiting === 0);
    assert.equal(inInbox(gh).length, 1, what);
  }
});

test('a phone that is full says so, and a public repository or a wrong key is refused', async () => {
  const gh = fakeGitHub();
  const { box, storage } = phone(gh);
  assert.match((await box.connect('nonsense')).message, /did not accept that token/);
  gh.isPrivate = false;
  assert.match((await box.connect(gh.token)).message, /public repository/);
  assert.equal(box.connected, false);
  gh.isPrivate = true;
  await box.connect(gh.token);
  storage.full = true;
  assert.equal(box.keep('no room'), false);
  assert.equal(box.keep('   '), false);
});

// ---------- the file ----------

test('a file that is not in the form of the page is still a thought, and a strange day or clock is put right', () => {
  assert.deepEqual(readThought('just words\n', NOON), { said: 'just words', at: NOON.toISOString(), day: TODAY, via: 'typed' });
  assert.equal(readThought('{"other": 1}', NOON).said, '{"other": 1}');
  const t = { said: 'x', at: '2026-12-27T10:00:00.000Z', day: '2026-12-28', via: 'voice' };
  assert.deepEqual(readThought(thoughtText(t), NOON), t, 'a phone on the other side of the world is a day ahead');
  assert.equal(readThought(thoughtText({ ...t, day: '2027-03-01' }), NOON).day, '2026-12-27');
  assert.equal(readThought(thoughtText({ ...t, at: '2031-01-01T00:00:00.000Z' }), NOON).at, NOON.toISOString());
  assert.equal(inboxId({ name: '.gitkeep', sha: 'a' }), '');
  assert.equal(inboxId({ name: 'README.md', sha: 'a' }), '');
  assert.equal(inboxId({ name: 'my idea, two.txt', sha: 'abcdef0123' }), 't-my-idea-two-abcdef0');
  assert.notEqual(inboxId({ name: 'a.txt', sha: '1' }), inboxId({ name: 'a.txt', sha: '2' }), 'other words under an old name are another thought');
});

test('"tomorrow" means the day after it was said, and a day that has passed by now is nobody\'s promise', () => {
  const at = (said, saidOn) => { const { content, day, fixed } = asTask(said, { today: TODAY, saidOn, side: 'work' }); return [content, day, fixed]; };
  assert.deepEqual(at('call mum tomorrow'), ['call mum', '2026-12-30', true]);
  assert.deepEqual(at('call mum tomorrow', '2026-12-28'), ['call mum', TODAY, true]);
  assert.deepEqual(at('call mum tomorrow', '2026-12-20'), ['call mum', TODAY, false]);
  assert.deepEqual(at('call mum', '2026-12-20'), ['call mum', TODAY, false]);
  assert.deepEqual(at('call mum', '2026-12-30'), ['call mum', TODAY, false]);
  const ask = (on) => sortRequest({ taskId: 'x', said: 'call mum tomorrow', via: 'typed', on }, { rows: new Map(), today: TODAY, now: NOON }).text;
  assert.match(ask('2026-12-27'), /They wrote this down on Sunday, 2026-12-27\. A day they name, such as “tomorrow”, counts from that day\./);
  assert.doesNotMatch(ask(TODAY), /wrote this down on/);
  assert.doesNotMatch(ask(undefined), /wrote this down on/);
});

// ---------- the app takes it in ----------

test('the app puts it on the list, takes the file away only then, and hears of it once', async () => {
  const gh = fakeGitHub();
  gh.add('On the list', { day: TODAY });
  const { box } = phone(gh, { now: () => new Date(NOON - 3600000) });
  await box.connect(gh.token);
  box.keep('buy milk');
  await box.send();
  const d = app(gh);
  gh.requests.length = 0;
  await d.store.signIn(gh.token);
  const row = gh.find('buy milk');
  assert.ok(row, 'it is a row of the sheet');
  assert.equal(row.added_at, new Date(NOON - 3600000).toISOString(), 'from when it was said');
  assert.deepEqual(inInbox(gh), []);
  const order = gh.requests.map((r) => `${r.method} ${r.path.split('/contents/')[1] || ''}`).filter((r) => /^(PUT|DELETE)/.test(r)).map((r) => r.split('-')[0]);
  assert.deepEqual(order, ['PUT tasks.csv', 'DELETE inbox/2026'], 'first the sheet, then the file');
  assert.deepEqual(d.arrived.map((t) => [t.id, t.said]), [[row.id, 'buy milk']]);
  await d.store.refresh();
  assert.equal(d.arrived.length, 1);
  assert.equal(gh.items.filter((t) => t.content === 'buy milk').length, 1);
  assert.deepEqual(d.store.inbox, { waiting: 0, problem: '' });
});

test('two devices take it in at the same moment: one task, and one of them sorts it', async () => {
  const gh = fakeGitHub();
  const { box } = phone(gh);
  await box.connect(gh.token);
  for (const words of ['one', 'two', 'three']) box.keep(words);
  await until(() => box.status.waiting === 0);
  const [a, b] = [app(gh), app(gh)];
  await Promise.all([a.store.signIn(gh.token), b.store.signIn(gh.token)]);
  await a.store.refresh();
  await b.store.refresh();
  assert.deepEqual(gh.open().map((t) => t.content).sort(), ['one', 'three', 'two']);
  assert.deepEqual([...a.arrived, ...b.arrived].map((t) => t.said).sort(), ['one', 'three', 'two']);
  assert.deepEqual(inInbox(gh), []);
});

test('cut off between the list and the file, the next visit finishes it without a second copy', async () => {
  const gh = fakeGitHub();
  gh.put(`${INBOX}/by-hand.txt`, 'an idea from a shortcut');
  const d = app(gh);
  const { handle } = gh;
  gh.handle = (r) => (r.method === 'DELETE' ? null : handle(r)); // the answer never comes
  await d.store.signIn(gh.token);
  assert.equal(d.store.status.state, 'ok', 'the list itself is fine');
  assert.equal(gh.open().length, 1);
  gh.handle = handle;
  const next = app(gh, { storage: d.storage });
  await next.store.refresh();
  assert.deepEqual(inInbox(gh), []);
  assert.equal(gh.open().length, 1);
  assert.deepEqual(next.arrived.map((t) => t.said), ['an idea from a shortcut'], 'read again, so that it can be sorted');
});

test('finished before its file was taken away, it does not come back', async () => {
  const gh = fakeGitHub();
  gh.put(`${INBOX}/one.txt`, 'do it');
  const file = gh.files.get(`${INBOX}/one.txt`);
  const d = app(gh);
  await d.store.signIn(gh.token);
  d.store.close(d.store.items[0].id);
  await until(() => !d.store.outboxCount && d.store.status.state === 'ok');
  gh.files.set(`${INBOX}/one.txt`, file); // the phone sent it once more, because the first answer got lost
  await d.store.refresh();
  assert.equal(gh.open().length, 0);
  assert.deepEqual(inInbox(gh), []);
});

test('an app that is out of sight leaves the inbox alone, and a problem there is said without stopping the list', async () => {
  const gh = fakeGitHub();
  gh.put(`${INBOX}/one.txt`, 'wait for me');
  const d = app(gh);
  d.away = true;
  await d.store.signIn(gh.token);
  assert.equal(inInbox(gh).length, 1);
  d.away = false;
  const { handle } = gh;
  gh.handle = (r) => (r.path.endsWith('.txt') ? { status: 403, data: { message: 'no' }, headers: {} } : handle(r));
  await d.store.refresh();
  assert.equal(d.store.status.state, 'ok');
  assert.equal(d.store.inbox.waiting, 1);
  assert.match(d.store.inbox.problem, /may not change/);
  gh.handle = handle;
  await d.store.refresh();
  assert.deepEqual(d.store.inbox, { waiting: 0, problem: '' });
  assert.equal(gh.open().length, 1);
});

test('the one that took it in has Claude sort it, in the background and only once', async () => {
  const items = [{ id: 't-1', content: 'call mum', description: '', labels: ['personal'], status: 'open', due: { date: TODAY }, at: null }];
  const store = { signedIn: true, lessons: [], item: (id) => items.find((t) => t.id === id) || null, place() {}, get items() { return items; } };
  const asked = [];
  const assistant = { hasKey: true, answer: async (r) => { asked.push(r); throw Object.assign(new Error('later'), { code: 'offline' }); } };
  const sorter = createSorter({ assistant, store, view: () => ({ rows: derive(items, TODAY), lessons: [], today: TODAY, settings: null, zone: '' }), side: () => 'personal', storage: fakeStorage(), retryDelays: [100000], locks: null });
  sorter.arrive({ id: 't-1', said: 'call mum', via: 'voice', day: '2026-12-28' });
  assert.equal(asked.length, 0, 'not before the app starts sorting');
  sorter.arrive({ id: 't-1', said: 'call mum', via: 'voice', day: '2026-12-28' });
  sorter.arrive({ id: 't-gone', said: 'finished already' });
  sorter.run();
  await sleep(10);
  assert.equal(asked.length, 1);
  assert.match(asked[0].text, /said this out loud[\s\S]*call mum[\s\S]*wrote this down on Monday, 2026-12-28/);
  assert.deepEqual(sorter.entries.map((e) => [e.id, e.phone]), [['t-1', true]], 'marked, so that Home does not speak of it');
  sorter.clear(); // or its next try keeps the test run waiting
});

// ---------- talking ----------

function fakeSpeech(play) {
  const made = [];
  class Speech {
    constructor() { made.push(this); }
    start() { play(this, made.length); }
    stop() { this.stopped = true; }
    abort() { this.aborted = true; }
  }
  return { Speech, made };
}
const heard = (rec, words) => rec.onresult({ results: [[{ transcript: words }]] });
function talk(play, o = {}) {
  const t = { box: '', ends: [] };
  Object.assign(t, fakeSpeech(play));
  t.it = listen({ Speech: t.Speech, words: () => t.box, write: (w) => { t.box = w; }, end: (...a) => t.ends.push(a), deafMs: 40, stopMs: 20, lang: 'en-US', ...o });
  return t;
}

test('talking: a pause does not end it, silence does, and what was said is saved', async () => {
  const t = talk((rec, n) => setTimeout(() => { if (n < 3) heard(rec, `part ${n}`); rec.onend(); }, 1));
  await sleep(30);
  assert.equal(t.box, 'part 1 part 2');
  assert.deepEqual(t.ends, [['', '']]);
});

test('talking: a phone that starts to listen and then goes quiet does not leave them talking to nobody', async () => {
  const deaf = talk(() => {});
  await sleep(70);
  assert.equal(deaf.ends.length, 1);
  assert.match(deaf.ends[0][0], /Nothing came through\. Use the microphone on your keyboard/);
  assert.ok(deaf.made[0].aborted);
  const half = talk((rec) => setTimeout(() => heard(rec, 'half of it'), 1));
  await sleep(70);
  assert.deepEqual([half.box, half.ends], ['half of it', [['', '']]], 'what was heard counts');
  const stopped = talk((rec) => setTimeout(() => heard(rec, 'done'), 1), { deafMs: 5000 });
  await sleep(5);
  stopped.it.stop();
  await sleep(40);
  assert.deepEqual(stopped.ends, [['', '']], 'a tap ends it, also when the phone never says that it stopped');
});

test('talking: no voice on this phone is said once, and typing takes over without a word', async () => {
  const none = talk((rec) => { rec.onerror({ error: 'service-not-allowed' }); rec.onend(); });
  assert.deepEqual(none.ends, [['Voice does not work here. Use the microphone on your keyboard.', 'service-not-allowed']]);
  const typed = talk(() => {});
  typed.it.drop();
  await sleep(60);
  assert.deepEqual(typed.ends, []);
});

// ---------- the page and its files ----------

const at = (p) => new URL(`../dump/${p}`, import.meta.url);

test('the page can talk to GitHub only, and has no code for the list', () => {
  const html = readFileSync(at('index.html'), 'utf8');
  assert.match(html, /default-src 'none'; script-src 'self';.*connect-src 'self' https:\/\/api\.github\.com;/);
  const code = ['dump.js', 'listen.js', '../js/inbox.js'].map((f) => readFileSync(at(f), 'utf8')).join('\n');
  const parts = [...code.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(parts, ['../js/github.js', '../js/inbox.js', './github.js', './listen.js']);
  assert.doesNotMatch(code, /files\.read|files\.list|tasks\.csv'/);
});

// The phone keeps all files of the page under one name, and fetches them again only when that name changes.
test('the name of the saved files goes with what is in them', () => {
  const sw = readFileSync(at('sw.js'), 'utf8');
  const files = [...sw.slice(sw.indexOf('const FILES'), sw.indexOf('];')).matchAll(/'([^']+)'/g)].map((m) => m[1]);
  for (const f of ['dump.js', '../js/inbox.js', '../js/github.js', '../css/app.css']) assert.ok(files.includes(f), f);
  const hash = createHash('sha256');
  for (const f of files) hash.update(readFileSync(at(f === './' ? 'index.html' : f)));
  const name = `lam-gi-dump-${hash.digest('hex').slice(0, 8)}`;
  assert.ok(sw.includes(`const VERSION = '${name}';`), `a file of the page has changed: write '${name}' as VERSION in dump/sw.js`);
});
