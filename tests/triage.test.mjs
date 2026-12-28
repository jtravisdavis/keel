// The sorter with a stand-in for Claude and a store that only remembers, with no browser and no network.
// What matters here: a thought is saved before it is sorted, a wrong answer from Claude cannot lose or
// misplace it, Undo takes everything back, and every correction becomes something Claude reads next time.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createSorter, readSorted, sortRequest, placeText, typedDayKept, SORT_SCHEMA, PLACE_SCHEMA, SORT_INSTRUCTIONS, PLACE_INSTRUCTIONS } from '../js/triage.js';
import { derive, dayString, addDays, audit, selectNow, selectAhead, selectThoughts, LABEL } from '../js/core.js';
import { AssistantError } from '../js/assistant.js';
import { applyOp } from '../js/sheet.js';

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
    const t = { id: o.id || `t${(n += 1)}`, content: o.content, description: o.description || '', labels: o.labels || [], step: o.step || '', step_minutes: o.stepMinutes || 0, bundle: o.bundle || '', fixed: Boolean(o.fixed), due: o.day ? { date: o.time ? `${o.day}T${o.time}:00` : o.day, string: o.repeat || '', is_recurring: Boolean(o.repeat) } : null, why: o.why || '',
      deadline: o.deadline ? { date: o.deadline } : null, duration: o.minutes ? { amount: o.minutes, unit: 'minute' } : null, at: o.at || null, parent_id: o.parentId || null, child_order: o.order || 0, checked: false, added_at: new Date().toISOString() };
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
    // The real rule for laying a place over the sheet, so the two cannot drift apart.
    place(points, on) { ops.push(['place', points]); const rows = new Map([...items].map(([id, t]) => [id, { status: t.checked ? 'done' : 'open', ...t }])); applyOp(rows, { kind: 'place', points, on }); for (const [id, t] of rows) items.set(id, t); },
    // The real rule for a line in the notes, for the same reason.
    line(id, line, back) { const rows = new Map([[id, { status: 'open', ...items.get(id) }]]); applyOp(rows, { kind: 'note', id, line, back }); items.set(id, rows.get(id)); },
    note(id, line) { if (items.get(id).description.split('\n').includes(line)) return false; ops.push(['note', id, line]); store.line(id, line); return true; },
    unnote(id, line) { ops.push(['unnote', id, line]); store.line(id, line, true); },
    learn(text) { lessons.push({ id: `l${lessons.length + 1}`, text }); },
  };
  return store;
}

const POINT = { urgent: 41, impact: 37, focus: 28, act: 87, work: 83, weight: 22, sure: 71, loss: 24, clock: 'flat' };
const START = { step: '', step_minutes: 0, bundle: '', fixed_day: false };
const item = (o) => ({ change: false, title: 'Something', ...POINT, ...START, bundle_with: [], steps: [], day: day(5), time: null, deadline: null, minutes: null, waiting: false, note: '', why: '', already: null, ...o });
const reply = (items, more = {}) => ({ items: [].concat(items), question: null, lesson: null, ...more });

