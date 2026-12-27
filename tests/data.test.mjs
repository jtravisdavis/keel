// The saving code against a stand-in for GitHub, with no browser.
// These cover the moments where a task could go missing, appear twice, or be finished twice, and where the
// screen could say more than it knows: two devices at once, a lost answer, a dead token, a sheet broken by hand.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../js/data.js';
import { toCsv, fromCsv, project, shelvable } from '../js/sheet.js';
import { fakeGitHub, fakeTodoist } from './fake-github.mjs';

// Node has the Event class but no window to send events to. The store listens for the page being put
// away and brought back, so give it a stand-in where there is none.
if (typeof globalThis.dispatchEvent !== 'function') {
  const page = new EventTarget();
  for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent']) globalThis[name] = page[name].bind(page);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TODAY = '2026-12-24';
const TOMORROW = '2026-12-25';

function fakeStorage() {
  const map = new Map();
  return { map, getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
}

/** One device: its own storage, and a store that can be closed and opened again. */
function device(gh, { td = null, storage = fakeStorage(), clock = { ms: new Date(`${TODAY}T12:00:00`).getTime() }, ...options } = {}) {
  const d = { storage, clock, states: [] };
  const fetch = (url, init) => (String(url).includes('todoist.com') ? td.fetch(url, init) : gh.fetch(url, init));
  d.make = () => {
    d.store = createStore({ onChange: () => d.store && d.states.push(d.store.status.state), settleMs: 5, away: () => false, now: () => new Date((clock.ms += 1)), fetch, storage, ...options });
    return d.store;
  };
  d.join = (token = gh.token) => d.store.signIn(token);
  d.sync = (o) => d.store.refresh(o);
  d.has = (content) => d.store.items.some((x) => x.content === content);
  d.get = (content) => d.store.items.find((x) => x.content === content);
  d.make();
  return d;
}
const quiet = async (d) => {
  for (let i = 0; i < 400 && (d.store.outboxCount || d.store.status.state === 'syncing'); i += 1) await sleep(5);
};
const isWrite = ({ method }) => method === 'PUT';
const isRead = ({ method, path }) => method === 'GET' && path.endsWith('/tasks.csv');

// ---------- the ordinary day ----------

test('the first device starts the sheet, and what is typed becomes a row anyone can read', async () => {
  const gh = fakeGitHub();
  const d = device(gh);
  assert.equal((await d.join()).ok, true);
  assert.equal(d.store.status.state, 'ok');
  assert.equal(gh.files.size, 0, 'nothing is written before there is something to say');
  d.store.add({ content: 'Book flights, "cheap" ones', description: 'Two\nlines', labels: ['work'], day: TODAY, time: '09:00', minutes: 20, at: { urgent: 81, impact: 64, focus: 30, act: 95, work: 88, weight: 20, sure: 75, on: TODAY }, why: 'The price goes up tonight.' });
  await quiet(d);
  const row = gh.find('Book flights, "cheap" ones');
  assert.equal(row.description, 'Two\nlines');
  assert.equal(row.due.date, `${TODAY}T09:00:00`);
  const [head, first] = gh.files.get('tasks.csv').text.split('\n');
  assert.match(head, /^Task,Status,Side,Due,Time,Repeats.*,Urgent,Impact,Focus,Action,Work,Weight,Sure,Loss,Clock,Placed,/);
  assert.match(first, /^"Book flights, ""cheap"" ones",open,work,2026-12-24,09:00,,,20,,,,,,The price goes up tonight\./);
  assert.match(gh.writes()[0].body.message, /^app: 1 change \([0-9a-f]{8}\)$/, 'the note on the save says nothing about the task');
  assert.ok(![...gh.files.values()].some((f) => f.text.includes(gh.token)), 'the token is never written to the repository');
});

test('a first step, a bundle, a chosen day and what waiting costs are columns, and come back as they were', async () => {
  const gh = fakeGitHub();
  const d = device(gh);
  await d.join();
  const at = { urgent: 81, impact: 64, focus: 30, act: 95, work: 88, weight: 20, sure: 75, loss: 60, clock: 'cliff', on: TODAY };
  d.store.add({ content: 'Order the cake', labels: ['personal'], day: TOMORROW, fixed: true, step: 'Find the number, "again"', stepMinutes: 3, bundle: 'Party, 9 Jan', at });
  await quiet(d);
  const other = device(gh);
  await other.join();
  const t = other.get('Order the cake');
  assert.deepEqual([t.step, t.step_minutes, t.bundle, t.fixed, t.at], ['Find the number, "again"', 3, 'Party, 9 Jan', true, at]);
  // Typed by hand: any case, odd words, a number that is none.
  const [head] = gh.files.get('tasks.csv').text.split('\n');
  const cols = head.split(',');
  const cell = (o) => cols.map((c) => o[c] || '').join(',');
  const typed = fromCsv(`${head}\n${cell({ Task: 'A', 'Fixed day': 'YES', Clock: 'Cliff', Loss: '60', 'Step minutes': 'soon', Bundle: ' Party ' })}\n${cell({ Task: 'B', 'Fixed day': 'no', Clock: 'later' })}\n`);
  const [a, b] = [...typed.values()];
  assert.deepEqual([a.fixed, a.at.clock, a.at.loss, a.step_minutes, a.bundle], [true, 'cliff', 60, 0, 'Party']);
  assert.deepEqual([b.fixed, b.at ? b.at.clock : undefined], [false, undefined]);
});

test('a line added to the notes leaves what another device wrote there alone, and so does its Undo', async () => {
  const gh = fakeGitHub();
  const d = device(gh);
  await d.join();
  const id = d.store.add({ content: 'Paint the shed', labels: ['personal'], day: TODAY, description: 'Ask Dan' });
  await quiet(d);
  gh.offline = true;
  assert.equal(d.store.note(id, 'Also: in blue'), true);
  assert.equal(d.store.note(id, 'Also: in blue'), false, 'once is enough');
  gh.offline = false;
  gh.change(id, { description: 'Ask Dan or Priya' });
  await d.sync({ full: true });
  await quiet(d);
  assert.equal(gh.find('Paint the shed').description, 'Ask Dan or Priya\n\nAlso: in blue');
  gh.change(id, { description: `${gh.find('Paint the shed').description}\nDan says yes` });
  d.store.unnote(id, 'Also: in blue');
  await d.sync({ full: true });
  await quiet(d);
  assert.equal(gh.find('Paint the shed').description, 'Ask Dan or Priya\nDan says yes');
});

test('finishing one step leaves notes and steps from another device alone, and so does its Undo', async () => {
  const gh = fakeGitHub();
  const d = device(gh);
  await d.join();
  const id = d.store.add({ content: 'Write the report', labels: ['work'], day: TODAY, description: 'For the board', step: 'Open the old one', stepMinutes: 5 });
  await quiet(d);
  gh.offline = true;
  const undo = d.store.stepDone(id, '?');
  assert.deepEqual([d.get('Write the report').step, d.get('Write the report').description], ['?', 'For the board\nDone: Open the old one']);
  gh.offline = false;
  gh.change(id, { description: 'For the board. Budget is 40k, ask Priya' });
  await d.sync({ full: true });
  await quiet(d);
  assert.equal(gh.find('Write the report').description, 'For the board. Budget is 40k, ask Priya\nDone: Open the old one');
  gh.change(id, { description: `${gh.find('Write the report').description}\nPriya says yes` });
  await d.sync({ full: true });
  undo();
  await quiet(d);
  const t = gh.find('Write the report');
  assert.deepEqual([t.step, t.step_minutes, t.description], ['Open the old one', 5, 'For the board. Budget is 40k, ask Priya\nPriya says yes']);
  // A step written on another device since is not written over by an Undo here.
  const again = d.store.stepDone(id, '?');
  await quiet(d);
  gh.change(id, { step: 'Theirs' });
  await d.sync({ full: true });
  again();
  await quiet(d);
  assert.equal(gh.find('Write the report').step, 'Theirs');
  // One from here is: the next step was typed, and then Undo was tapped.
  const third = d.store.stepDone(id, '');
  d.store.update(id, { step: 'What I typed next' });
  third();
  await quiet(d);
  assert.equal(gh.find('Write the report').step, 'Theirs');
  // A line break typed into the cell by hand does not end up in the notes twice.
  const [h] = gh.files.get('tasks.csv').text.split('\n');
  const broken = [...fromCsv(`${h}\n${h.split(',').map((c) => ({ Task: 'A', 'First step': '"Two\nlines"' }[c] || '')).join(',')}\n`).values()][0];
  assert.equal(broken.step, 'Two lines');
  // Laid on twice it is the same as once.
  const rows = new Map([['x', { id: 'x', status: 'open', content: 'X', step: 'S', description: '' }]]);
  const op = { kind: 'step', id: 'x', done: 'S', next: '?', createdAt: `${TODAY}T10:00:00.000Z` };
  const once = project(rows, [op]);
  assert.deepEqual([...project(once, [op])], [...once]);
  assert.equal(d.store.stepDone('nobody'), null);
});

test('a bundle keeps its steps in order, and quick taps go out as one save', async () => {
  const gh = fakeGitHub();
  const d = device(gh);
  await d.join();
  const id = d.store.add({ content: 'Plan the trip', labels: ['personal'], day: TODAY });
  d.store.add({ content: 'Book', labels: ['personal'], parentId: id, order: 1 });
  d.store.add({ content: 'Pack', labels: ['personal'], parentId: id, order: 2 });
  d.store.update(id, { at: { impact: 73 } });
  await quiet(d);
  assert.equal(gh.writes().length, 1);
  assert.deepEqual(gh.items.map((x) => [x.content, x.parent_id, x.child_order]), [['Plan the trip', null, 0], ['Book', id, 1], ['Pack', id, 2]]);
  assert.equal(gh.find('Plan the trip').at.impact, 73);
});

test('finishing keeps the row as history, with its steps, and Undo brings all of it back as it was', async () => {
  const gh = fakeGitHub();
  const p = gh.add('Party', { day: TODAY, labels: ['personal'] });
  gh.add('Cake', { parent: p.id });
  gh.add('Music', { parent: p.id });
  const d = device(gh);
  await d.join();
  d.store.close(d.get('Music').id);
  await quiet(d);
  const snap = d.store.close(p.id);
  await quiet(d);
  assert.deepEqual(d.store.items, []);
  assert.deepEqual(gh.items.map((x) => x.status), ['done', 'done', 'done']);
  assert.ok(gh.find('Party').finished_at);
  d.store.restore(snap);
  await quiet(d);
  assert.deepEqual(gh.open().map((x) => x.content).sort(), ['Cake', 'Party'], 'the step that was done before stays done');
  assert.equal(gh.find('Party').finished_at, null);
});

test('a dropped task says so in the sheet, and Undo takes that back', async () => {
  const gh = fakeGitHub();
  const a = gh.add('Old idea', { day: TODAY, labels: ['work'] });
  const d = device(gh);
  await d.join();
  const snap = d.store.snapshot(a.id);
  d.store.update(a.id, { labels: ['work', 'dropped'] });
  d.store.close(a.id);
  await quiet(d);
  assert.equal(gh.find('Old idea').status, 'dropped');
  d.store.restore(snap);
  await quiet(d);
  assert.deepEqual([gh.find('Old idea').status, gh.find('Old idea').labels], ['open', ['work']]);
});

test('"Claude, do this" marks the task in the sheet, and never writes over what a Claude session has written', async () => {
  const gh = fakeGitHub();
  const SESSION = 'https://claude.ai/code/session_01AbCdEfGhJkLmNpQrStUv';
  const a = gh.add('Book the caterer', { day: TODAY, labels: ['work'] });
  const b = gh.add('Order the cake', { day: TODAY, labels: ['personal'] });
  const head = () => gh.files.get('tasks.csv').text.split('\n')[0];
  const d = device(gh);
  await d.join();
  d.store.update(b.id, { labels: ['work'] });
  await quiet(d);
  assert.ok(head().endsWith(',Id,Claude,Claude link'), 'any save from this version has both columns, with nobody having anything');
  assert.equal(d.store.hand(a.id), true);
  assert.equal(d.get('Book the caterer').handed, 'asked', 'on the screen at once');
  assert.equal(d.store.hand(a.id), false, 'a second tap adds nothing');
  await quiet(d);
  assert.ok(head().endsWith(',Id,Claude,Claude link'));
  assert.deepEqual([gh.find('Book the caterer').handed, gh.find('Book the caterer').handed_link, gh.find('Order the cake').handed], ['asked', '', '']);
  assert.equal(d.store.log[0].text, 'Hand "Book the caterer" to Claude');
  // A session takes it. The device learns that with its next look, and can open the session.
  gh.change(a.id, { handed: 'has', handed_link: SESSION });
  await d.sync();
  assert.deepEqual([d.get('Book the caterer').handed, d.get('Book the caterer').handed_link], ['has', SESSION]);
  assert.equal(d.store.hand(a.id), false, 'it is with Claude already');
  // Another device still shows a task as free, and its tap arrives after a session has written there: that stays.
  const late = device(gh);
  await late.join();
  assert.equal(late.store.hand(b.id), true);
  gh.change(b.id, { handed: 'plan', handed_link: SESSION }); // before the tap arrives
  await quiet(late);
  assert.deepEqual([gh.find('Order the cake').handed, gh.find('Order the cake').handed_link], ['plan', SESSION], 'laid over the newest sheet, "asked" goes only into an empty cell');
  // "Take it back" empties both cells, whatever stands there.
  assert.equal(d.store.unhand(a.id), true);
  await quiet(d);
  assert.deepEqual([gh.find('Book the caterer').handed, gh.find('Book the caterer').handed_link, gh.find('Book the caterer').status], ['', '', 'open']);
  assert.equal(d.store.unhand(a.id), false, 'nothing to take back');
  assert.ok(head().endsWith(',Id,Claude,Claude link'), 'the columns stay when the last cell is empty again');
  // Done: the mark and the address go with it, and Undo brings back neither, because only a session writes those.
  await late.sync();
  const snap = late.store.close(b.id);
  await quiet(late);
  assert.deepEqual([gh.find('Order the cake').status, gh.find('Order the cake').handed, gh.find('Order the cake').handed_link], ['done', '', '']);
  late.store.restore(snap);
  await quiet(late);
  assert.deepEqual([gh.find('Order the cake').status, gh.find('Order the cake').handed, gh.find('Order the cake').handed_link], ['open', '', '']);
  assert.deepEqual([d.store.trouble, late.store.trouble], [null, null]);
});

test('a repeating task moves to its next date, its steps start again, and Undo puts it back', async () => {
  const gh = fakeGitHub();
  const rent = gh.add('Pay rent', { day: '2026-12-22', time: '08:00', every: 'every 22nd', labels: ['personal'] });
  gh.add('Send the receipt', { parent: rent.id });
  const d = device(gh);
  await d.join();
  d.store.close(d.get('Send the receipt').id);
  await quiet(d);
  const snap = d.store.close(rent.id);
  await quiet(d);
  assert.equal(gh.find('Pay rent').due.date, '2027-01-22T08:00:00');
  assert.equal(gh.find('Pay rent').status, 'open');
  assert.equal(gh.find('Send the receipt').status, 'open');
  d.store.restore(snap);
  await quiet(d);
  assert.equal(gh.find('Pay rent').due.date, '2026-12-22T08:00:00');
  assert.equal(gh.find('Send the receipt').status, 'done');
});

test('a repeating rule the app cannot read never loses the task: it stays open and asks for a date', async () => {
  const gh = fakeGitHub();
  const a = gh.add('Water the plants', { day: TODAY, every: 'every full moon' });
  const d = device(gh);
  await d.join();
  d.store.close(a.id);
  await quiet(d);
  const row = d.get('Water the plants');
  assert.equal(row.due.date, null);
  assert.equal(gh.find('Water the plants').due.string, 'every full moon', 'the rule is kept');
  d.store.update(a.id, { due: { ...row.due, date: TOMORROW } });
  await quiet(d);
  assert.equal(gh.find('Water the plants').due.date, TOMORROW);
});

test('a second tap on Done changes nothing more', async () => {
  const gh = fakeGitHub();
  const rent = gh.add('Pay rent', { day: '2026-12-22', every: 'every 22nd' });
  const plain = gh.add('Call Sam', { day: TODAY });
  const d = device(gh);
  await d.join();
  assert.ok(d.store.close(plain.id));
  assert.equal(d.store.close(plain.id), null);
  await quiet(d);
  assert.equal(gh.find('Pay rent').due.date, '2026-12-22');
  assert.equal(gh.find('Call Sam').status, 'done');
  assert.ok(rent);
});

test('lessons are rows of their own: shared between devices, never counted as tasks, and gone when forgotten', async () => {
  const gh = fakeGitHub();
  const a = device(gh);
  await a.join();
  const first = a.store.learn('Kim is my sister.');
  a.store.learn('Fridays are for rest.');
  assert.equal(a.store.learn('kim is my sister.'), first, 'the same thing is not learned twice');
  await quiet(a);
  const b = device(gh);
  await b.join();
  assert.deepEqual(b.store.lessons.map((l) => l.text), ['Kim is my sister.', 'Fridays are for rest.']);
  assert.deepEqual(b.store.items, []);
  b.store.forget(b.store.lessons[0].id);
  await quiet(b);
  await a.sync();
  assert.deepEqual(a.store.lessons.map((l) => l.text), ['Fridays are for rest.']);
});

// ---------- two devices ----------

test('two devices change the sheet at the same moment and both changes are kept', async () => {
  const gh = fakeGitHub();
  gh.add('Shared', { day: TODAY, labels: ['work'] });
  const a = device(gh);
  await a.join();
  const b = device(gh);
  await b.join();
  b.store.add({ content: 'From the laptop', labels: ['work'], day: TODAY });
  await quiet(b);
  a.store.add({ content: 'From the phone', labels: ['work'], day: TODAY });
  a.store.update(a.get('Shared').id, { at: { impact: 90 } });
  await quiet(a);
  assert.deepEqual(gh.open().map((x) => x.content).sort(), ['From the laptop', 'From the phone', 'Shared']);
  assert.equal(gh.find('Shared').at.impact, 90);
  assert.ok(a.has('From the laptop'), 'and the phone shows the task from the laptop');
  assert.equal(a.store.trouble, null);
});

test('the same repeating task finished on two devices moves one step, not two', async () => {
  const gh = fakeGitHub();
  const rent = gh.add('Pay rent', { day: '2026-12-22', every: 'every 22nd' });
  const a = device(gh);
  await a.join();
  const b = device(gh);
  await b.join();
  b.store.close(rent.id);
  await quiet(b);
  a.store.close(rent.id);
  await quiet(a);
  assert.equal(gh.find('Pay rent').due.date, '2027-01-22');
});

test('an old answer right after a save does not bring the old list back', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY });
  const d = device(gh);
  await d.join();
  d.store.add({ content: 'Two', day: TODAY });
  await quiet(d);
  gh.slow = 2;
  await d.sync();
  assert.ok(d.has('Two'));
  d.store.add({ content: 'Three', day: TODAY });
  await quiet(d);
  assert.deepEqual(gh.open().map((x) => x.content), ['One', 'Two', 'Three']);
});

