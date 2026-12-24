// The sorter with a stand-in for Claude and a store that only remembers, with no browser and no network.
// What matters here: a thought is saved before it is sorted, a wrong answer from Claude cannot lose or
// misplace it, Undo takes everything back, and every correction becomes something Claude reads next time.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createSorter, readSorted, sortRequest, placeText, SORT_SCHEMA, SORT_INSTRUCTIONS } from '../js/triage.js';
import { derive, dayString, addDays, priorityFor, audit, selectNow, selectAhead, selectThoughts, LABEL } from '../js/core.js';
import { AssistantError } from '../js/assistant.js';

const TODAY = dayString(new Date());
const day = (n) => addDays(TODAY, n);
const tick = () => new Promise((r) => setTimeout(r, 5));

function fakeStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
}

// A store that applies each change at once and lists what was asked of it.
function fakeStore(seed = []) {
  let n = 0;
  const items = new Map();
  const lessons = [];
  const ops = [];
  const put = (o) => {
    const t = { id: o.id || `t${(n += 1)}`, content: o.content, description: o.description || '', labels: o.labels || [], due: o.day ? { date: o.time ? `${o.day}T${o.time}:00` : o.day, string: o.repeat || '', is_recurring: Boolean(o.repeat) } : null, why: o.why || '',
      deadline: o.deadline ? { date: o.deadline } : null, duration: o.minutes ? { amount: o.minutes, unit: 'minute' } : null, priority: o.priority || 1, parent_id: o.parentId || null, child_order: o.order || 0, checked: false, added_at: new Date().toISOString() };
    items.set(t.id, t);
    return t.id;
  };
  seed.forEach(put);
  const store = {
    ops,
    signedIn: true,
    get items() { return [...items.values()].filter((t) => !t.checked); },
    get lessons() { return [...lessons]; },
    item: (id) => (items.has(id) && !items.get(id).checked ? items.get(id) : null),
    any: (id) => items.get(id),
    snapshot: (id) => JSON.parse(JSON.stringify(items.get(id))),
    add(o) { ops.push(['add', o.content]); return put(o); },
    update(id, args) { ops.push(['update', id, args]); Object.assign(items.get(id), args); },
    close(id) { ops.push(['close', id]); items.get(id).checked = true; },
    restore(snap) { ops.push(['restore', snap.id]); items.set(snap.id, { ...snap, checked: false }); },
    learn(text) { lessons.push({ id: `l${lessons.length + 1}`, text }); },
  };
  return store;
}

const item = (o) => ({ type: 'task', title: 'Something', side: 'work', shape: 'step', steps: [], urgency: 'low', impact: 'low', day: day(5), time: null, deadline: null, minutes: null, waiting: false, note: '', why: '', outranks: null, already: null, ...o });
const reply = (items, more = {}) => ({ items: [].concat(items), question: null, lesson: null, ...more });

function setup(answers = [], seed = [], { hasKey = true, storage = fakeStorage(), store = fakeStore(seed), locks = null } = {}) {
  const asked = [];
  const assistant = {
    hasKey,
    async answer(req) {
      asked.push(req);
      const a = answers.shift();
      await tick();
      if (a instanceof Error) throw a;
      return typeof a === 'function' ? a(req) : a || reply(item());
    },
  };
  const view = () => ({ rows: derive(store.items, TODAY), lessons: store.lessons, today: TODAY, settings: null, zone: '' });
  const sorter = createSorter({ assistant, store, view, side: () => 'personal', storage, retryDelays: [20], locks });
  const done = async () => {
    for (let i = 0; i < 40 && (sorter.working || (sorter.waiting.length && !sorter.trouble)); i += 1) await tick();
  };
  return { sorter, store, assistant, asked, storage, view, done, rows: () => view().rows };
}
// The ref Claude was given for a task.
const refOf = (req, title) => req.system.map((b) => b.text).join('\n').split('\n').find((l) => l.split(' | ')[1] === title).split(' | ')[0];