function setup(answers = [], seed = [], { hasKey = true, storage = fakeStorage(), store = fakeStore(seed), locks = null, places = () => [] } = {}) {
  const asked = [];
  const placing = []; // the quiet requests for a place, apart from the thoughts
  const assistant = {
    hasKey,
    async answer(req) {
      if (req.schema === PLACE_SCHEMA) {
        placing.push(req);
        await tick();
        const p = places(req);
        if (p instanceof Error) throw p;
        return { places: p };
      }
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
  return { sorter, store, assistant, asked, placing, storage, view, done, rows: () => view().rows };
}
// The ref Claude was given for a task.
const refOf = (req, title) => req.system.map((b) => b.text).join('\n').split('\n').find((l) => l.split(' | ')[1] === title).split(' | ')[0];

test('a thought is saved in the same instant, before Claude is asked anything', async () => {
  const { sorter, store, asked, done } = setup([reply(item({ title: 'Call Dan about tickets', day: day(0), urgent: 88, impact: 76, why: 'He books tonight.' }))]);
  sorter.capture('call dan re tickets');
  assert.deepEqual(store.ops[0], ['add', 'call dan re tickets']);
  assert.equal(store.items.length, 1, 'it is on the list already');
  await done();
  const t = store.items[0];
  assert.equal(store.items.length, 1, 'sorted in place, not added twice');
  assert.equal(t.content, 'Call Dan about tickets');
  assert.deepEqual(t.labels, ['work']);
  assert.deepEqual(t.at, { ...POINT, urgent: 88, impact: 76, on: TODAY }, 'its exact place, and the day it was put there');
  assert.equal(t.due.date, TODAY);
  assert.match(t.description, /As you put it: call dan re tickets/, 'the words themselves are kept');
  assert.ok(store.items.some((x) => x.why === 'He books tonight.'));
  assert.ok(!asked[0].system.some((b) => b.text.includes('call dan re tickets')), 'the thought is not listed as if it were already a task');
});

test('one breath with several things in it becomes several tasks, and a bundle gets its steps in order', async () => {
  const steps = ['Pick a date', 'Book the room', 'Invite people'].map((title) => ({ title, minutes: 10, focus: 20, day: null }));
  const { sorter, store, rows, done } = setup([reply([item({ title: 'Plan the retreat', steps, impact: 78 }), item({ title: 'Buy soap', work: 11, day: day(9) })])]);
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
  const { sorter, rows, done } = setup([reply(item({ title: 'Write a book one day', day: day(30), act: 12, impact: 92, urgent: 90 }))]);
  sorter.capture('maybe write a book one day');
  await done();
  const [row] = rows().values();
  assert.equal(row.thought, true, 'however much it matters, it is not up against tasks');
  assert.equal(selectAhead(rows(), 'all', TODAY).length, 0);
  assert.equal(selectThoughts(rows(), 'all', TODAY).resting.length, 1);
  const later = derive([{ id: 'x', content: 'Old thought', labels: ['thought'], due: { date: day(-2) } }], TODAY);
  assert.equal(selectThoughts(later, 'all', TODAY).due.length, 1);
  assert.equal(selectNow(later, 'all').top.length, 0);
  assert.equal(audit(later, TODAY).homeless.length, 0);
});

test('tasks that never got a place get one quietly, without anything else about them changing', async () => {
  const seed = [
    { id: 'old', content: 'Copied from before', labels: ['work'], day: day(4), at: { urgent: 80, impact: 85, sure: 30 } },
    { id: 'has', content: 'Has its place', labels: ['work'], day: TODAY, at: { ...POINT, on: TODAY } },
    { id: 'step', content: 'A step inside', parentId: 'old' },
    { id: 'left', content: 'Claude skips this one', labels: ['personal'], day: TODAY },
  ];
  const found = { urgent: 63, impact: 57, focus: 44, act: 82, work: 91, weight: 35, sure: 99, loss: 48, clock: 'slope' };
  const { sorter, store, placing, done } = setup([reply(item({ title: 'New one' }))], seed, {
    places: (req) => [{ ref: refOf(req, 'Copied from before'), ...found }, { ref: refOf(req, 'Has its place'), ...found }, { ref: 't999', ...found }],
  });
  const before = JSON.stringify(store.any('old').due);
  sorter.capture('new one');
  await done();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(placing.length, 1, 'once, after the thought was sorted, and not again for the one that was skipped');
  assert.match(placing[0].text, /Find the place of these 2: t\d+, t\d+$/, 'only the two that need it');
  assert.deepEqual(store.any('old').at, { ...found, sure: 90, on: TODAY });
  assert.deepEqual(store.any('has').at, { ...POINT, on: TODAY });
  assert.equal(store.any('left').at, null);
  assert.equal(JSON.stringify(store.any('old').due), before);
  assert.equal(sorter.entries.length, 1, 'it is no thought of its own and shows nowhere');
});

test('first steps and bundles are found quietly too, and never over what the person wrote', async () => {
  const placed = { ...POINT, on: TODAY };
  const seed = [
    { id: 'old', content: 'From the version before', labels: ['work'], day: TODAY, at: { ...placed, loss: undefined, clock: undefined, urgent: 12 } },
    { id: 'mine', content: 'With my own step', labels: ['work'], day: TODAY, step: 'My words', bundle: '-', at: { ...placed, loss: undefined } },
    { id: 'next', content: 'One step done', labels: ['work'], day: TODAY, step: '?', at: placed },
    { id: 'fine', content: 'Has everything', labels: ['work'], day: TODAY, at: placed },
  ];
  const answer = (req) => ['From the version before', 'With my own step', 'One step done'].map((title) => ({ ref: refOf(req, title), ...POINT, ...START, urgent: 77, loss: 66, clock: 'cliff', step: 'Claude’s step', step_minutes: 5, bundle: 'Big day', fixed_day: false }));
  const { sorter, store, placing } = setup([], seed, { places: answer });
  sorter.run();
  for (let i = 0; i < 20; i += 1) await tick();
  assert.equal(placing.length, 1, 'asked once, for all of them');
  assert.match(placing[0].text, /these 3:/, 'the one that has everything is left alone');
  const t = (id) => store.items.find((x) => x.id === id);
  assert.deepEqual([t('old').at.urgent, t('old').at.loss, t('old').at.clock], [12, 66, 'cliff'], 'its place stays; only what was missing is filled in');
  assert.deepEqual([t('old').step, t('old').bundle], ['Claude’s step', 'Big day']);
  assert.deepEqual([t('mine').step, t('mine').bundle], ['My words', '-'], 'taken out of a bundle once is taken out for good');
  assert.equal(t('next').step, 'Claude’s step');
  sorter.run();
  for (let i = 0; i < 20; i += 1) await tick();
  assert.equal(placing.length, 1, 'and never again: each request costs money');

  store.update('next', { step: '?' });
  sorter.findStep('next');
  for (let i = 0; i < 20; i += 1) await tick();
  assert.equal(placing.length, 2, 'the next time a step is done it is asked again, for that one');
  assert.match(placing[1].text, /these 1:/);
});

test('a thought joins its bundle, and taking the sorting back takes out only what it put in', async () => {
  const seed = [
    { id: 'a', content: 'Order the cake', labels: ['personal'], day: TODAY, at: { ...POINT, on: TODAY } },
    { id: 'b', content: 'Book the hall', labels: ['personal'], day: TODAY, at: { ...POINT, on: TODAY } },
    { id: 'c', content: 'Call the band', labels: ['personal'], day: TODAY, bundle: '-', at: { ...POINT, on: TODAY } },
  ];
  const { sorter, store, done } = setup([(req) => reply(item({ title: 'Buy candles', step: 'Count them', step_minutes: 2, bundle: 'Party', bundle_with: ['Order the cake', 'Book the hall', 'Call the band'].map((t) => refOf(req, t)).concat('t999') }))], seed);
  sorter.capture('candles for the party');
  await done();
  const of = (title) => store.items.find((t) => t.content === title);
  assert.deepEqual([of('Buy candles').step, of('Buy candles').step_minutes, of('Buy candles').bundle], ['Count them', 2, 'Party']);
  assert.deepEqual(['a', 'b', 'c'].map((id) => store.items.find((t) => t.id === id).bundle), ['Party', 'Party', '-']);
  store.update('b', { bundle: 'Wedding' }); // changed by hand since
  sorter.undo(sorter.entries[0].id);
  assert.deepEqual(['a', 'b', 'c'].map((id) => store.items.find((t) => t.id === id).bundle), ['', 'Wedding', '-']);
});

test('taking the sorting back is for good: the background job finds the place and nothing else', async () => {
  const { sorter, store, done, placing } = setup([reply(item({ title: 'Buy candles', step: 'Count them', bundle: 'Party' }))], [], { places: (req) => [{ ref: refOf(req, 'candles'), ...POINT, ...START, step: 'Count them', step_minutes: 2, bundle: 'Party', fixed_day: true }] });
  sorter.capture('candles');
  await done();
  sorter.undo(sorter.entries[0].id);
  for (let i = 0; i < 20; i += 1) await tick();
  sorter.run();
  for (let i = 0; i < 20; i += 1) await tick();
  const [t] = store.items;
  assert.equal(placing.length, 1);
  assert.deepEqual([t.content, t.step, t.bundle, Boolean(t.fixed)], ['candles', '', '', false]);
  assert.equal(t.at.impact, POINT.impact);
});

test('a step or a bundle the person set themselves outlives the sorting, its Undo and a correction', async () => {
  const claudes = { title: 'Write to Bob', step: 'Claude’s step', step_minutes: 3, bundle: 'Gala' };
  const { sorter, store, done } = setup([reply(item(claudes)), reply(item(claudes))]);
  sorter.capture('write bob');
  store.update(store.items[0].id, { step: 'My own step', bundle: '-' }); // on the card, while Claude is still reading
  await done();
  const t = () => store.items[0];
  assert.deepEqual([t().content, t().step, t().bundle], ['Write to Bob', 'My own step', '-']);
  sorter.correct(sorter.entries[0].id, 'it is for tuesday');
  await done();
  assert.deepEqual([t().step, t().bundle], ['My own step', '-']);
  store.update(t().id, { step: 'Another of mine' });
  sorter.undo(sorter.entries[0].id);
  assert.deepEqual([t().content, t().step, t().bundle], ['write bob', 'Another of mine', '-']);
});

test('what Claude cannot answer is not asked about forever, and a next step is asked for alone', async () => {
  const seed = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, content: `Task ${i}`, labels: ['work'], day: TODAY }));
  seed.push({ id: 'long', content: 'Long one', labels: ['work'], day: TODAY, step: '?', at: { ...POINT, on: TODAY } });
  seed.push({ id: 'kid', content: 'A step with its own day', labels: ['work'], day: TODAY, parentId: 'long', step: '?' });
  const storage = fakeStorage();
  const wait = async () => { for (let i = 0; i < 12; i += 1) await tick(); };
  const { sorter, store, placing } = setup([], seed, { storage, places: () => new AssistantError('cutoff', 'too much') });
  store.items.find((t) => t.id === 'kid').parent_id = 'long';
  sorter.run();
  await wait();
  sorter.run();
  await wait();
  assert.equal(placing.length, 1, 'after a failure it rests');
  for (let i = 0; i < 3; i += 1) {
    sorter.findStep('long');
    await wait();
  }
  assert.equal(placing.length, 4);
  assert.ok(placing.slice(1).every((r) => /these 1:/.test(r.text)), 'only the one that needs it, not the whole batch again');

  // Opened again and again, with an answer that always leaves everything out.
  let asked = 0;
  for (let i = 0; i < 8; i += 1) {
    const again = setup([], [], { storage, store, places: () => [] });
    again.sorter.run();
    await wait();
    await wait();
    asked += again.placing.length;
  }
  assert.ok(asked <= 6, `three times for each and no more: ${asked} requests`);

  const good = setup([], [], { storage, store, places: (req) => [{ ref: refOf(req, 'A step with its own day'), ...POINT, ...START, step: 'Open the form', step_minutes: 2, bundle: 'X' }] });
  good.sorter.findStep('kid');
  await wait();
  const kid = store.items.find((t) => t.id === 'kid');
  assert.deepEqual([kid.step, kid.bundle, kid.at || null], ['Open the form', '', null], 'a step goes where its task goes');
});