test('an older version brought back by hand on GitHub is taken', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY });
  const before = gh.files.get('tasks.csv');
  const d = device(gh);
  await d.join();
  d.store.close(d.get('One').id);
  await quiet(d);
  gh.files.set('tasks.csv', before); // the same text has the same version name
  d.clock.ms += 5 * 60000;
  await d.sync();
  assert.ok(d.has('One'));
});

test('two windows on one device do not drop each other\'s waiting changes', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY });
  const a = device(gh);
  await a.join();
  const b = device(gh, { storage: a.storage });
  gh.offline = true;
  a.store.add({ content: 'From window A', day: TODAY });
  b.store.add({ content: 'From window B', day: TODAY });
  await sleep(40);
  gh.offline = false;
  const later = device(gh, { storage: a.storage }); // both windows are closed, the app is opened again
  await later.sync();
  assert.deepEqual(gh.open().map((x) => x.content).sort(), ['From window A', 'From window B', 'One']);
});

// ---------- when the line is bad ----------

test('with no connection changes wait on the device, survive a restart, and are saved exactly once', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY });
  const d = device(gh);
  await d.join();
  gh.offline = true;
  d.store.add({ content: 'Typed on the train', day: TODAY });
  await sleep(30);
  assert.equal(d.store.trouble.state, 'offline');
  assert.equal(d.store.outboxCount, 1);
  d.make();
  assert.ok(d.has('Typed on the train'));
  assert.equal(d.store.trouble.state, 'offline', 'a restart does not turn trouble into "all in place"');
  gh.offline = false;
  await d.sync();
  await d.sync();
  assert.equal(gh.items.filter((x) => x.content === 'Typed on the train').length, 1);
  assert.equal(d.store.trouble, null);
});