test('the four quadrants are four places', () => {
  assert.equal(priorityFor('high', 'high'), 4);
  assert.equal(priorityFor('low', 'high'), 3);
  assert.equal(priorityFor('high', 'low'), 2);
  assert.equal(priorityFor('low', 'low'), 1);
});

test('a thought is saved in the same instant, before Claude is asked anything', async () => {
  const { sorter, store, asked, done } = setup([reply(item({ title: 'Call Dan about tickets', day: day(0), urgency: 'high', impact: 'high', why: 'He books tonight.' }))]);
  sorter.capture('call dan re tickets');
  assert.deepEqual(store.ops[0], ['add', 'call dan re tickets']);
  assert.equal(store.items.length, 1, 'it is on the list already');
  await done();
  const t = store.items[0];
  assert.equal(store.items.length, 1, 'sorted in place, not added twice');
  assert.equal(t.content, 'Call Dan about tickets');
  assert.deepEqual(t.labels, ['work']);
  assert.equal(t.priority, 4);
  assert.equal(t.due.date, TODAY);
  assert.match(t.description, /As you put it: call dan re tickets/, 'the words themselves are kept');
  assert.ok(store.items.some((x) => x.why === 'He books tonight.'));
  assert.ok(!asked[0].system.some((b) => b.text.includes('call dan re tickets')), 'the thought is not listed as if it were already a task');
});

test('one breath with several things in it becomes several tasks, and a bundle gets its steps in order', async () => {
  const steps = ['Pick a date', 'Book the room', 'Invite people'].map((title) => ({ title, minutes: 10, deep: false, day: null }));
  const { sorter, store, rows, done } = setup([reply([item({ title: 'Plan the retreat', shape: 'bundle', steps, impact: 'high' }), item({ title: 'Buy soap', side: 'personal', day: day(9) })])]);
  sorter.capture('plan the retreat oh and buy soap');
  await done();
  const all = [...rows().values()];
  const retreat = all.find((r) => r.content === 'Plan the retreat');
  assert.deepEqual(retreat.children.map((id) => rows().get(id).content), ['Pick a date', 'Book the room', 'Invite people']);
  assert.equal(all.find((r) => r.content === 'Buy soap').area, 'personal');
  assert.equal(audit(rows(), TODAY).homeless.length, 0, 'everything has a place on a screen');
  sorter.undo(sorter.entries[0].id);
  assert.deepEqual(store.items.map((t) => t.content), ['plan the retreat oh and buy soap'], 'Undo leaves only what was typed');
  assert.ok(store.ops.filter((o) => o[0] === 'close').length === 4, 'the rest was dropped, never deleted');
  assert.ok(store.items[0].due.date === TODAY && store.items[0].labels.join() === 'personal');
});

test('a thought for later is kept apart from tasks and comes back on its day', async () => {
  const { sorter, rows, done } = setup([reply(item({ type: 'thought', title: 'Write a book one day', day: day(30), impact: 'high', urgency: 'high' }))]);
  sorter.capture('maybe write a book one day');
  await done();
  const [row] = rows().values();
  assert.equal(row.priority, 1, 'it cannot take a place among the top tasks');
  assert.equal(selectAhead(rows(), 'all', TODAY).length, 0);
  assert.equal(selectThoughts(rows(), 'all', TODAY).resting.length, 1);
  const later = derive([{ id: 'x', content: 'Old thought', labels: ['thought'], due: { date: day(-2) }, priority: 1 }], TODAY);
  assert.equal(selectThoughts(later, 'all', TODAY).due.length, 1);
  assert.equal(selectNow(later, 'all').top.length, 0);
  assert.equal(audit(later, TODAY).homeless.length, 0);
});