test('a bad patch does not cost a batch its place: the next try is with fewer, and it works out once Claude is well', async () => {
  const seed = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, content: `Task ${i}`, labels: ['work'], day: TODAY }));
  const storage = fakeStorage();
  const wait = async () => { for (let i = 0; i < 30; i += 1) await tick(); };
  const { store } = setup([], seed, { storage });
  const start = async (places) => {
    const s = setup([], [], { storage, store, places });
    s.sorter.run();
    await wait();
    return s;
  };
  const sizes = [];
  for (const code of ['timeout', 'request', 'cutoff', 'offline', 'timeout']) sizes.push(Number((await start(() => new AssistantError(code, 'no'))).placing[0].text.match(/these (\d+)/)[1]));
  assert.deepEqual(sizes, [10, 5, 5, 2, 2], 'fewer at once only when that may help');
  const well = await start((req) => store.items.filter((t) => new RegExp(`\\b${refOf(req, t.content)}\\b`).test(req.text)).map((t) => ({ ref: refOf(req, t.content), ...POINT, ...START })));
  assert.ok(store.items.every((t) => t.at && t.at.on), 'all of them got their place');
  assert.deepEqual(well.sorter.unplaced, { count: 0, given: 0, problem: '' });
});

test('what was given up on is said in the Ledger, and can be tried again', async () => {
  const storage = fakeStorage();
  const wait = async () => { for (let i = 0; i < 12; i += 1) await tick(); };
  const { store } = setup([], [{ id: 'odd', content: 'Odd one', labels: ['work'], day: TODAY }], { storage });
  let s;
  for (let i = 0; i < 4; i += 1) {
    s = setup([], [], { storage, store, places: () => [] });
    s.sorter.run();
    await wait();
  }
  assert.equal(s.placing.length, 0, 'the fourth time it is not asked about');
  assert.deepEqual(s.sorter.unplaced, { count: 1, given: 1, problem: '' });
  s.sorter.placeAgain();
  await wait();
  assert.equal(s.placing.length, 1);
});