test('when the answer to a save is lost, nothing is added, finished or moved twice', async () => {
  const gh = fakeGitHub();
  const rent = gh.add('Pay rent', { day: '2026-12-22', every: 'every 22nd' });
  const call = gh.add('Call Sam', { day: TODAY });
  const d = device(gh);
  await d.join();
  gh.loseNextReply = true;
  d.store.close(rent.id);
  d.store.close(call.id);
  d.store.add({ content: 'New one', day: TODAY });
  await sleep(40);
  assert.equal(gh.find('Pay rent').due.date, '2027-01-22', 'it did arrive');
  assert.equal(d.store.outboxCount, 3, 'but the device cannot know that');
  d.make();
  await d.sync();
  assert.equal(d.store.outboxCount, 0);
  assert.equal(gh.find('Pay rent').due.date, '2027-01-22');
  assert.equal(gh.items.filter((x) => x.content === 'New one').length, 1);
  assert.equal(gh.find('Call Sam').status, 'done');
});

test('a change made while a sync is running stays on the screen and goes out with that sync', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY });
  const d = device(gh);
  await d.join();
  const hold = gh.hold(isRead);
  const running = d.sync({ full: true });
  await hold.arrived;
  d.store.add({ content: 'Typed mid-sync', day: TODAY });
  gh.add('From elsewhere', { day: TODAY });
  hold.release();
  await running;
  await quiet(d);
  assert.ok(d.has('Typed mid-sync') && d.has('From elsewhere'));
  assert.ok(gh.find('Typed mid-sync') && gh.find('From elsewhere'));
});