test('at most three tasks on a side are "Do first": a fourth takes the place of the one Claude names, or goes just below', async () => {
  const seed = [1, 2, 3].map((n) => ({ id: `top${n}`, content: `Top ${n}`, labels: ['work'], day: TODAY, priority: 4 }));
  const urgent = { urgency: 'high', impact: 'high', day: TODAY };
  const { sorter, store, done } = setup([
    reply(item({ title: 'No name given', ...urgent })),
    (req) => reply(item({ title: 'Names one', ...urgent, outranks: refOf(req, 'Top 2') })),
    reply(item({ title: 'Other side', side: 'personal', ...urgent })),
  ], seed);
  const p = (title) => store.items.find((t) => t.content === title).priority;
  sorter.capture('a');
  await done();
  assert.equal(p('No name given'), 3);
  sorter.capture('b');
  await done();
  assert.equal(p('Names one'), 4);
  assert.equal(p('Top 2'), 3);
  assert.equal(store.items.filter((t) => t.priority === 4).length, 3);
  sorter.capture('c');
  await done();
  assert.equal(p('Other side'), 4, 'the other side has its own three');
  sorter.undo(sorter.entries[1].id);
  assert.equal(p('Top 2'), 4, 'Undo puts it back on top');
});

test('something that is already on the list is not added a second time', async () => {
  const { sorter, store, done } = setup([(req) => reply(item({ title: 'Book the dentist', already: refOf(req, 'Book the dentist') }))], [{ content: 'Book the dentist', labels: ['personal'], day: day(3) }]);
  sorter.capture('dentist!!');
  await done();
  assert.deepEqual(store.items.map((t) => t.content), ['Book the dentist']);
  sorter.undo(sorter.entries[0].id);
  assert.equal(store.items.length, 2);
});

test('a request to change the list waits for the person, and the words stay until they look', async () => {
  const { sorter, store, done } = setup([reply(item({ type: 'change', title: 'Mark the survey as done' }))], [{ content: 'Fill in the survey', labels: ['work'], day: TODAY }]);
  const entry = sorter.capture('finished the survey');
  await done();
  assert.deepEqual(sorter.changes.map((c) => c.line.title), ['Mark the survey as done']);
  assert.equal(store.items.length, 2, 'nothing was changed or dropped');
  assert.equal(sorter.leftover(entry.id).content, 'finished the survey');
  const back = sorter.settle(entry.id, 0);
  assert.equal(sorter.changes.length, 0);
  assert.deepEqual(store.items.map((t) => t.content), ['Fill in the survey']);
  back();
  assert.equal(store.items.length, 2, 'and the words come back when the change is undone');
  assert.equal(sorter.changes.length, 1);
});

test('a question holds the filing back, and the answer files it and teaches a lesson', async () => {
  const question = { ask: 'Which pass?', options: [{ label: 'Gym pass', means: 'For a trip.' }, { label: 'Train pass', means: 'For the commute.' }] };
  const { sorter, store, asked, done } = setup([
    reply(item({ title: 'Pass' }), { question }),
    reply(item({ title: 'Renew the train pass', side: 'personal' }), { lesson: 'A pass is the train pass, not the gym.' }),
    reply(item({ title: 'Third' })),
  ]);
  const entry = sorter.capture('pass');
  await done();
  assert.equal(entry.state, 'asking');
  assert.equal(store.items[0].content, 'pass', 'still there as typed while the question is open');
  sorter.answer(entry.id, 'Train pass');
  await done();
  assert.equal(store.items[0].content, 'Renew the train pass');
  assert.match(asked[1].text, /You asked: Which pass\?\n\nThey answered: Train pass\. For the commute\./);
  sorter.capture('next');
  await done();
  assert.match(asked[2].system[2].text, /- A pass is the train pass, not the gym\./, 'the very next thought is sorted knowing it');
});

test('"You decide" files the best guess without asking Claude again', async () => {
  const question = { ask: 'Which?', options: [{ label: 'A', means: '' }, { label: 'B', means: '' }] };
  const { sorter, store, asked, done } = setup([reply(item({ title: 'Best guess' }), { question })]);
  const entry = sorter.capture('hm');
  await done();
  sorter.decide(entry.id);
  assert.equal(store.items[0].content, 'Best guess');
  assert.equal(asked.length, 1);
});