test('while another window finds places this one does not, but a next step somebody waits for takes its turn', async () => {
  let held = true;
  const queue = [];
  const locks = { async request(name, options, work) {
    const go = work || options;
    if (!name.endsWith('.place')) return go({});
    if (!held) return go({});
    if (work) return go(null);
    await new Promise((r) => queue.push(r));
    return go({});
  } };
  const { sorter, placing } = setup([], [{ id: 'a', content: 'Long one', labels: ['work'], day: TODAY, step: '?', at: { ...POINT, on: TODAY } }], { locks });
  sorter.run();
  for (let i = 0; i < 10; i += 1) await tick();
  assert.equal(placing.length, 0);
  sorter.findStep('a');
  for (let i = 0; i < 10; i += 1) await tick();
  assert.equal(placing.length, 0);
  held = false;
  queue.forEach((r) => r());
  for (let i = 0; i < 10; i += 1) await tick();
  assert.equal(placing.length, 1);
});

test('an answer that comes after the step was done does not bring that step back', async () => {
  const seed = [{ id: 'r', content: 'Write the report', labels: ['work'], day: TODAY }];
  let n = 0;
  const { sorter, store, placing } = setup([], seed, { places: (req) => {
    n += 1;
    if (n === 1) store.update('r', { step: '?', description: 'Done: Open the old one' }); // finished while Claude was reading
    return [{ ref: refOf(req, 'Write the report'), ...POINT, ...START, step: n === 1 ? 'Open the old one' : 'Write the first heading', step_minutes: 5 }];
  } });
  sorter.run();
  for (let i = 0; i < 40; i += 1) await tick();
  assert.equal(store.items[0].step, 'Write the first heading');
  assert.equal(placing.length, 2);
  store.update('r', { step: '?', description: 'Done: Open the old one\nDone: Write the first heading' });
  sorter.findStep('r');
  for (let i = 0; i < 20; i += 1) await tick();
  assert.equal(store.items[0].step, '', 'and one that is in the notes as done is not offered again');
});

test('when finding places goes wrong nobody hears of it, and thoughts are still sorted', async () => {
  const { sorter, store, placing, done } = setup([reply(item({ title: 'One' })), reply(item({ title: 'Two' }))], [{ content: 'Old', labels: ['work'], day: TODAY }], { places: () => new AssistantError('busy', 'Busy.') });
  sorter.capture('one');
  await done();
  await new Promise((r) => setTimeout(r, 30));
  sorter.capture('two');
  await done();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(placing.length, 1, 'it is left alone for a while');
  assert.equal(sorter.trouble, null);
  assert.deepEqual(store.items.map((t) => t.content), ['Old', 'One', 'Two']);
});

test('something that is already on the list is not added a second time', async () => {
  const { sorter, store, done } = setup([(req) => reply(item({ title: 'Book the dentist', already: refOf(req, 'Book the dentist') }))], [{ content: 'Book the dentist', labels: ['personal'], day: day(3) }]);
  sorter.capture('dentist!!');
  await done();
  assert.deepEqual(store.items.map((t) => t.content), ['Book the dentist']);
  sorter.undo(sorter.entries[0].id);
  assert.equal(store.items.length, 2);
});