test('a change made while a save is on its way is not lost', async () => {
  const gh = fakeGitHub();
  const d = device(gh);
  await d.join();
  const hold = gh.hold(isWrite);
  const id = d.store.add({ content: 'First words', day: TODAY });
  await hold.arrived;
  d.store.update(id, { content: 'Better words' });
  hold.release();
  await quiet(d);
  assert.deepEqual(gh.items.map((x) => x.content), ['Better words']);
  assert.equal(d.store.items.length, 1);
});

test('an answer that was cut off is a lost connection, never an empty list', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY });
  const d = device(gh);
  await d.join();
  gh.add('Two', { day: TODAY });
  gh.cutNextAnswer = true;
  await d.sync();
  assert.equal(d.store.trouble.state, 'offline');
  assert.ok(d.has('One'));
  await d.sync();
  assert.ok(d.has('Two'));
});

test('a request that gets no answer is given up on, and the change goes out on the next try', async () => {
  const gh = fakeGitHub();
  const d = device(gh, { timeoutMs: 60 });
  await d.join();
  const hold = gh.hold(isWrite);
  d.store.add({ content: 'Slow line', day: TODAY });
  await hold.arrived;
  await sleep(100);
  assert.equal(d.store.trouble.state, 'offline');
  assert.match(d.store.trouble.message, /too long/);
  hold.release();
  await sleep(10);
  await d.sync();
  assert.equal(gh.items.filter((x) => x.content === 'Slow line').length, 1);
});

test('after a failed sync the app tries again by itself, and stops once one works', async () => {
  const gh = fakeGitHub();
  const d = device(gh, { retryDelays: [10, 20, 30] });
  await d.join();
  gh.offline = true;
  d.store.add({ content: 'Waiting for signal', day: TODAY });
  await sleep(80);
  assert.equal(gh.find('Waiting for signal'), undefined);
  gh.offline = false;
  await quiet(d);
  assert.ok(gh.find('Waiting for signal'));
  const n = gh.requests.length;
  await sleep(80);
  assert.equal(gh.requests.length, n);
});

test('a busy GitHub is a passing problem', async () => {
  const gh = fakeGitHub();
  const d = device(gh);
  await d.join();
  gh.fail = 403;
  gh.failMessage = 'You have exceeded a secondary rate limit';
  await d.sync();
  assert.equal(d.store.trouble.state, 'offline');
  gh.fail = 503;
  await d.sync();
  assert.equal(d.store.trouble.state, 'offline');
  gh.fail = 0;
  await d.sync();
  assert.equal(d.store.trouble, null);
});

test('putting the app away sends what is waiting at once, in a way that outlives the page', async () => {
  const gh = fakeGitHub();
  let away = false;
  const d = device(gh, { settleMs: 5000, away: () => away });
  await d.join();
  d.store.add({ content: 'Last thing before the lock screen', day: TODAY });
  assert.equal(gh.writes().length, 0);
  away = true;
  await d.store.sendNow();
  assert.ok(gh.find('Last thing before the lock screen'));
  assert.equal(gh.writes()[0].keepalive, true);
  away = false;
  d.store.add({ content: 'In plain sight', day: TODAY });
  await d.store.sendNow();
  assert.equal(gh.writes()[1].keepalive, false);
});

test('nothing new means nothing is downloaded again', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY });
  const d = device(gh);
  await d.join();
  await d.sync();
  assert.ok(gh.reads().at(-1).etag, 'the device says which version it has');
  assert.equal(d.store.trouble, null);
  gh.add('Two', { day: TODAY });
  await d.sync();
  assert.ok(d.has('Two'));
});

// ---------- the sheet itself ----------

test('a sheet broken by hand is never written over, and works again once it is mended', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY });
  const d = device(gh);
  await d.join();
  const good = gh.files.get('tasks.csv').text;
  const broken = `${good}"never closed,open,,,,\n`;
  gh.put('tasks.csv', broken);
  d.store.add({ content: 'Typed meanwhile', day: TODAY });
  await sleep(60);
  assert.equal(gh.files.get('tasks.csv').text, broken);
  assert.equal(d.store.trouble.state, 'error');
  assert.match(d.store.trouble.message, /cannot be read: a quotation mark is never closed\. Nothing is written over it/);
  assert.ok(d.has('One') && d.has('Typed meanwhile'), 'the device still shows its copy');
  gh.put('tasks.csv', good);
  await d.sync();
  assert.deepEqual(gh.open().map((x) => x.content), ['One', 'Typed meanwhile']);
});

test('a sheet without its columns, or with a short row, is refused with the row that is wrong', () => {
  assert.throws(() => fromCsv('hello\nworld\n'), /the column "Task" is missing/);
  assert.throws(() => fromCsv('Task,Status,Id\nOne,open,a\nTwo,open\n'), /row 3 has 2 cells and needs 3/);
});

test('a row typed into the sheet by hand becomes a task, and every device calls it the same', async () => {
  const gh = fakeGitHub();
  gh.put('tasks.csv', 'Task,Status,Side,Impact,Due,Id,Colour\nBuy milk,,personal,80,2026-12-24,,blue\nBuy milk,open,personal,,,,\n,,,,,,\n');
  const a = device(gh);
  await a.join();
  const b = device(gh);
  await b.join();
  assert.deepEqual(a.store.items.map((x) => x.id), b.store.items.map((x) => x.id));
  assert.equal(new Set(a.store.items.map((x) => x.id)).size, 2);
  const [milk] = a.store.items;
  assert.deepEqual([milk.at, milk.due.date, milk.labels], [{ impact: 80 }, TODAY, ['personal']]);
  a.store.close(milk.id);
  await quiet(a);
  assert.match(gh.files.get('tasks.csv').text, /blue/, 'a column added by hand is kept');
  await b.sync();
  assert.equal(b.store.items.length, 1);
});

test('a sheet deleted by hand is put back from the device', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY });
  const d = device(gh);
  await d.join();
  gh.files.delete('tasks.csv');
  await d.sync();
  assert.ok(gh.find('One'));
  assert.ok(d.has('One'));
  assert.match(d.store.log[0].text, /put its copy back/);
});