test('a correction by hand changes the task at once and becomes one lesson in plain words', async () => {
  const { sorter, store, done } = setup([reply(item({ title: 'Call Sam', side: 'work', day: day(5) }))]);
  const entry = sorter.capture('call sam');
  await done();
  const id = entry.lines[0].id;
  sorter.fix(entry.id, id, { side: 'personal' });
  sorter.fix(entry.id, id, { priority: 4 });
  sorter.fix(entry.id, id, { day: TODAY });
  const t = store.item(id);
  assert.deepEqual([t.labels.join(), t.priority, t.due.date], ['personal', 4, TODAY]);
  assert.equal(sorter.learnFrom(entry.id, id), '“call sam” is personal, not work, and ranks as "Do first", not "Out of the way", and belongs 5 days sooner than it was put (today).');
  assert.equal(sorter.learnFrom(entry.id, id), null, 'closing again teaches nothing twice');
  assert.equal(sorter.lessons().length, 1);
});

test('a correction in words sorts it again with what was wrong in hand', async () => {
  const { sorter, store, asked, done } = setup([
    reply([item({ title: 'Trip', shape: 'bundle', steps: [{ title: 'One', minutes: null, deep: false, day: null }, { title: 'Two', minutes: null, deep: false, day: null }] })]),
    reply(item({ title: 'Idea for a trip', type: 'thought', side: 'personal', day: day(40) }), { lesson: 'Trips are daydreams until dates are named.' }),
  ]);
  const entry = sorter.capture('trip');
  await done();
  assert.equal(store.items.length, 3);
  sorter.correct(entry.id, 'just a daydream');
  await done();
  assert.deepEqual(store.items.map((t) => t.content), ['Idea for a trip'], 'the steps went with the first filing');
  assert.match(asked[1].text, /they corrected you: just a daydream/);
  assert.match(asked[1].text, /You had filed it as: Trip \(work, Out of the way/);
  assert.equal(sorter.lessons()[0].text, 'Trips are daydreams until dates are named.');
});

test('changing the side later, anywhere in the app, also teaches', async () => {
  const { sorter, store, done } = setup([reply(item({ title: 'Email Kim' }))], [{ id: 'old', content: 'Never sorted here', labels: ['work'], day: TODAY }]);
  sorter.capture('email kim');
  await done();
  const t = store.items.find((x) => x.content === 'Email Kim');
  sorter.noticeSide(t.id, 'work', 'personal');
  sorter.noticeSide('old', 'work', 'personal');
  assert.deepEqual(sorter.lessons().map((l) => l.text), ['“email kim” is personal, not work.']);
});

test('without a key the thought is saved the simple way, and is sorted once a key is there', async () => {
  const { sorter, store, assistant, done } = setup([reply(item({ title: 'Buy a lamp', side: 'personal', day: day(12) }))], [], { hasKey: false });
  sorter.capture('buy lamp tomorrow #p');
  await done();
  assert.equal(store.items[0].content, 'buy lamp');
  assert.equal(store.items[0].due.date, day(1));
  assert.equal(sorter.waiting.length, 1);
  assistant.hasKey = true;
  sorter.resume();
  await done();
  assert.equal(store.items[0].content, 'Buy a lamp');
});

test('a thought the person has already dealt with by hand is left alone', async () => {
  const { sorter, store, assistant, asked, done } = setup([], [], { hasKey: false });
  const a = sorter.capture('moved by hand');
  const b = sorter.capture('finished by hand');
  store.update(a.taskId, { due: { date: day(3) } });
  store.close(b.taskId);
  assistant.hasKey = true;
  sorter.resume();
  await done();
  assert.equal(asked.length, 0);
  assert.equal(store.items[0].due.date, day(3));
});

test('with no connection sorting waits and goes on by itself; an answer that cannot be used leaves the words as they are', async () => {
  const { sorter, store, done } = setup([new AssistantError('offline', 'No connection'), reply(item({ title: 'Sorted later' })), new AssistantError('refused', 'Claude declined.')]);
  sorter.capture('one');
  await done();
  assert.equal(sorter.trouble.code, 'offline');
  assert.equal(store.items[0].content, 'one');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(store.items[0].content, 'Sorted later');
  assert.equal(sorter.trouble, null);
  const e = sorter.capture('two');
  await done();
  assert.equal(e.state, 'kept');
  assert.equal(store.items.find((t) => t.content === 'two').content, 'two');
});

test('a thought waiting to be sorted survives the app being closed', async () => {
  const first = setup([], [], { hasKey: false });
  first.sorter.capture('before closing');
  const again = setup([reply(item({ title: 'After opening' }))], [], { storage: first.storage, store: first.store });
  again.sorter.run();
  await again.done();
  assert.deepEqual(first.store.items.map((t) => t.content), ['After opening']);
});

test('two changes said in one breath are each looked at: approving one leaves the other waiting', async () => {
  const { sorter, store, done } = setup([reply([item({ type: 'change', title: 'Mark the survey as done' }), item({ type: 'change', title: 'Move the dentist to Friday' })])]);
  const entry = sorter.capture('did the survey, dentist to friday');
  await done();
  sorter.settle(entry.id, 0);
  assert.deepEqual(sorter.changes.map((c) => c.line.title), ['Move the dentist to Friday']);
  assert.equal(store.items.length, 1, 'the words stay until the last one is dealt with');
  sorter.settle(entry.id, 1);
  assert.equal(store.items.length, 0);
});

test('when the first of two things was dropped by hand, taking the sorting back does not lose the second', async () => {
  const two = () => reply([item({ title: 'Buy soap' }), item({ title: 'Call Dan' })]);
  for (const how of ['undo', 'correct']) {
    const { sorter, store, asked, done } = setup([two(), reply(item({ title: 'Call Dan about tickets' }))]);
    const entry = sorter.capture('buy soap and call dan about tickets');
    await done();
    store.close(store.items.find((t) => t.content === 'Buy soap').id);
    if (how === 'undo') sorter.undo(entry.id);
    else sorter.correct(entry.id, 'it is about the tickets');
    await done();
    assert.deepEqual(store.items.map((t) => t.content), [how === 'undo' ? 'buy soap and call dan about tickets' : 'Call Dan about tickets'], how);
    if (how === 'correct') assert.match(asked[1].text, /finished or dropped these since, so leave them out: Buy soap/);
  }
});

test('a change made by hand while Claude is still reading is not written over', async () => {
  const { sorter, store, done } = setup([reply(item({ title: 'Call the bank', day: day(9) }))]);
  const entry = sorter.capture('call bank');
  store.update(entry.taskId, { content: 'Call the bank, ask for Lan', due: { date: day(1) } });
  await done();
  assert.deepEqual([store.items[0].content, store.items[0].due.date], ['Call the bank, ask for Lan', day(1)]);
});

test('twenty things in one brain dump become twenty tasks', async () => {
  const { sorter, store, done } = setup([reply(Array.from({ length: 20 }, (_, i) => item({ title: `Thing ${i + 1}` })))]);
  sorter.capture('twenty things');
  await done();
  assert.equal(store.items.length, 20);
});

test('a thought Claude never answers is given up on after two tries, and the next one gets its turn', async () => {
  const late = () => new AssistantError('timeout', 'Too long.');
  const { sorter, store, asked, done } = setup([late(), late(), reply(item({ title: 'The next one' })), reply(item({ title: 'Sorted after all' }))]);
  const stuck = sorter.capture('stuck');
  sorter.capture('next');
  await done();
  await new Promise((r) => setTimeout(r, 80));
  await done();
  assert.equal(asked.length, 3);
  assert.deepEqual(store.items.map((t) => t.content), ['stuck', 'The next one']);
  assert.ok(stuck.problem);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(asked.length, 3, 'and it is not asked about again by itself');
  sorter.again(stuck.id);
  await done();
  assert.equal(store.items[0].content, 'Sorted after all');
});

// The part of the browser's lock manager the sorter uses, shared by all windows. close() lets go of a window's locks.
function fakeLocks() {
  const held = new Map();
  const queue = [];
  const next = () => {
    for (const w of [...queue]) {
      if (held.has(w.name)) continue;
      queue.splice(queue.indexOf(w), 1);
      held.set(w.name, w.win);
      Promise.resolve(w.fn()).then(() => {
        held.delete(w.name);
        next();
      });
    }
  };
  return {
    window: (win) => ({
      request(name, a, b) {
        queue.push({ name, win, fn: b || a });
        setTimeout(next, 0);
        return new Promise(() => {});
      },
    }),
    close(win) {
      for (const [name, w] of held) if (w === win) held.delete(name);
      next();
    },
  };
}

test('two windows never sort the same thought twice, and a closed window hands over what it left', async () => {
  const locks = fakeLocks();
  const storage = fakeStorage();
  const store = fakeStore();
  const steps = ['One', 'Two'].map((title) => ({ title, minutes: null, deep: false, day: null }));
  const a = setup([reply(item({ title: 'Plan it', shape: 'bundle', steps }))], [], { storage, store, locks: locks.window('a') });
  await tick();
  a.sorter.capture('plan it');
  const b = setup([reply(item({ title: 'Never', shape: 'bundle', steps }))], [], { storage, store, locks: locks.window('b') });
  b.sorter.run();
  await a.done();
  await b.done();
  assert.equal(b.asked.length, 0);
  assert.equal(store.items.length, 3);

  // Each window's saves leave the other's thoughts in place.
  a.assistant.hasKey = false;
  a.sorter.capture('left behind');
  b.assistant.hasKey = false;
  b.sorter.capture('from the second window');
  assert.equal(JSON.parse(storage.getItem('keel.sort.v1')).length, 3);

  locks.close('a');
  const c = setup([reply(item({ title: 'Picked up' }))], [], { storage, store, locks: locks.window('c') });
  c.sorter.run();
  await tick();
  await tick();
  await c.done();
  assert.equal(c.asked.length, 1, 'only what the closed window left, not what the open one still holds');
  assert.ok(store.items.some((t) => t.content === 'Picked up'));
});

test('"You decide" on an old question never files on a day that has passed', async () => {
  const question = { ask: 'Which?', options: [{ label: 'A', means: '' }, { label: 'B', means: '' }] };
  const { sorter, store, done } = setup([reply(item({ title: 'Old guess', day: day(2) }), { question })]);
  const entry = sorter.capture('hm');
  await done();
  entry.best[0].day = day(-3);
  sorter.decide(entry.id);
  assert.equal(store.items[0].due.date, TODAY);
});

test('an answer from Claude that makes no sense falls back to safe values', () => {
  const refs = new Map([['t1', 'real']]);
  const { items, question } = readSorted({
    items: [
      { type: 'nonsense', title: '  Two\nlines ', side: 'x', shape: 'bundle', steps: [{ title: 'Only one' }], urgency: '?', impact: '?', day: '2020-01-01', time: '25:00', deadline: 'soon', minutes: -5, outranks: 't99', already: 't1' },
      { title: '' },
      { type: 'thought', title: 'T', side: 'work', day: TODAY, minutes: 30, waiting: true },
      { type: 'task', title: 'Late', side: 'work', day: day(9), deadline: day(4) },
    ],
    question: { ask: 'Only one way?', options: [{ label: 'Yes' }] },
  }, { refs, today: TODAY });
  assert.equal(items.length, 3, 'an entry with no title is left out');
  const [a, thought, late] = items;
  assert.deepEqual([a.type, a.title, a.side, a.shape, a.steps.length, a.priority, a.day, a.time, a.deadline, a.minutes, a.outranks, a.already], ['task', 'Two lines', 'personal', 'step', 0, 1, TODAY, null, null, 0, null, 'real']);
  assert.equal(thought.day, day(7), 'a thought never lands on today');
  assert.deepEqual([thought.minutes, thought.waiting], [0, false]);
  assert.equal(late.day, day(4), 'never planned for after its own deadline');
  assert.equal(question, null, 'one option is not a question');
  assert.deepEqual(readSorted(null, { refs, today: TODAY }).items, []);
});

test('a long brain dump keeps every word, with a title that fits', async () => {
  const words = `start ${'and then another thing '.repeat(60)}end`;
  const { sorter, store } = setup([], [], { hasKey: false });
  sorter.capture(words);
  assert.ok(store.items[0].content.length <= 121);
  assert.equal(store.items[0].description, words);
});

test('Claude is told how the list stands, how full the days are, and only the lessons still kept', () => {
  const rows = derive([
    { id: 'a', content: 'Budget', labels: ['work'], due: { date: TODAY }, priority: 3 },
    { id: 'b', content: 'Someday', labels: ['personal', 'thought'], due: { date: day(9) }, priority: 1 },
  ], TODAY);
  const lessons = [{ id: '1', text: 'Old one' }];
  const { system, text, refs } = sortRequest({ said: 'hi there', via: 'voice', side: 'work' }, { rows, lessons, today: TODAY });
  assert.equal(system[0].text, SORT_INSTRUCTIONS);
  assert.match(system[1].text, /Budget \| work \| day \S+ \| high impact/);
  assert.match(system[1].text, /Someday \| personal \| day \S+ \| a thought kept for later/);
  assert.match(system[1].text, /How full the days are\. \w{3} \d\d-\d\d: 1 work, 0 personal;/);
  assert.match(system[2].text, /- Old one\n\n/);
  assert.match(text, /said this out loud[\s\S]*hi there[\s\S]*marked it as work themselves/);
  assert.equal(refs.size, 2);
  assert.match(placeText(rows.get('a'), TODAY), /^work, Plan it in, today$/);
});

test('the shape asked for is one the API accepts: every object closed, every field required', () => {
  let unions = 0;
  const walk = (s) => {
    if (s.anyOf || Array.isArray(s.type)) unions += 1;
    if (s.type === 'object') {
      assert.equal(s.additionalProperties, false);
      assert.deepEqual(s.required, Object.keys(s.properties));
      Object.values(s.properties).forEach(walk);
    }
    if (s.items) walk(s.items);
    (s.anyOf || []).forEach(walk);
    for (const k of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'nullable']) assert.ok(!(k in s), k);
  };
  walk(SORT_SCHEMA);
  assert.ok(unions <= 16, `${unions} fields that may be null`);
});

test('something that repeats is filed with its rule, and a rule the app cannot keep is written down', async () => {
  const { sorter, store, done } = setup([
    reply([
      item({ title: 'Pay rent', side: 'personal', repeat: 'every 22nd', day: day(3) }),
      item({ title: 'Look at the sky', side: 'personal', repeat: 'every full moon', note: 'Bring a coat' }),
      item({ title: 'Wonder about it', type: 'thought', repeat: 'every day' }),
    ]),
  ]);
  sorter.capture('rent every 22nd, the sky each full moon');
  sorter.run();
  await done();
  const [rent, sky, thought] = store.items;
  assert.deepEqual([rent.due.string, rent.due.is_recurring, rent.due.date], ['every 22nd', true, day(3)]);
  assert.equal(sky.due.is_recurring, false);
  assert.match(sky.description, /Bring a coat\n\nRepeats: every full moon/);
  assert.equal(thought.due.is_recurring, false);
  assert.ok(SORT_SCHEMA.properties.items.items.required.includes('repeat'));
});