test('new words about something on the list go into its notes, and Undo takes only those out again', async () => {
  const said = 'Idea. Paint the shed blue so the garden looks bigger';
  const { sorter, store, done } = setup([(req) => reply(item({ title: 'Paint the shed', already: refOf(req, 'Idea: paint the shed') }))], [{ content: 'Idea: paint the shed', description: 'Ask Dan for a brush', labels: ['personal', LABEL.thought], day: day(9) }]);
  const entry = sorter.capture(said);
  await done();
  assert.deepEqual(store.items.map((t) => t.content), ['Idea: paint the shed'], 'still one');
  assert.equal(store.items[0].description, `Ask Dan for a brush\n\nAlso: ${said}`);
  assert.equal(entry.lines[0].added, true);
  store.update(store.items[0].id, { description: `${store.items[0].description}\nDan has one` });
  sorter.undo(entry.id);
  assert.equal(store.items.find((t) => t.content === 'Idea: paint the shed').description, 'Ask Dan for a brush\nDan has one');
  assert.ok(store.items.some((t) => t.content === said), 'and the thought is back by itself');
});

test('the same words said twice are not written down twice', async () => {
  const again = (req) => reply(item({ title: 'Paint the shed', already: refOf(req, 'Idea: paint the shed') }));
  const { sorter, store, done } = setup([again, again, again], [{ content: 'Idea: paint the shed', labels: ['personal', LABEL.thought], day: day(9) }]);
  sorter.capture('paint the shed');
  await done();
  assert.equal(store.items[0].description, '', 'nothing new was said');
  sorter.capture('paint the shed blue');
  await done();
  const second = sorter.capture('paint the shed blue');
  await done();
  assert.equal(store.items[0].description, 'Also: paint the shed blue');
  sorter.undo(second.id);
  assert.equal(store.items.find((t) => t.content === 'Idea: paint the shed').description, 'Also: paint the shed blue', 'Undo of the second leaves the first');
});

test('words that stand in a task only as the name of who it was passed to are still new', async () => {
  const { sorter, store, done } = setup([(req) => reply(item({ title: 'Order the chairs', already: refOf(req, 'Order the chairs') }))], [{ content: 'Order the chairs', description: 'Passed to Ms Blue on 2026-12-24', labels: ['work', LABEL.waiting], day: day(3) }]);
  sorter.capture('order the chairs, blue');
  await done();
  assert.equal(store.items[0].description, 'Passed to Ms Blue on 2026-12-24\n\nAlso: order the chairs, blue');
});

test('of several things said at once, the one that is there already keeps its own part', async () => {
  const { sorter, store, done } = setup([(req) => reply([item({ title: 'Paint the shed blue', note: 'Before the party', already: refOf(req, 'Paint the shed') }), item({ title: 'Buy bread' })])], [{ content: 'Paint the shed', labels: ['personal'], day: day(9) }]);
  sorter.capture('shed should be blue before the party and buy bread');
  await done();
  assert.equal(store.items.find((t) => t.content === 'Paint the shed').description, 'Also: Paint the shed blue. Before the party');
  assert.ok(store.items.some((t) => t.content === 'Buy bread'));
});

test('a line with their words that Claude copied from other notes is not there twice', async () => {
  const { sorter, store, done } = setup([reply(item({ title: 'Name idea: so yee', note: 'As you put it: so yee so-yee' }))]);
  sorter.capture('so yee so-yee');
  await done();
  assert.equal(store.items[0].description, 'As you put it: so yee so-yee');
});

test('a request to change the list waits for the person, and the words stay until they look', async () => {
  const { sorter, store, done } = setup([reply(item({ change: true, title: 'Mark the survey as done' }))], [{ content: 'Fill in the survey', labels: ['work'], day: TODAY }]);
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
    reply(item({ title: 'Renew the train pass', work: 11 }), { lesson: 'A pass is the train pass, not the gym.' }),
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
  const { sorter, store, done } = setup([reply(item({ title: 'Call Sam', day: day(5) }))]);
  const entry = sorter.capture('call sam');
  await done();
  const id = entry.lines[0].id;
  sorter.fix(entry.id, id, { side: 'personal' });
  sorter.fix(entry.id, id, { impact: 88 });
  sorter.fix(entry.id, id, { urgent: 74 });
  sorter.fix(entry.id, id, { day: TODAY });
  const t = store.item(id);
  assert.equal(t.fixed, true, 'today, picked on the receipt, is their own day');
  assert.deepEqual([t.labels.join(), t.at.impact, t.at.urgent, t.at.work, t.at.sure, t.due.date], ['personal', 88, 74, 15, 95, TODAY]);
  assert.equal(sorter.learnFrom(entry.id, id), '“call sam” is personal, not work, and matters more than it was put (impact 88, not 37), and is more urgent than it was put (74, not 41), and belongs 5 days sooner than it was put (today).');
  assert.equal(sorter.learnFrom(entry.id, id), null, 'closing again teaches nothing twice');
  assert.equal(sorter.lessons().length, 1);
});