test('a token that has lost the repository is not mistaken for an empty list', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY });
  const d = device(gh);
  await d.join();
  gh.visible = false;
  await d.sync({ full: true });
  assert.equal(d.store.trouble.state, 'auth');
  assert.ok(d.has('One'));
  gh.visible = true;
  await d.sync();
  assert.equal(d.store.trouble, null);
});

test('finished tasks move to the file of their year, and none is lost on the way', async () => {
  const gh = fakeGitHub();
  gh.add('Open one', { day: TODAY });
  gh.edit((rows) => {
    for (let i = 0; i < 30; i += 1) {
      const at = i < 5 ? '2025-12-30T10:00:00.000Z' : i < 28 ? '2026-10-01T10:00:00.000Z' : '2026-12-20T10:00:00.000Z';
      rows.set(`f${i}`, { id: `f${i}`, content: `Finished ${i}`, status: 'done', checked: true, labels: [], added_at: at, updated_at: at, finished_at: at });
    }
  });
  const d = device(gh);
  await d.join();
  await quiet(d);
  assert.deepEqual(gh.items.map((x) => x.content), ['Open one', 'Finished 28', 'Finished 29'], 'recent ones stay');
  assert.equal(gh.rows('finished-2025.csv').size, 5);
  assert.equal(gh.rows('finished-2026.csv').size, 23);
  const n = gh.requests.length;
  await d.sync();
  assert.ok(gh.requests.length - n <= 2, 'and it does not happen again and again');
});

test('when writing the year file fails, nothing leaves the sheet', async () => {
  const gh = fakeGitHub();
  gh.edit((rows) => {
    for (let i = 0; i < 26; i += 1) rows.set(`f${i}`, { id: `f${i}`, content: `Finished ${i}`, status: 'done', checked: true, labels: [], finished_at: '2026-10-01T10:00:00.000Z' });
  });
  gh.readOnly = true;
  const d = device(gh);
  await d.join();
  assert.equal(gh.items.length, 26);
  assert.equal(d.store.trouble.state, 'auth');
});

// ---------- tokens ----------

test('a wrong token, a public repository and a missing one are refused, and nothing is kept', async () => {
  const gh = fakeGitHub();
  const d = device(gh);
  assert.match((await d.join('github_pat_wrong')).message, /did not accept that token/);
  assert.match((await d.join('has a space')).message, /does not look like/);
  assert.match((await d.join('')).message, /Paste the access token/);
  assert.match((await d.store.signIn(gh.token, 'other')).message, /cannot see someone\/other/);
  gh.isPrivate = false;
  assert.match((await d.join()).message, /public repository/);
  gh.offline = true;
  assert.match((await d.join()).message, /No connection/);
  assert.equal(d.store.signedIn, false);
  assert.equal(d.storage.map.size, 0);
});

test('a token that stopped working is replaced without losing what was waiting', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY });
  const d = device(gh);
  await d.join();
  gh.token = 'github_pat_new';
  d.store.add({ content: 'Typed with a dead token', day: TODAY });
  await sleep(40);
  assert.equal(d.store.trouble.state, 'auth');
  const no = await d.store.replaceToken('github_pat_mistyped');
  assert.deepEqual([no.ok, no.swapped], [false, false]);
  assert.equal(d.store.outboxCount, 1);
  const yes = await d.store.replaceToken('  github_pat_new\n');
  assert.equal(yes.ok, true);
  assert.ok(gh.find('Typed with a dead token'));
  assert.equal(JSON.parse(d.storage.getItem('keel.gh.v1')).token, 'github_pat_new');
});

test('a token that may only read is reported, and the change is kept', async () => {
  const gh = fakeGitHub();
  gh.readOnly = true;
  const d = device(gh);
  await d.join();
  d.store.add({ content: 'Cannot be written', day: TODAY });
  await sleep(40);
  assert.equal(d.store.trouble.state, 'auth');
  assert.match(d.store.trouble.message, /may not change/);
  assert.equal(d.store.outboxCount, 1);
});

test('disconnecting in the middle of a save or a read leaves nothing behind', async () => {
  for (const match of [isWrite, isRead]) {
    const gh = fakeGitHub();
    gh.add('One', { day: TODAY });
    const d = device(gh);
    await d.join();
    const hold = gh.hold(match);
    if (match === isWrite) d.store.add({ content: 'Half way', day: TODAY });
    else d.sync({ full: true });
    await hold.arrived;
    d.store.signOut();
    hold.release();
    await sleep(30);
    assert.equal(d.store.signedIn, false);
    assert.equal(d.store.status.state, 'signedout');
    assert.deepEqual(d.store.items, []);
    assert.equal(d.storage.map.size, 0);
  }
});

test('the sample tasks stay in memory and never reach the network', async () => {
  const gh = fakeGitHub();
  const d = device(gh);
  await d.store.startDemo();
  assert.ok(d.store.items.length > 20);
  d.store.close(d.get('Pay rent').id);
  await quiet(d);
  assert.ok(d.get('Pay rent').due.date > TODAY);
  assert.equal(gh.requests.length, 0);
  d.make();
  assert.equal(d.store.isDemo, true);
  d.store.signOut();
  assert.equal(d.storage.map.size, 0);
});

// ---------- a save that arrived without its answer, and what others did since ----------

test('a save whose answer was lost is found again, so nothing the other device did since is undone', async () => {
  const gh = fakeGitHub();
  const report = gh.add('Report', { day: TODAY });
  const phone = device(gh);
  await phone.join();
  const laptop = device(gh);
  await laptop.join();
  gh.loseNextReply = true;
  phone.store.update(report.id, { due: { date: TOMORROW } });
  await sleep(40);
  assert.equal(phone.store.outboxCount, 1);
  await laptop.sync();
  laptop.store.update(report.id, { due: { date: '2026-12-31' } });
  await quiet(laptop);
  phone.make(); // the phone was put away and is opened again
  const before = gh.writes().length;
  await phone.sync();
  assert.equal(gh.find('Report').due.date, '2026-12-31');
  assert.equal(phone.get('Report').due.date, '2026-12-31');
  assert.equal(phone.store.outboxCount, 0);
  assert.equal(gh.writes().length, before, 'and nothing is saved a second time');
});

test('a save that never arrived is not taken for one that did', async () => {
  const gh = fakeGitHub();
  const report = gh.add('Report', { day: TODAY });
  const d = device(gh);
  await d.join();
  gh.offline = true;
  d.store.update(report.id, { due: { date: TOMORROW } });
  await sleep(40);
  gh.offline = false;
  await d.sync();
  assert.equal(gh.find('Report').due.date, TOMORROW);
});

/** The changes of one save laid over the sheet, then something else happens, then the same changes come again. */
function again(start, ops, meanwhile = []) {
  return [...project(project(project(fromCsv(start), ops), meanwhile), ops).values()];
}
const T = (n) => `2026-12-24T10:0${n}:00.000Z`;