test('on the receipt, a day the app picks for a thought is not theirs, also once it is a task again', async () => {
  const { sorter, store, done } = setup([
    reply(item({ title: 'Sort the garage', day: TODAY, fixed_day: false })),
    reply(item({ title: 'Call the plumber', day: day(1), fixed_day: true })),
  ]);
  const first = sorter.capture('sort the garage today');
  await done();
  const id = first.lines[0].id;
  assert.deepEqual([store.item(id).due.date, store.item(id).fixed], [TODAY, true], 'today was typed, so it is theirs');
  sorter.fix(first.id, id, { thought: true });
  assert.deepEqual([store.item(id).due.date, store.item(id).labels.includes('thought'), store.item(id).fixed], [day(21), true, false], 'the app picks when to look again');
  sorter.fix(first.id, id, { thought: false });
  assert.deepEqual([store.item(id).due.date, store.item(id).labels.includes('thought'), store.item(id).fixed], [day(21), false, false], 'a task again, on a day that is not theirs');
  assert.equal(derive(store.items, day(30)).get(id).rolled, 0, 'so it is never carried from that day');

  // A later day they named is kept through the same two taps: nothing was picked for them.
  const second = sorter.capture('call the plumber tomorrow');
  await done();
  const other = second.lines[0].id;
  sorter.fix(second.id, other, { thought: true });
  sorter.fix(second.id, other, { thought: false });
  assert.deepEqual([store.item(other).due.date, store.item(other).fixed], [day(1), true]);

  // "Another day" on the receipt: theirs from today on, never a day already gone.
  sorter.fix(second.id, other, { day: day(3) });
  assert.deepEqual([store.item(other).due.date, store.item(other).fixed], [day(3), true]);
  sorter.fix(second.id, other, { day: day(-2) });
  assert.deepEqual([store.item(other).due.date, store.item(other).fixed], [day(-2), false]);
});

test('a correction in words sorts it again with what was wrong in hand', async () => {
  const { sorter, store, asked, done } = setup([
    reply([item({ title: 'Trip', steps: [{ title: 'One', minutes: null, focus: 20, day: null }, { title: 'Two', minutes: null, focus: 20, day: null }] })]),
    reply(item({ title: 'Idea for a trip', act: 15, work: 11, day: day(40) }), { lesson: 'Trips are daydreams until dates are named.' }),
  ]);
  const entry = sorter.capture('trip');
  await done();
  assert.equal(store.items.length, 3);
  sorter.correct(entry.id, 'just a daydream');
  await done();
  assert.deepEqual(store.items.map((t) => t.content), ['Idea for a trip'], 'the steps went with the first filing');
  assert.match(asked[1].text, /they corrected you: just a daydream/);
  assert.match(asked[1].text, /You had filed it as: Trip \(work, \w+; impact 37, urgent 41\)/);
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
  const { sorter, store, assistant, done } = setup([reply(item({ title: 'Buy a lamp', work: 11, day: day(12) }))], [], { hasKey: false });
  sorter.capture('buy lamp tomorrow #p');
  await done();
  assert.equal(store.items[0].content, 'buy lamp');
  assert.equal(store.items[0].due.date, day(1));
  assert.equal(Boolean(store.items[0].fixed), true, 'a day they typed is their own');
  assert.equal(sorter.waiting.length, 1);
  assistant.hasKey = true;
  sorter.resume();
  await done();
  assert.equal(store.items[0].content, 'Buy a lamp');
});

test('without a key, today typed is their own day, and a day the app fills in is not', async () => {
  const { sorter, store, done } = setup([], [], { hasKey: false });
  sorter.capture('call the bank today');
  sorter.capture('water the plants');
  await done();
  const saved = (name) => store.items.find((t) => t.content === name);
  assert.deepEqual([saved('call the bank').due.date, Boolean(saved('call the bank').fixed)], [day(0), true]);
  assert.deepEqual([saved('water the plants').due.date, Boolean(saved('water the plants').fixed)], [day(0), false]);
});

test('with a key, a day they typed stays theirs whatever Claude answers', async () => {
  const no = { fixed_day: false };
  const { sorter, store, done } = setup([
    reply(item({ title: 'Call the bank', day: day(0), ...no })),
    reply(item({ title: 'Water the plants', day: day(0), ...no })),
    reply(item({ title: 'See the dentist', day: day(4), ...no })),
    reply(item({ title: 'A garden on the roof', day: day(7), act: 20, ...no })),
    reply(item({ title: 'Renew the card', day: day(7), fixed_day: true })),
  ]);
  for (const said of ['call the bank today', 'water the plants', 'see the dentist tomorrow', 'a garden on the roof next week', 'renew the card']) {
    sorter.capture(said);
    await done();
  }
  const saved = (name) => store.items.find((t) => t.content === name);
  assert.deepEqual([saved('Call the bank').due.date, saved('Call the bank').fixed], [day(0), true], 'they typed today, and Claude filed it on today');
  assert.equal(saved('Water the plants').fixed, false, 'today, filled in by the app');
  assert.deepEqual([saved('See the dentist').due.date, saved('See the dentist').fixed], [day(4), false], 'Claude read another day into it: its answer stands');
  assert.deepEqual([saved('A garden on the roof').labels.includes('thought'), saved('A garden on the roof').fixed], [true, false], 'a thought has no day of their own');
  assert.equal(saved('Renew the card').fixed, true, 'and where Claude reads a day they named, that stands too');
  // The rule by itself: a task, saved with a day they typed, filed on that same day.
  const raw = { fixed: true, due: { date: day(1) } };
  assert.equal(typedDayKept(raw, [{ type: 'task', day: day(1) }]), true);
  assert.equal(typedDayKept({ ...raw, due: { date: `${day(1)}T09:00:00` } }, [{ type: 'task', day: day(1) }]), true);
  assert.equal(typedDayKept(raw, [{ type: 'task', day: day(2) }]), false);
  assert.equal(typedDayKept(raw, [{ type: 'thought', day: day(1) }]), false);
  assert.equal(typedDayKept({ fixed: false, due: { date: day(1) } }, [{ type: 'task', day: day(1) }]), false);
  assert.equal(typedDayKept({ fixed: true, due: null }, [{ type: 'task', day: day(1) }]), false);
  assert.equal(typedDayKept(raw, []), false);

  // Two things in one breath: the day at the end could belong to either, so Claude's reading decides for both.
  const two = setup([reply([item({ title: 'Buy stamps', day: day(0), fixed_day: false }), item({ title: 'Post the parcel', day: day(0), fixed_day: true })])]);
  two.sorter.capture('buy stamps and post the parcel today');
  await two.done();
  assert.deepEqual(two.store.items.map((t) => [t.content, t.fixed]).sort(), [['Buy stamps', false], ['Post the parcel', true]]);
});