test('the same change laid on twice never undoes what came between, even when the first try cannot be found', () => {
  const start = 'Task,Status,Due,Repeats,Step of,Id\nReport,open,2026-12-24,,,a\nPay rent,open,2026-12-22,every 22nd,,r\nSend the receipt,open,,,r,s\nWater plants,open,,every 3 days,,w\n';
  const [report, rent] = [...fromCsv(start).values()];
  const close = (id, n, more = {}) => ({ kind: 'close', id, uuid: `c${id}${n}`, createdAt: T(n), today: TODAY, dueBefore: null, ...more });
  const undo = (row, n) => ({ kind: 'back', id: row.id, uuid: `b${n}`, createdAt: T(n), rows: [row] });
  const row = (rows, id) => rows.find((t) => t.id === id);

  let rows = again(start, [close('a', 1), undo(report, 2), close('r', 1, { dueBefore: '2026-12-22' }), undo(rent, 2)], [close('a', 5), close('r', 5, { dueBefore: '2026-12-22' })]);
  assert.equal(row(rows, 'a').status, 'done', 'an old Undo does not reopen a task that was finished later');
  assert.equal(row(rows, 'r').due.date, '2027-01-22', 'nor bring back an old date');

  rows = again(start, [close('s', 1), close('r', 2, { dueBefore: '2026-12-22' })]);
  assert.deepEqual([row(rows, 'r').due.date, row(rows, 's').status], ['2027-01-22', 'open'], 'a step does not start the next round finished');

  rows = again(start, [close('w', 1)]);
  assert.equal(row(rows, 'w').due.date, '2026-12-27', 'a repeating task without a date is not finished twice');
});

test('an Undo still works when the task was changed elsewhere in between', () => {
  const start = 'Task,Status,Due,Id\nReport,open,2026-12-24,a\n';
  const [report] = [...fromCsv(start).values()];
  const rows = project(fromCsv(start), [
    { kind: 'close', id: 'a', uuid: '1', createdAt: T(1), today: TODAY, dueBefore: null },
    { kind: 'update', id: 'a', uuid: '2', createdAt: T(4), args: { content: 'Report, final' } },
    { kind: 'back', id: 'a', uuid: '3', createdAt: T(2), rows: [report] },
  ]);
  assert.deepEqual([rows.get('a').status, rows.get('a').content], ['open', 'Report, final']);
});

test('a finish still counts when another device only moved the date', async () => {
  const gh = fakeGitHub();
  const rent = gh.add('Pay rent', { day: '2026-12-22', every: 'every 22nd' });
  const a = device(gh);
  await a.join();
  const b = device(gh);
  await b.join();
  b.store.update(rent.id, { due: { ...b.get('Pay rent').due, date: TODAY } });
  await quiet(b);
  a.store.close(rent.id);
  await quiet(a);
  assert.equal(gh.find('Pay rent').due.date, '2027-01-22');
});

test('one old answer does not make the newest sheet look old', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY });
  const d = device(gh);
  await d.join();
  gh.add('Two', { day: TODAY });
  gh.add('Three', { day: TODAY });
  await d.sync();
  gh.slow = 1;
  await d.sync({ full: true });
  await d.sync();
  assert.ok(d.has('Three'));
});

// ---------- two windows on one device ----------

test('what was typed in a window that is closed goes out from the window that stays', async () => {
  const gh = fakeGitHub();
  const a = device(gh, { settleMs: 5000 });
  await a.join();
  const b = device(gh, { storage: a.storage });
  await b.sync();
  a.store.add({ content: 'Typed in A', day: TODAY }); // and A is closed
  await b.sync();
  assert.ok(gh.find('Typed in A'));
  assert.ok(b.has('Typed in A'));
});

test('a window that wakes up does not send again what another window has sent', async () => {
  const gh = fakeGitHub();
  const report = gh.add('Report', { day: TODAY });
  const a = device(gh);
  await a.join();
  gh.offline = true;
  a.store.update(report.id, { due: { date: TOMORROW } });
  await sleep(40);
  gh.offline = false;
  const c = device(gh, { storage: a.storage });
  await c.sync();
  c.store.update(report.id, { due: { date: '2026-12-31' } });
  await quiet(c);
  await a.sync();
  assert.equal(gh.find('Report').due.date, '2026-12-31');
  assert.deepEqual([a.store.outboxCount, a.get('Report').due.date], [0, '2026-12-31']);
});

test('disconnecting in one window disconnects the other, and nothing comes back on the device', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  td.add('One', { day: TODAY });
  const a = oldDevice(gh, td);
  await a.sync();
  const b = device(gh, { td, storage: a.storage });
  await b.sync();
  a.store.stopCopying();
  await quiet(a);
  b.clock.ms += 3600000;
  await b.sync({ full: true });
  assert.equal(b.store.todoist, null);
  assert.equal([...a.storage.map.values()].some((v) => v.includes(td.token)), false);
  a.store.signOut();
  b.store.add({ content: 'Too late', day: TODAY });
  await b.sync();
  assert.equal(b.store.signedIn, false);
  assert.equal(a.storage.map.size, 0);
});

test('a window with an older copy does not put it in place of the newer one', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY });
  const a = device(gh);
  await a.join();
  const b = device(gh, { storage: a.storage, clock: a.clock });
  await b.sync();
  a.store.add({ content: 'Two', day: TODAY });
  await quiet(a);
  gh.offline = true;
  await b.sync();
  assert.ok(device(gh, { storage: a.storage }).has('Two'));
});

test('a device with no room left still shows and sends what is typed', async () => {
  const gh = fakeGitHub();
  const d = device(gh);
  await d.join();
  d.storage.setItem = () => {
    throw new Error('QuotaExceededError');
  };
  d.store.add({ content: 'No room', day: TODAY });
  assert.ok(d.has('No room'));
  await quiet(d);
  assert.ok(gh.find('No room'));
});

test('a device the older version left looking at the samples can be connected for good', async () => {
  const gh = fakeGitHub();
  gh.add('Real task', { day: TODAY });
  const storage = fakeStorage();
  storage.setItem('keel.token', 'demo');
  const d = device(gh, { storage });
  assert.equal(d.store.isDemo, true);
  await d.join();
  d.make();
  assert.equal(d.store.isDemo, false);
  assert.ok(d.has('Real task'));
});

// ---------- cells typed by hand ----------

test('dates, times and words typed by hand are understood, and what is not goes to the notes', () => {
  const rows = [...fromCsv([
    'Task,Status,Impact,Due,Time,Deadline,Minutes,Notes,Id',
    'A,,,2027-1-5,9:00,1/9/2027,30 min,,a',
    'B,To do,72,12/31/2026 2:30 PM,,,1.5 hours,,b',
    'C,Complete,,,,,,,c',
    'D,waiting,soon,next week,9am,31/12/2026,a while,Mine,d',
    ',,,2026-12-30,,,,only a note,',
    ',,,,,,,,',
  ].join('\n')).values()];
  assert.equal(rows.length, 5);
  const [a, b, c, d, e] = rows;
  assert.deepEqual([a.due.date, a.deadline.date, a.duration.amount, a.description], ['2027-01-05T09:00:00', '2027-01-09', 30, '']);
  assert.deepEqual([b.status, b.at, b.due.date, b.duration.amount], ['open', { impact: 72 }, '2026-12-31T14:30:00', 90]);
  assert.equal(c.status, 'done');
  assert.deepEqual([d.status, d.due], ['open', null]);
  assert.equal(d.description, 'Mine\nStatus: waiting\nDue: next week\nTime: 9am\nDeadline: 31/12/2026\nMinutes: a while\nImpact: soon');
  assert.deepEqual([e.content, e.due.date, e.description], ['Untitled', '2026-12-30', 'only a note']);
  const text = toCsv(new Map(rows.map((t) => [t.id, t])));
  assert.equal(toCsv(fromCsv(text)), text, 'and it is said once, not again at every save');
});