test('finding a place never marks a day that has passed as theirs', async () => {
  const seed = [
    { id: 'gone', content: 'Its day went by', labels: ['work'], day: day(-3) },
    { id: 'now', content: 'On today', labels: ['work'], day: day(0) },
    { id: 'soon', content: 'Its day is ahead', labels: ['work'], day: day(4) },
    { id: 'none', content: 'No day at all', labels: ['work'] },
    { id: 'wait', content: 'Waiting on Kim for the draft', labels: ['work', 'waiting'], day: day(4) },
    { id: 'idea', content: 'Idea: a shelf by the door', labels: ['personal', 'thought'], day: day(4) },
  ];
  const { sorter, store, done } = setup([reply(item({ title: 'New one' }))], seed, {
    places: (req) => seed.map((t) => ({ ref: refOf(req, t.content), ...POINT, ...START, fixed_day: true })),
  });
  sorter.capture('new one');
  await done();
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(store.any('gone').at && store.any('gone').at.on, 'it has its place');
  assert.deepEqual(['gone', 'now', 'soon', 'none'].map((id) => Boolean(store.any(id).fixed)), [false, true, true, false]);
  // Nor the day of something they wait on, or of a thought: a day to check or to look again is no promise.
  for (const id of ['wait', 'idea']) assert.ok(store.any(id).at && store.any(id).at.on, `${id} has its place`);
  assert.deepEqual(['wait', 'idea'].map((id) => Boolean(store.any(id).fixed)), [false, false]);
  // The rule by itself, as the sheet applies it.
  const sheet = new Map([['a', 'work'], ['b', 'work,waiting'], ['c', 'personal,thought']].map(([id, labels]) => [id, { id, status: 'open', content: id, labels: labels.split(','), due: { date: day(4) } }]));
  applyOp(sheet, { kind: 'place', on: TODAY, points: Object.fromEntries([...sheet.keys()].map((id) => [id, { ...POINT, fixed: true }])) });
  assert.deepEqual([...sheet.values()].map((t) => [t.id, Boolean(t.at && t.at.on), Boolean(t.fixed)]), [['a', true, true], ['b', true, false], ['c', true, false]]);
  const rows = derive(store.items, TODAY);
  assert.equal(rows.get('gone').rolled, 0, 'so it is not carried from one moment to the next');
  assert.equal(rows.get('gone').reason, 'Any time');
});

test('sorting and placing are told whose day is whose', () => {
  const own = /In the task list, "own day" before a date means the person chose that day, or it has a time or a repeat\. Plain "day" means the app picked it/;
  assert.match(SORT_INSTRUCTIONS, own);
  assert.match(PLACE_INSTRUCTIONS, own);
  assert.match(SORT_INSTRUCTIONS, /Set "fixed_day" to true only when their own words name the day to do it, today included \("on Friday", "tomorrow", "not before the 15th"\)\. Set it to false for a day you worked out or chose/);
  assert.match(PLACE_INSTRUCTIONS, /You choose no day here\. "fixed_day" is true only when the task's own words name the day it is on\. Otherwise false, also for a task marked "own day": that mark stays whatever you answer\. Always false for a task marked "waiting" or "thought"\./);
  // One description serves sorting and placing, so it speaks of the words and not of who picked.
  const told = SORT_SCHEMA.properties.items.items.properties.fixed_day.description;
  assert.equal(told, 'True only when their own words name the day, today included. False for every other day, however it was arrived at.');
  assert.equal(PLACE_SCHEMA.properties.places.items.properties.fixed_day.description, told);
  for (const s of [SORT_INSTRUCTIONS, PLACE_INSTRUCTIONS, told]) assert.doesNotMatch(s, /cannot be done before|you picked the day/, 'nothing left that calls a worked-out day theirs');
  for (const s of [SORT_INSTRUCTIONS, PLACE_INSTRUCTIONS]) assert.ok(!s.includes('\u2014'), 'no em dashes');

  // In a message about a task as it stands, a picked day that has passed is not named.
  const rows = derive([
    { id: 'p', content: 'Picked', labels: ['personal'], due: { date: day(-6) } },
    { id: 'o', content: 'Theirs', labels: ['personal'], due: { date: day(-1) }, fixed: true },
    { id: 't', content: 'Thought', labels: ['work', 'thought'], due: { date: day(-2) } },
    { id: 'r', content: 'Resting', labels: ['work', 'thought'], due: { date: day(1) } },
  ], TODAY);
  assert.equal(placeText(rows.get('p'), TODAY, { shown: true }), 'personal, any time');
  assert.equal(placeText(rows.get('o'), TODAY, { shown: true }), 'personal, yesterday');
  assert.equal(placeText(rows.get('t'), TODAY, { shown: true }), 'work, a thought to look at again');
  assert.equal(placeText(rows.get('r'), TODAY, { shown: true }), 'work, a thought to look at tomorrow');
  // Something they wait on: its day is the day to check, in the Ledger's words, theirs or not.
  const waits = derive([
    { id: 'w', content: 'Waiting on Kim for the draft', labels: ['work', 'waiting'], due: { date: day(-2) } },
    { id: 'x', content: 'Waiting on Lee for the key', labels: ['work', 'waiting'], due: { date: day(-1) }, fixed: true },
    { id: 'y', content: 'Waiting on Sam for the form', labels: ['personal', 'waiting'], due: { date: day(1) } },
  ], TODAY);
  assert.equal(placeText(waits.get('w'), TODAY, { shown: true }), 'work, check today');
  assert.equal(placeText(waits.get('x'), TODAY, { shown: true }), 'work, check today', 'not "yesterday", though the day was theirs');
  assert.equal(placeText(waits.get('y'), TODAY, { shown: true }), 'personal, check tomorrow');
  assert.equal(placeText({ area: 'personal', day: day(-1) }, TODAY), 'personal, yesterday', 'the record of how it was first filed keeps the plain day');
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
  const { sorter, store, done } = setup([reply([item({ change: true, title: 'Mark the survey as done' }), item({ change: true, title: 'Move the dentist to Friday' })])]);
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
  const steps = ['One', 'Two'].map((title) => ({ title, minutes: null, focus: 20, day: null }));
  const a = setup([reply(item({ title: 'Plan it', steps }))], [], { storage, store, locks: locks.window('a') });
  await tick();
  a.sorter.capture('plan it');
  const b = setup([reply(item({ title: 'Never', steps }))], [], { storage, store, locks: locks.window('b') });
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
      { change: 'x', title: '  Two\nlines ', steps: [{ title: 'Only one' }], urgent: '?', impact: 640, focus: null, sure: 100, day: '2020-01-01', time: '25:00', deadline: 'soon', minutes: -5, already: 't1' },
      { title: '' },
      { title: 'T', act: 3, work: 80, day: TODAY, minutes: 30, waiting: true },
      { title: 'Late', work: 80, day: day(9), deadline: day(4) },
    ],
    question: { ask: 'Only one way?', options: [{ label: 'Yes' }] },
  }, { refs, today: TODAY });
  assert.equal(items.length, 3, 'an entry with no title is left out');
  const [a, thought, late] = items;
  assert.deepEqual([a.type, a.title, a.side, a.deep, a.steps.length, a.day, a.time, a.deadline, a.minutes, a.already], ['task', 'Two lines', 'personal', false, 0, TODAY, null, null, 0, 'real']);
  assert.deepEqual([a.point.urgent, a.point.impact, a.point.sure], [40, 100, 90], 'scores stay on the scale, and only the person can be entirely sure');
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
    { id: 'a', content: 'Budget', labels: ['work'], due: { date: TODAY }, at: { ...POINT, on: TODAY } },
    { id: 'b', content: 'Someday', labels: ['personal', 'thought'], due: { date: day(9) } },
  ], TODAY);
  const lessons = [{ id: '1', text: 'Old one' }];
  const { system, text, refs } = sortRequest({ said: 'hi there', via: 'voice', side: 'work' }, { rows, lessons, today: TODAY });
  assert.equal(system[0].text, SORT_INSTRUCTIONS);
  assert.match(system[1].text, /Budget \| work \| day \S+ \| at 41 37 28 87 83 22$/m);
  assert.match(system[1].text, /Someday \| personal \| day \S+ \| a thought kept for later \| no place yet$/m);
  assert.match(system[1].text, /How full the days are\. \w{3} \d\d-\d\d: 1 work, 0 personal;/);
  assert.match(system[2].text, /- Old one\n\n/);
  assert.match(text, /said this out loud[\s\S]*hi there[\s\S]*marked it as work themselves/);
  assert.equal(refs.size, 2);
  assert.match(placeText(rows.get('a'), TODAY), /^work, today$/);
});

test('the shapes asked for are ones the API accepts: every object closed, every field required', () => {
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
  walk(PLACE_SCHEMA);
  assert.ok(unions <= 16, `${unions} fields that may be null`);
});

test('something that repeats is filed with its rule, and a rule the app cannot keep is written down', async () => {
  const { sorter, store, done } = setup([
    reply([
      item({ title: 'Pay rent', work: 11, repeat: 'every 22nd', day: day(3) }),
      item({ title: 'Look at the sky', work: 11, repeat: 'every full moon', note: 'Bring a coat' }),
      item({ title: 'Wonder about it', act: 8, repeat: 'every day' }),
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