// ---------- the files beside the sheet ----------

test('steps of a finished step stay in the sheet while the task above them is open', () => {
  const at = '2026-10-01T10:00:00.000Z';
  const rows = fromCsv(`Task,Status,Step of,Finished,Id\nMonthly report,open,,,top\nNumbers,done,top,${at},mid\nAsk Kim,done,mid,${at},low\nOther,done,,${at},x\n`);
  assert.deepEqual(shelvable(rows, '2026-12-01').map((t) => t.id), ['x']);
});

test('a year file broken by hand holds up nothing, and one over 1 MB is still read', async () => {
  for (const big of [false, true]) {
    const gh = fakeGitHub();
    gh.edit((rows) => {
      for (let i = 0; i < 30; i += 1) rows.set(`f${i}`, { id: `f${i}`, content: `Finished ${i}`, status: 'done', checked: true, labels: [], finished_at: '2026-10-01T10:00:00.000Z' });
    });
    if (big) {
      gh.put('finished-2026.csv', toCsv(new Map([['old', { id: 'old', content: 'x'.repeat(9000), status: 'done', checked: true, finished_at: '2026-09-01T10:00:00.000Z' }]])));
      gh.bigFrom = 8000;
    } else gh.put('finished-2026.csv', 'Task,Status,Id\n"broken');
    const d = device(gh);
    await d.join();
    await quiet(d);
    assert.equal(d.store.trouble, null);
    if (big) assert.equal(gh.rows('finished-2026.csv').size, 31);
    else {
      assert.equal(gh.items.length, 30);
      assert.match(d.store.log[0].text, /finished-2026\.csv on GitHub cannot be read/);
    }
  }
});

// ---------- moving out of Todoist ----------

/** A device as the version before this one left it. */
function oldDevice(gh, td, { outbox = [], failed = [], idmap = {}, connected = true } = {}) {
  const storage = fakeStorage();
  storage.setItem('keel.token', td.token);
  storage.setItem('keel.cache.v1', JSON.stringify({ items: {}, syncToken: 'v3' }));
  storage.setItem('keel.outbox.v1', JSON.stringify(outbox));
  storage.setItem('keel.failed.v1', JSON.stringify(failed));
  storage.setItem('keel.idmap.v1', JSON.stringify(idmap));
  if (connected) storage.setItem('keel.gh.v1', JSON.stringify({ token: gh.token, owner: 'someone', repo: 'lam-gi-data', branch: 'main' }));
  return device(gh, { td, storage });
}

test('the first start copies every open task from Todoist, whole, and changes nothing there', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  const trip = td.add('Plan the trip', { day: TODAY, time: '09:00', labels: ['personal', 'deep'], priority: 4, minutes: 45, deadline: '2027-01-10', description: 'Line one\nLine two', comment: 'Why now: flights go up.' });
  td.add('Pack', { parent: trip.id, order: 1 });
  td.add('Pay rent', { day: '2027-01-22', every: 'every month on the 22nd starting Jan 22 2027', comment: 'Ask about the heating' });
  td.add('No date');
  td.add('Already done').checked = true;
  const d = oldDevice(gh, td);
  await d.sync();
  assert.deepEqual(gh.items.map((x) => x.content), ['Plan the trip', 'Pack', 'Pay rent', 'No date']);
  const row = gh.find('Plan the trip');
  assert.deepEqual([row.id, row.due.date, row.labels, row.at, row.duration.amount, row.deadline.date, row.description, row.why], [trip.id, `${TODAY}T09:00:00`, ['personal', 'deep'], { urgent: 80, impact: 85, sure: 30 }, 45, '2027-01-10', 'Line one\nLine two', 'flights go up.']);
  assert.equal(gh.find('Pack').parent_id, trip.id);
  assert.equal(gh.find('Pay rent').comments, 'Ask about the heating');
  assert.match(d.store.log.map((l) => l.text).join(), /Copied 4 tasks from Todoist/);
  d.store.close('td3');
  await quiet(d);
  assert.equal(gh.find('Pay rent').due.date, '2027-02-22');
  assert.ok(!gh.files.get('tasks.csv').text.includes(td.token) && !gh.files.get('copied-from-todoist.json').text.includes(td.token));
  assert.equal(d.storage.getItem('keel.outbox.v1'), null, 'what the older version left is cleared');
});

test('tasks are copied once: not again after a restart, by a second device, or after they were finished', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  td.add('One', { day: TODAY });
  td.add('Two', { day: TODAY });
  const a = oldDevice(gh, td);
  await a.sync();
  a.store.close('td1');
  await quiet(a);
  a.make();
  a.clock.ms += 3600000;
  await a.sync({ full: true });
  const b = oldDevice(gh, td);
  await b.sync();
  assert.deepEqual(gh.items.map((x) => [x.content, x.status]), [['Two', 'open'], ['One', 'done']]);
  assert.deepEqual(b.store.items.map((x) => x.content), ['Two']);
});

test('a task another helper adds to Todoist later still arrives, once, until that is switched off', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  td.add('One', { day: TODAY });
  const d = oldDevice(gh, td);
  await d.sync();
  td.add('From a call', { day: TODAY, added_at: '2026-12-24T17:00:00.000000Z' });
  await d.sync();
  assert.equal(d.has('From a call'), false, 'Todoist is not asked every minute');
  d.clock.ms += 11 * 60000;
  await d.sync();
  assert.ok(gh.find('From a call'));
  d.clock.ms += 11 * 60000;
  await d.sync();
  assert.equal(gh.items.length, 2);
  d.store.stopCopying();
  await quiet(d);
  const n = td.requests.length;
  td.add('Too late', { day: TODAY, added_at: '2026-12-24T19:00:00.000000Z' });
  await d.sync({ full: true });
  assert.equal(td.requests.length, n);
  assert.equal([...d.storage.map.values()].some((v) => v.includes(td.token)), false, 'the Todoist key is off the device');
});

test('changes the older version was still waiting to send are made in the sheet', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  const at = '2026-12-24T10:00:00.000Z';
  const rent = td.add('Pay rent', { day: '2026-12-22', every: 'every 22nd' });
  td.add('Call Sam', { day: TODAY });
  td.add('Arrived but the answer was lost', { day: TODAY, added_at: '2026-12-24T10:00:01.000000Z' });
  const known = td.add('Had its id already', { day: TODAY });
  const add = (n, content) => ({ kind: 'add', uuid: `u${n}`, createdAt: at, tempId: `tmp-${n}`, id: `tmp-${n}`, args: { content, labels: ['work'], due: { date: TODAY } } });
  const d = oldDevice(gh, td, {
    idmap: { 'tmp-9': known.id },
    failed: [{ kind: 'update', uuid: 'u6', createdAt: '2026-12-24T09:00:00.000Z', id: 'td2', args: { priority: 4 }, error: 'refused' }],
    outbox: [
      add(1, 'Typed offline'),
      add(2, 'Arrived but the answer was lost'),
      { kind: 'update', uuid: 'u3', createdAt: at, id: 'tmp-1', args: { priority: 3 } },
      { kind: 'close', uuid: 'u4', createdAt: at, id: rent.id, recurring: true, dueBefore: '2026-12-22' },
      { kind: 'update', uuid: 'u5', createdAt: at, id: 'tmp-9', args: { content: 'Renamed' } },
    ],
  });
  await d.sync();
  assert.equal(d.store.outboxCount, 0);
  assert.deepEqual(gh.items.map((x) => x.content).sort(), ['Arrived but the answer was lost', 'Call Sam', 'Pay rent', 'Renamed', 'Typed offline']);
  assert.equal(gh.find('Typed offline').at.impact, 75);
  assert.equal(gh.find('Pay rent').due.date, '2027-01-22');
  assert.equal(gh.find('Call Sam').at.impact, 85);
});

test('a device with only a Todoist key keeps what is waiting until it is connected', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  td.add('One', { day: TODAY });
  const d = oldDevice(gh, td, { connected: false, outbox: [{ kind: 'add', uuid: 'u1', createdAt: '2026-12-24T10:00:00.000Z', tempId: 'tmp-1', id: 'tmp-1', args: { content: 'Typed before', labels: [], due: null } }] });
  assert.equal(d.store.signedIn, false);
  assert.deepEqual(d.store.leftover, { waiting: 1 });
  await d.join('github_pat_wrong');
  assert.deepEqual(d.store.leftover, { waiting: 1 });
  assert.equal((await d.join()).ok, true);
  await quiet(d);
  assert.deepEqual(gh.items.map((x) => x.content), ['One', 'Typed before']);
});

test('until the first copy has worked the app does not pass an empty list off as the list', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  td.add('One', { day: TODAY });
  td.offline = true;
  const d = oldDevice(gh, td);
  await d.sync();
  assert.equal(d.store.meta.lastSyncAt, null);
  assert.equal(d.store.trouble.state, 'error');
  assert.match(d.store.todoist.problem, /No connection to Todoist/);
  td.offline = false;
  await d.sync({ full: true });
  assert.ok(d.has('One'));
  assert.equal(d.store.trouble, null);
});

test('when the save during the copy fails, the copy is finished later without doubles', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  td.add('One', { day: TODAY });
  td.add('Two', { day: TODAY });
  const d = oldDevice(gh, td, { outbox: [{ kind: 'add', uuid: 'u1', createdAt: '2026-12-24T10:00:00.000Z', tempId: 'tmp-1', id: 'tmp-1', args: { content: 'Typed before', labels: [], due: null } }] });
  gh.loseNextReply = true;
  await d.sync();
  assert.equal(d.store.trouble.state, 'offline');
  d.make();
  d.clock.ms += 11 * 60000;
  await d.sync();
  await quiet(d);
  assert.deepEqual(gh.items.map((x) => x.content), ['One', 'Two', 'Typed before']);
  assert.ok(gh.files.has('copied-from-todoist.json'));
});

test('a dead Todoist key does not hold up a device whose tasks are in the sheet already', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  td.add('One', { day: TODAY });
  const a = oldDevice(gh, td);
  await a.sync();
  const b = oldDevice(gh, { ...td, token: 'dead' }, { outbox: [{ kind: 'close', uuid: 'u1', createdAt: '2026-12-24T10:00:00.000Z', id: 'td1' }] });
  await b.sync();
  assert.equal(b.store.trouble, null);
  assert.match(b.store.todoist.problem, /did not accept the key/);
  assert.equal(gh.find('One').status, 'done', 'and what was waiting there still counts');
});

test('a new device can bring the tasks over with a Todoist key, and a wrong key changes nothing', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  td.add('One', { day: TODAY });
  const d = device(gh, { td });
  await d.join();
  const no = await d.store.copyWith('wrong');
  assert.equal(no.ok, false);
  assert.equal(d.store.todoist, null);
  const yes = await d.store.copyWith(td.token);
  assert.equal(yes.ok, true);
  assert.ok(gh.find('One'));
});

test('the same sheet always gives the same text, so an unchanged list is never saved again', async () => {
  const gh = fakeGitHub();
  gh.add('One', { day: TODAY, labels: ['work', 'deep'], minutes: 30 });
  const text = gh.files.get('tasks.csv').text;
  assert.equal(toCsv(fromCsv(text)), text);
  const d = device(gh);
  await d.join();
  const lesson = d.store.learn('Something');
  d.store.forget(lesson);
  await quiet(d);
  assert.equal(gh.writes().length, 0);
});

test('a task finished here long ago does not come back when another device is opened for the first time', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  for (let i = 0; i < 30; i += 1) td.add(`Task ${i}`, { day: TODAY, added_at: `2026-12-24T09:${10 + i}:00.000000Z` });
  const a = oldDevice(gh, td);
  await a.sync();
  for (let i = 0; i < 28; i += 1) a.store.close(`td${i + 1}`);
  await quiet(a);
  a.clock.ms += 20 * 86400000;
  await a.sync();
  await quiet(a);
  assert.equal(gh.items.length, 2, 'the finished ones have moved out of the sheet');
  const b = oldDevice(gh, td);
  await b.sync();
  assert.deepEqual(b.store.items.map((x) => x.content), ['Task 28', 'Task 29']);
});

test('a first copy that failed is tried again at the next sync, not ten minutes later', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  td.add('One', { day: TODAY });
  td.offline = true;
  const d = oldDevice(gh, td);
  await d.sync();
  d.store.add({ content: 'Typed meanwhile', day: TODAY });
  await quiet(d);
  assert.equal(d.store.trouble.state, 'error', 'a list without the tasks is not passed off as the list');
  td.offline = false;
  await d.sync();
  assert.ok(d.has('One') && d.has('Typed meanwhile'));
  assert.equal(d.store.trouble, null);
});

test('a task finished in Todoist after the copy is finished here too, unless it was changed here later', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  const one = td.add('One', { day: TODAY });
  const two = td.add('Two', { day: TODAY });
  const d = oldDevice(gh, td);
  await d.sync();
  d.store.update('td2', { at: { impact: 85 } });
  await quiet(d);
  td.finish(one, '2026-12-24T18:00:00.000000Z');
  td.finish(two, '2026-12-17T18:00:00.000000Z');
  d.clock.ms += 11 * 60000;
  await d.sync();
  assert.deepEqual([gh.find('One').status, gh.find('Two').status], ['done', 'open']);
});

test('a task typed again is not taken for the one with the same words that was there before', async () => {
  const gh = fakeGitHub();
  const td = fakeTodoist();
  const milk = td.add('Buy milk', { day: TODAY, added_at: '2026-12-23T10:00:00.000000Z' });
  const a = oldDevice(gh, td);
  await a.sync();
  a.store.close(milk.id);
  await quiet(a);
  const phone = oldDevice(gh, td, { outbox: [{ kind: 'add', uuid: 'u1', createdAt: '2026-12-24T10:00:00.000Z', tempId: 'tmp-1', id: 'tmp-1', args: { content: 'Buy milk', labels: [], due: { date: TODAY } } }] });
  await phone.sync();
  await quiet(phone);
  assert.deepEqual(gh.open().map((x) => x.content), ['Buy milk']);
});
