// Rules for Tell Claude: what Claude is shown, how its answers are checked, and what is sent to the API.
// The requests go through the real SDK; only the network is a stand-in.

import test from 'node:test';
import assert from 'node:assert/strict';
import Anthropic from '../js/vendor/anthropic-sdk.js';
import { derive, DEFAULT_SETTINGS } from '../js/core.js';
import { MODEL, TOOLS, INSTRUCTIONS, describeTasks, readStep, resolveEdit, whenText, createAssistant, AssistantError } from '../js/assistant.js';

const TODAY = '2026-12-22'; // a Tuesday

const ITEMS = [
  { id: 'A1', content: 'Call the dentist', description: '', labels: ['personal'], due: { date: '2026-12-22' } },
  { id: 'B2', content: 'Write the donor update', description: 'Draft is in Docs', labels: ['work', 'deep'], due: { date: '2026-12-23T09:30:00' }, duration: { amount: 60, unit: 'minute' }, at: { urgent: 70, impact: 82, focus: 75, act: 90, work: 95, weight: 50, sure: 80, on: '2026-12-22' } },
  { id: 'C3', content: 'Weekly review', description: '', labels: ['work'], due: { date: '2026-12-28', is_recurring: true, string: 'every mon', lang: 'en' } },
  { id: 'D4', content: 'Budget numbers from Pete', description: '', labels: ['work', 'waiting'], due: { date: '2026-12-24' }, deadline: { date: '2026-12-31', lang: 'en' } },
  { id: 'E5', content: 'Renew passport', description: '', labels: [], due: null },
].map((t) => ({ checked: false, is_deleted: false, parent_id: null, added_at: '2026-12-01T00:00:00Z', deadline: null, duration: null, ...t }));

const rows = () => derive(ITEMS, TODAY, DEFAULT_SETTINGS);
const item = (id) => ITEMS.find((t) => t.id === id) || null;
const listing = () => describeTasks(rows(), { today: TODAY, now: new Date(2026, 11, 22, 14, 5), settings: DEFAULT_SETTINGS, zone: 'America/New_York' });
const refOf = (id) => listing().ids.get(id);
const NOTHING = { title: null, day: null, own_day: false, time: null, repeat: null, side: null, waiting: null, deep: null, minutes: null, deadline: null, note: null, impact: null, urgent: null, step: '', bundle: '' };
const edit = (id, input) => readStep({ id: 'toolu_1', name: 'edit_task', input: { task: refOf(id), ...NOTHING, ...input } }, { refs: listing().refs, item, today: TODAY });

test('Claude is shown every open task once, with a short ref instead of its id', () => {
  const l = listing();
  assert.equal(l.refs.size, ITEMS.length);
  assert.ok(!/A1|B2|C3|D4|E5/.test(l.text), 'long ids stay out of the text');
  const line = (id) => l.text.split('\n').find((x) => x.startsWith(`${l.ids.get(id)} |`));
  assert.match(line('B2'), /Write the donor update \| work \| own day 2026-12-23 09:30 \| deep \| 60 min \| impact 82, urgent 70 \| note: Draft is in Docs/);
  assert.match(line('A1'), /Call the dentist \| personal\?? \| day 2026-12-22/, 'a day the app picked is a plain day');
  assert.match(line('C3'), /\| own day 2026-12-28 \| repeats "every mon"/, 'a repeat keeps to its day');
  assert.match(INSTRUCTIONS, /own day: .*do not call it late, overdue or carried over/);
  assert.match(INSTRUCTIONS, /own_day, in a tool call: true only when the person named the day you pass.*False when you chose the day yourself/);
  assert.match(INSTRUCTIONS, /false when you pass no day\. When they name the day the task is already on \("that one is for today"\), pass that day with own_day true/);
  assert.match(INSTRUCTIONS, /A day that has already passed is never theirs either/);
  assert.doesNotMatch(INSTRUCTIONS, /when the day does not change/, 'the sentence the code did not follow is gone');
  assert.match(TOOLS.find((t) => t.name === 'edit_task').input_schema.properties.own_day.description, /today included, also when the task is already on that day\. False when you chose that day yourself, such as the day to check while they wait, and false when day is null/);
  assert.match(INSTRUCTIONS, /three days from today, with own_day false/);
  assert.match(INSTRUCTIONS, /Use today when they give no day, with own_day false/);
  assert.match(line('D4'), /waiting \| deadline 2026-12-31/);
  assert.match(line('E5'), /no date/);
  assert.match(l.text, /Days: Tue 2026-12-22 \(today\), Wed 2026-12-23 \(tomorrow\), Thu 2026-12-24/);
  assert.equal(l.now, 'Now: Tuesday 2026-12-22, 14:05 (America/New_York). Work hours are 08:30 to 18:00.');
  assert.ok(!l.text.includes('14:05'), 'the clock is kept apart so the list can be reused');
});

test('the tools are strict: every field is required and nothing else is allowed', () => {
  assert.deepEqual(TOOLS.map((t) => t.name), ['edit_task', 'finish_task', 'drop_task', 'add_task']);
  for (const tool of TOOLS) {
    assert.equal(tool.strict, true);
    assert.equal(tool.input_schema.additionalProperties, false);
    assert.deepEqual([...tool.input_schema.required].sort(), Object.keys(tool.input_schema.properties).sort());
    assert.ok(!JSON.stringify(tool).includes('nullable'));
  }
  // The API refuses a request with more than 16 fields that may be null.
  const loose = TOOLS.flatMap((t) => Object.values(t.input_schema.properties)).filter((p) => Array.isArray(p.type) || p.anyOf);
  assert.ok(loose.length <= 16, `${loose.length} fields may be null`);
  assert.ok(!INSTRUCTIONS.includes('\u2014'), 'no em dashes');
});

// What an approved edit changes.
const sent = (id, input) => resolveEdit(item(id), edit(id, input)).args;

test('moving a task keeps its time, and a repeating task keeps its rule', () => {
  const moved = edit('B2', { day: '2026-12-25', own_day: true });
  assert.equal(moved.ok, true);
  assert.deepEqual(moved.args, { due: { date: '2026-12-25T09:30:00' }, fixed: true }, 'a day they chose is kept, not offered before');
  assert.deepEqual(moved.lines, ['Day: tomorrow, Wed Dec 23 at 09:30 → Fri Dec 25 at 09:30']);
  assert.deepEqual(resolveEdit(item('B2'), moved), { args: { due: { date: '2026-12-25T09:30:00' }, fixed: true }, before: { due: { date: '2026-12-23T09:30:00' }, fixed: false } });
  // "Move it to today" is a day they chose too: it is kept as theirs, so it is carried if today passes.
  const toToday = edit('B2', { day: TODAY, own_day: true });
  assert.equal(toToday.ok, true);
  assert.equal(toToday.args.fixed, true, 'today, asked for, is their own day');

  assert.deepEqual(sent('C3', { day: '2026-12-29' }), { due: { date: '2026-12-29', string: 'every mon', is_recurring: true } });

  const timed = edit('A1', { time: '15:00' });
  assert.deepEqual(timed.args, { due: { date: '2026-12-22T15:00:00' } });
  assert.deepEqual(timed.lines, ['Time: today → today at 15:00']);

  assert.deepEqual(sent('B2', { time: 'none' }), { due: { date: '2026-12-23' } });
  const undated = edit('B2', { day: 'none' });
  assert.deepEqual(undated.args, { due: null });
  assert.deepEqual(undated.lines, ['Remove the date']);
  assert.deepEqual(sent('E5', { time: '08:00' }), { due: { date: '2026-12-22T08:00:00' } }, 'a time alone on an undated task means today');
});

test('a task can start, change and stop repeating, and a rule the app cannot keep is refused', () => {
  const start = edit('A1', { repeat: 'every 2 weeks' });
  assert.deepEqual(start.args, { due: { date: '2026-12-22', string: 'every 2 weeks', is_recurring: true } });
  assert.deepEqual(start.lines, ['Repeats every 2 weeks']);
  assert.deepEqual(sent('E5', { repeat: 'friday' }), { due: { date: '2026-12-25', string: 'every friday', is_recurring: true } }, 'a task with no date starts on the first day that fits');
  const change = edit('C3', { repeat: 'every tue', day: '2026-12-29' });
  assert.equal(change.args.due.string, 'every tue');
  assert.equal(change.lines.length, 2);
  const stop = edit('C3', { repeat: 'none' });
  assert.equal(stop.args.due.is_recurring, undefined);
  assert.deepEqual(stop.lines, ['Stop repeating']);
  assert.match(edit('C3', { repeat: 'every mon' }).problem, /already is that way/);
  assert.match(edit('A1', { repeat: 'every full moon' }).problem, /cannot repeat a task "every full moon"/);
  assert.match(edit('E5', { repeat: 'none' }).problem, /already is that way/);

  const ctx = { refs: listing().refs, item, today: TODAY };
  const add = (repeat, day) => readStep({ id: 'x', name: 'add_task', input: { title: 'Rent', day, time: null, repeat, side: 'personal', waiting: false, deep: false, minutes: null, deadline: null, note: null } }, ctx);
  assert.deepEqual([add('every 1st', 'none').add.day, add('every 1st', 'none').add.repeat], ['2027-01-01', 'every 1st']);
  assert.ok(add('every 1st', TODAY).lines.includes('Repeats every 1st'));
  assert.match(add('now and then', TODAY).problem, /cannot repeat/);
});

test('labels, length, deadline, note, title and rank each change only what was asked', () => {
  assert.deepEqual(sent('A1', { side: 'work' }), { labels: ['work'] });
  assert.deepEqual(sent('A1', { waiting: true }), { labels: ['personal', 'waiting'] });
  assert.deepEqual(sent('D4', { waiting: false }), { labels: ['work'] });
  assert.deepEqual(sent('B2', { deep: false }), { labels: ['work'] });
  assert.deepEqual(sent('E5', { side: 'personal' }), { labels: ['personal'] });
  assert.deepEqual(sent('A1', { minutes: 30 }), { duration: { amount: 30, unit: 'minute' } });
  assert.deepEqual(sent('B2', { minutes: 0 }), { duration: null });
  assert.deepEqual(sent('A1', { deadline: '2026-12-30' }), { deadline: { date: '2026-12-30' } });
  assert.deepEqual(sent('D4', { deadline: 'none' }), { deadline: null });
  assert.deepEqual(sent('A1', { note: 'Ask about Friday' }), { description: 'Ask about Friday' });
  assert.deepEqual(sent('B2', { note: '' }), { description: '' });
  assert.deepEqual(sent('A1', { title: 'Call Dr. Lan' }), { content: 'Call Dr. Lan' });
  assert.deepEqual(sent('A1', { impact: 92, urgent: 95 }), { at: { impact: 92, urgent: 95 } }, 'one with no place yet keeps these two when it gets the rest');
  const placed = item('B2').at;
  assert.deepEqual(sent('B2', { impact: 30 }), { at: { ...placed, impact: 30, sure: 95 } });
  assert.deepEqual(sent('B2', { urgent: 20 }), { at: { ...placed, urgent: 20, sure: 95, on: TODAY } }, 'the clock starts again when they set it');

  const both = edit('A1', { day: '2026-12-26', own_day: true, waiting: true, note: 'Left a voicemail' });
  assert.equal(both.lines.length, 3);
  const { args, before } = resolveEdit(item('A1'), both);
  assert.deepEqual(args, { due: { date: '2026-12-26' }, fixed: true, description: 'Left a voicemail', labels: ['personal', 'waiting'] });
  assert.deepEqual(before, { due: { date: '2026-12-22' }, fixed: false, description: '', labels: ['personal'] }, 'Undo puts back exactly what changed');
});

test('a day is theirs only when Claude says they named it', () => {
  const tool = TOOLS.find((t) => t.name === 'edit_task').input_schema;
  assert.ok(tool.required.includes('own_day') && tool.properties.own_day.type === 'boolean', 'a plain yes or no, so the count of fields that may be null stays at 16');

  // A day Claude chose: the day to check while they wait, three days on. Not theirs, whatever it was before.
  const waits = edit('A1', { waiting: true, day: '2026-12-25' });
  assert.deepEqual(resolveEdit(item('A1'), waits).args, { due: { date: '2026-12-25' }, labels: ['personal', 'waiting'] }, 'Fixed day stays empty');
  const own = { ...item('A1'), fixed: true };
  const ctx = { refs: listing().refs, item: (id) => (id === 'A1' ? own : item(id)), today: TODAY };
  const from = (input) => readStep({ id: 'toolu_2', name: 'edit_task', input: { task: refOf('A1'), ...NOTHING, ...input } }, ctx);
  const lost = resolveEdit(own, from({ waiting: true, day: '2026-12-25' }));
  assert.equal(lost.args.fixed, false, 'a day they had chosen is no longer theirs once Claude moves it');
  assert.equal(lost.before.fixed, true, 'and Undo gives it back');
  assert.equal('fixed' in resolveEdit(own, from({ waiting: true })).args, false, 'waiting with no new day leaves their day alone');
  assert.equal('fixed' in resolveEdit(own, from({ waiting: false })).args, false, 'so does stopping');
  assert.equal(from({ day: 'none' }).args.fixed, false, 'no date, no day of their own');

  // A later day Claude picked for them is not theirs either. The one they named is.
  assert.deepEqual(edit('A1', { day: '2026-12-28' }).args, { due: { date: '2026-12-28' } });
  assert.deepEqual(edit('A1', { day: '2026-12-28', own_day: true }).args, { due: { date: '2026-12-28' }, fixed: true });
  assert.deepEqual(edit('A1', { own_day: true, note: 'x' }).args, { description: 'x' }, 'own_day with no day changes nothing about the day');

  // They name the day a task is already on, which the app had picked: it becomes theirs, and the change says so.
  const claim = edit('A1', { day: TODAY, own_day: true });
  assert.deepEqual([claim.ok, claim.args, claim.lines], [true, { fixed: true }, ['Day: today, as the day you chose']]);
  assert.deepEqual(resolveEdit(item('A1'), claim).before, { fixed: false });
  assert.match(edit('A1', { day: TODAY }).problem, /already is that way/, 'Claude repeating the day claims nothing');
  assert.match(from({ day: TODAY, own_day: true }).problem, /already is that way/, 'theirs already');
  assert.match(edit('B2', { day: '2026-12-23', own_day: true }).problem, /already is that way/, 'a time makes the day theirs anyway');
  assert.match(edit('C3', { day: '2026-12-28', own_day: true }).problem, /already is that way/, 'and so does a repeat');
  assert.deepEqual(edit('A1', { day: TODAY, own_day: true, time: '15:00' }).args, { due: { date: '2026-12-22T15:00:00' }, fixed: true }, 'named along with a time');
});

test('a day that has passed is never theirs, and stopping waiting frees a day to check that has passed', () => {
  const past = '2026-12-20';
  const ctx = (it) => ({ refs: listing().refs, item: (id) => (id === it.id ? it : item(id)), today: TODAY });
  const on = (it, input) => readStep({ id: 'toolu_3', name: 'edit_task', input: { task: refOf(it.id), ...NOTHING, ...input } }, ctx(it));

  // Named or not, a day already gone is not marked: the task would be carried the moment it was saved.
  assert.deepEqual(edit('A1', { day: past, own_day: true }).args, { due: { date: past } });
  const own = { ...item('A1'), fixed: true };
  assert.deepEqual(on(own, { day: past, own_day: true }).args, { due: { date: past }, fixed: false }, 'and the mark comes off a day that was theirs');
  const old = { ...item('A1'), due: { date: past } };
  assert.match(on(old, { day: past, own_day: true }).problem, /already is that way/, 'naming a day gone by that the task is on claims nothing');
  assert.equal(derive([{ ...old, ...on(own, { day: past, own_day: true }).args }], TODAY).get('A1').rolled, 0, 'so nothing is carried at once');
  const base = { time: null, repeat: '', side: 'work', waiting: false, deep: false, minutes: null, deadline: null, note: null, step: '', bundle: '' };
  const added = readStep({ id: 'n', name: 'add_task', input: { ...base, title: 'Post the letter', day: past, own_day: true } }, ctx(own));
  assert.deepEqual([added.add.day, added.add.fixed], [past, false], 'the same for a new task');
  assert.equal(readStep({ id: 'o', name: 'add_task', input: { ...base, title: 'Post the letter', day: TODAY, own_day: true } }, ctx(own)).add.fixed, true, 'today has not passed');

  // "Stop waiting", said to Claude, does what the button does. D4 waits on someone, with a day still to come.
  const later = { ...item('D4'), fixed: true };
  assert.deepEqual(resolveEdit(later, on(later, { waiting: false })).args, { labels: ['work'] }, 'a day still to come stays, and stays theirs');
  const gone = { ...item('D4'), due: { date: past }, fixed: true };
  const step = on(gone, { waiting: false });
  assert.deepEqual(step.lines, ['Stop waiting', `Day: ${whenText(past, null, TODAY)} → today`]);
  const freed = resolveEdit(gone, step);
  assert.deepEqual(freed.args, { due: { date: TODAY }, fixed: false, labels: ['work'] }, 'a day to check that has passed is no promise');
  assert.deepEqual(freed.before, { due: { date: past }, fixed: true, labels: ['work', 'waiting'] }, 'and Undo puts all of it back');
  const plain = { ...item('D4'), due: { date: past } };
  assert.deepEqual(resolveEdit(plain, on(plain, { waiting: false })).args, { due: { date: TODAY }, labels: ['work'] });
  assert.deepEqual(resolveEdit(gone, on(gone, { waiting: false, day: '2026-12-26', own_day: true })).args, { due: { date: '2026-12-26' }, labels: ['work'] }, 'a day they name in the same breath is the one that counts');
  const weekly = { ...item('D4'), due: { date: past, is_recurring: true, string: 'every sun' } };
  assert.deepEqual(resolveEdit(weekly, on(weekly, { waiting: false })).args, { due: { date: TODAY, string: 'every sun', is_recurring: true }, labels: ['work'] }, 'a repeat keeps its rule');
});

test('a first step and a bundle are changed by saying so, and only then', () => {
  assert.deepEqual(sent('A1', { step: 'Find the number' }), { step: 'Find the number', step_minutes: 0 });
  assert.deepEqual(edit('A1', { bundle: 'Move house' }).lines, ['Put with Move house']);
  assert.deepEqual(sent('A1', { bundle: 'Move house' }), { bundle: 'Move house' });
  assert.match(edit('A1', { bundle: 'none' }).problem, /already is that way/, 'it is in none');
  const packed = { ...ITEMS[0], step: 'Find the number', bundle: 'Move house' };
  const step = (input) => readStep({ id: 'x', name: 'edit_task', input: { task: refOf('A1'), ...NOTHING, ...input } }, { refs: listing().refs, item: () => packed, today: TODAY });
  const out = resolveEdit(packed, step({ bundle: 'none' }));
  assert.deepEqual(out, { args: { bundle: '-' }, before: { bundle: 'Move house' } }, 'marked as taken out, so nothing puts it back');
  assert.match(step({ step: 'Find the number', bundle: 'Move house' }).problem, /already is that way/);
  const text = describeTasks(derive([packed], TODAY), { today: TODAY }).text;
  assert.match(text, /in bundle "Move house" \| first step "Find the number"/);
});

test('two changes to one task do not undo each other', () => {
  const waiting = edit('A1', { waiting: true });
  const side = edit('A1', { side: 'work' });
  const afterFirst = { ...item('A1'), ...resolveEdit(item('A1'), waiting).args };
  assert.deepEqual(resolveEdit(afterFirst, side).args, { labels: ['waiting', 'work'] }, 'the second keeps what the first added');
  assert.deepEqual(resolveEdit(item('A1'), side).args, { labels: ['work'] }, 'and works alone when the first was left out');
});

test('a change that cannot be made is refused with a reason, never guessed', () => {
  assert.match(edit('A1', { day: '2026-02-30' }).problem, /not a day/);
  assert.match(edit('A1', { day: 'friday' }).problem, /not a day/);
  assert.match(edit('A1', { time: '25:00' }).problem, /not a time/);
  assert.match(edit('A1', { minutes: -5 }).problem, /not a length/);
  assert.match(edit('A1', { deadline: 'soon' }).problem, /not a day/);
  assert.match(edit('A1', { title: '   ' }).problem, /empty/);
  assert.match(edit('A1', { side: 'personal', day: '2026-12-22' }).problem, /already/, 'nothing would change');
  assert.match(edit('A1', {}).problem, /already/);

  const ctx = { refs: listing().refs, item, today: TODAY };
  const gone = readStep({ id: 'toolu_2', name: 'finish_task', input: { task: 't99' } }, ctx);
  assert.equal(gone.ok, false);
  assert.match(gone.problem, /no longer on the list/);
  const raw = readStep({ id: 'toolu_3', name: 'finish_task', input: { task: 'A1' } }, ctx);
  assert.equal(raw.ok, false, 'an id is not a ref');
  const odd = readStep({ id: 'toolu_4', name: 'delete_everything', input: {} }, ctx);
  assert.equal(odd.ok, false);
  const stale = readStep({ id: 'toolu_5', name: 'drop_task', input: { task: refOf('A1') } }, { ...ctx, item: () => null });
  assert.match(stale.problem, /no longer on the list/);
});

test('finishing, dropping and adding are described in plain words', () => {
  const ctx = { refs: listing().refs, item, today: TODAY };
  const done = readStep({ id: 'a', name: 'finish_task', input: { task: refOf('A1') } }, ctx);
  assert.deepEqual([done.ok, done.kind, done.id, done.title, done.lines], [true, 'finish', 'A1', 'Call the dentist', ['Finish']]);
  const again = readStep({ id: 'b', name: 'finish_task', input: { task: refOf('C3') } }, ctx);
  assert.match(again.lines[0], /comes back/);
  const drop = readStep({ id: 'c', name: 'drop_task', input: { task: refOf('A1') } }, ctx);
  assert.match(drop.lines[0], /stays in your history/);

  const add = readStep({ id: 'd', name: 'add_task', input: { title: 'Email Sarah the report', day: '2026-12-23', own_day: true, time: '10:00', repeat: '', side: 'work', waiting: false, deep: true, minutes: 45, deadline: '2026-12-24', note: 'Use the Q4 numbers', step: 'Open the draft', bundle: 'Year end' } }, ctx);
  assert.equal(add.ok, true);
  assert.deepEqual(add.add, { content: 'Email Sarah the report', description: 'Use the Q4 numbers', labels: ['work', 'deep'], day: '2026-12-23', time: '10:00', repeat: '', minutes: 45, deadline: '2026-12-24', fixed: true, step: 'Open the draft', bundle: 'Year end' });
  assert.deepEqual(add.lines, ['tomorrow, Wed Dec 23 at 10:00, Work, needs a block of time, 45 min', 'Deadline: Thu Dec 24', 'First step: Open the draft', 'Put with Year end', 'Note: Use the Q4 numbers']);

  // Today is theirs only when they named it. When Claude fills in today, the app picked the day.
  const base = { time: null, repeat: '', side: 'work', waiting: false, deep: false, minutes: null, deadline: null, note: null, step: '', bundle: '' };
  assert.equal(readStep({ id: 'g', name: 'add_task', input: { ...base, title: 'Call the bank', day: TODAY, own_day: true } }, ctx).add.fixed, true);
  assert.equal(readStep({ id: 'h', name: 'add_task', input: { ...base, title: 'Sort the shelf', day: TODAY, own_day: false } }, ctx).add.fixed, false);
  assert.equal(readStep({ id: 'i', name: 'add_task', input: { ...base, title: 'No day at all', day: 'none', own_day: true } }, ctx).add.fixed, false);
  // The same on any later day: one Claude chose is not theirs, one they named is.
  assert.equal(readStep({ id: 'j', name: 'add_task', input: { ...base, title: 'Look into the grant', day: '2026-12-29', own_day: false } }, ctx).add.fixed, false);
  assert.equal(readStep({ id: 'k', name: 'add_task', input: { ...base, title: 'Look into the grant', day: '2026-12-29', own_day: true } }, ctx).add.fixed, true);
  assert.equal(readStep({ id: 'l', name: 'add_task', input: { ...base, title: 'Budget from the office', day: '2026-12-25', own_day: false, waiting: true } }, ctx).add.fixed, false, 'the day to check on a new waiting task');
  assert.equal(readStep({ id: 'm', name: 'add_task', input: { ...base, title: 'Old stand-in', day: '2026-12-29' } }, ctx).add.fixed, false, 'no answer counts as no');
  const addTool = TOOLS.find((t) => t.name === 'add_task').input_schema;
  assert.ok(addTool.required.includes('own_day') && addTool.properties.own_day.type === 'boolean');

  const bare = readStep({ id: 'e', name: 'add_task', input: { title: 'Buy stamps', day: 'none', time: '09:00', repeat: '', side: 'personal', waiting: false, deep: false, minutes: null, deadline: null, note: null } }, ctx);
  assert.deepEqual(bare.add, { content: 'Buy stamps', description: '', labels: ['personal'], day: null, time: null, repeat: '', minutes: 0, deadline: null, fixed: false, step: '', bundle: '' });
  assert.match(readStep({ id: 'f', name: 'add_task', input: { title: '', day: TODAY, time: null, repeat: '', side: 'work', waiting: false, deep: false, minutes: null, deadline: null, note: null } }, ctx).problem, /no title/);

  assert.equal(whenText(null, null, TODAY), 'no date');
  assert.equal(whenText(TODAY, '08:00', TODAY), 'today at 08:00');
});

// ---------- the API, through the real SDK with a stand-in network ----------

const memory = (seed = {}) => {
  const m = new Map(Object.entries(seed));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_test' } });
const reply = (content, stop = 'tool_use') => ({
  id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content, stop_reason: stop, stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 5 },
});
const apiError = (status, type, message) => json({ type: 'error', error: { type, message } }, status);

/** A stand-in for api.anthropic.com that records what it was sent and answers from a queue. */
function standIn(answers) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ url: String(url), method: init.method || 'GET', headers, body: init.body ? JSON.parse(init.body) : null });
    const next = answers.shift();
    if (!next) throw new Error('the test ran out of answers');
    if (typeof next === 'function') return next(init);
    return next;
  };
  return { fetch, calls };
}

const make = (answers, { key = 'sk-ant-test-key' } = {}) => {
  const net = standIn(answers);
  const storage = memory(key ? { 'keel.claude.key': key } : {});
  const assistant = createAssistant({ loadSdk: async () => Anthropic, storage, fetch: net.fetch, maxRetries: 0 });
  const chat = () => assistant.start({ rows: rows(), item, today: TODAY, now: new Date(2026, 11, 22, 14, 5), settings: DEFAULT_SETTINGS, zone: 'America/New_York' });
  return { ...net, storage, assistant, chat };
};

test('a request goes to Sonnet with the task list, and the answer comes back as a plan', async () => {
  const thinking = { type: 'thinking', thinking: '', signature: 'sig_abc' };
  const t = make([
    json(reply([
      thinking,
      { type: 'text', text: 'Moving the dentist call to Friday.' },
      { type: 'tool_use', id: 'toolu_a', name: 'edit_task', input: { task: refOf('A1'), ...NOTHING, day: '2026-12-25' } },
      { type: 'tool_use', id: 'toolu_b', name: 'finish_task', input: { task: 't99' } },
    ])),
    json(reply([{ type: 'text', text: 'Which one do you mean?' }], 'end_turn')),
  ]);
  const chat = t.chat();
  const plan = await chat.send('move the dentist thing to friday');
  assert.equal(plan.kind, 'plan');
  assert.equal(plan.say, 'Moving the dentist call to Friday.');
  assert.deepEqual(plan.steps.map((s) => [s.ok, s.kind, s.id]), [[true, 'edit', 'A1'], [false, 'finish', null]]);

  const first = t.calls[0];
  assert.equal(first.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(first.headers.get('authorization'), 'Bearer sk-ant-test-key');
  assert.equal(first.headers.get('anthropic-dangerous-direct-browser-access'), 'true');
  assert.match(first.headers.get('anthropic-beta'), /server-side-fallback-2026-07-01/);
  assert.equal(first.body.model, 'claude-sonnet-5-6');
  assert.equal(first.body.fallbacks, 'default');
  assert.deepEqual(first.body.output_config, { effort: 'low' });
  assert.ok(!('thinking' in first.body) && !('tool_choice' in first.body) && !('temperature' in first.body));
  assert.equal(first.body.system.length, 3);
  assert.equal(first.body.system[0].text, INSTRUCTIONS);
  assert.deepEqual(first.body.system[1].cache_control, { type: 'ephemeral' });
  assert.match(first.body.system[2].text, /^Now: Tuesday 2026-12-22, 14:05/);
  assert.deepEqual(first.body.tools, TOOLS);
  assert.deepEqual(first.body.messages, [{ role: 'user', content: [{ type: 'text', text: 'move the dentist thing to friday' }] }]);
  assert.ok(!JSON.stringify(first.body).includes('A1'), 'long ids are not sent');

  // The person answers instead of approving: every proposed change gets a result first.
  const again = await chat.send('no, the other one');
  assert.deepEqual(again, { kind: 'reply', say: 'Which one do you mean?' });
  const second = t.calls[1].body;
  assert.deepEqual(second.system, first.body.system, 'the start of the conversation never changes');
  assert.deepEqual(second.messages.slice(0, 1), first.body.messages);
  assert.deepEqual(second.messages[1].content[0], thinking, 'the reply goes back unchanged, thinking included');
  assert.equal(second.messages[1].content.length, 4);
  assert.deepEqual(second.messages[2].content, [
    { type: 'tool_result', tool_use_id: 'toolu_a', content: 'Not applied. The person sent a new message instead.' },
    { type: 'tool_result', tool_use_id: 'toolu_b', content: 'Not applied. That task is no longer on the list.', is_error: true },
    { type: 'text', text: 'no, the other one' },
  ]);
});

test('a reply that did not fit the tools is thrown away and asked for once more', async () => {
  const bad = json(reply([{ type: 'tool_use', id: 'toolu_x', name: 'drop_task', input: { task: refOf('A1') } }], 'schema_enforcement_failed'));
  const t = make([bad, json(reply([{ type: 'tool_use', id: 'toolu_y', name: 'finish_task', input: { task: refOf('A1') } }]))]);
  const plan = await t.chat().send('done with the dentist');
  assert.deepEqual(plan.steps.map((s) => [s.toolUseId, s.kind]), [['toolu_y', 'finish']]);
  assert.deepEqual(t.calls[1].body, t.calls[0].body, 'the same request, nothing from the bad reply');

  const twice = make([
    json(reply([], 'schema_enforcement_failed')),
    json(reply([{ type: 'tool_use', id: 'toolu_z', name: 'drop_task', input: { task: refOf('A1') } }], 'schema_enforcement_failed')),
  ]);
  await assert.rejects(twice.chat().send('drop it'), (e) => e instanceof AssistantError && e.code === 'shape');
});

test('tool calls count only when Claude stopped to make them', async () => {
  const t = make([json(reply([{ type: 'text', text: 'Done thinking.' }, { type: 'tool_use', id: 'toolu_q', name: 'drop_task', input: { task: refOf('A1') } }], 'end_turn'))]);
  assert.deepEqual(await t.chat().send('hm'), { kind: 'reply', say: 'Done thinking.' });
});

test('each way a request can fail gets its own plain message, and the conversation survives', async () => {
  const cases = [
    [json(reply([], 'refusal')), 'refused'],
    [json(reply([{ type: 'text', text: 'Moving' }], 'max_tokens')), 'cutoff'],
    [apiError(401, 'authentication_error', 'invalid x-api-key'), 'auth'],
    [apiError(402, 'billing_error', 'no credit'), 'billing'],
    [apiError(403, 'permission_error', 'not allowed'), 'permission'],
    [apiError(429, 'rate_limit_error', 'slow down'), 'limit'],
    [apiError(529, 'overloaded_error', 'overloaded'), 'busy'],
    [apiError(500, 'api_error', 'oops'), 'busy'],
    [apiError(413, 'request_too_large', 'too big'), 'request'],
    [() => { throw new TypeError('Failed to fetch'); }, 'offline'],
  ];
  for (const [answer, code] of cases) {
    const t = make([answer, json(reply([{ type: 'text', text: 'Hello.' }], 'end_turn'))]);
    const chat = t.chat();
    await assert.rejects(chat.send('move it'), (e) => e instanceof AssistantError && e.code === code && e.message.length > 10 && !e.message.includes('\u2014'), code);
    assert.deepEqual(await chat.send('move it'), { kind: 'reply', say: 'Hello.' }, `${code}: trying again works`);
    assert.equal(t.calls[1].body.messages.length, 1, `${code}: the failed request left nothing behind`);
  }
});

test('a key that may not use the fallback option still works without it', async () => {
  const t = make([
    apiError(400, 'invalid_request_error', 'fallbacks: Extra inputs are not permitted'),
    json(reply([{ type: 'text', text: 'Hi.' }], 'end_turn')),
    json(reply([{ type: 'text', text: 'Hi again.' }], 'end_turn')),
  ]);
  const chat = t.chat();
  assert.equal((await chat.send('hello')).say, 'Hi.');
  assert.ok('fallbacks' in t.calls[0].body && t.calls[0].headers.get('anthropic-beta'));
  assert.ok(!('fallbacks' in t.calls[1].body) && !t.calls[1].headers.get('anthropic-beta'));
  assert.equal((await chat.send('and again')).say, 'Hi again.');
  assert.equal(t.calls.length, 3, 'it does not ask twice every time');
  assert.ok(!('fallbacks' in t.calls[2].body) && !t.calls[2].headers.get('anthropic-beta'));

  const real = make([apiError(400, 'invalid_request_error', 'bad'), apiError(400, 'invalid_request_error', 'messages: something specific')]);
  await assert.rejects(real.chat().send('hello'), (e) => e.code === 'request' && /something specific/.test(e.message), 'a real 400 shows what the API said');
});

test('stopping a request is not an error to show', async () => {
  const stop = new AbortController();
  const t = make([(init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  })]);
  const pending = t.chat().send('move it', { signal: stop.signal });
  setTimeout(() => stop.abort(), 20);
  await assert.rejects(pending, (e) => e.code === 'stopped');
});

test('nothing is sent without words or without a key', async () => {
  const t = make([]);
  await assert.rejects(t.chat().send('   '), (e) => e.code === 'empty');
  const none = make([], { key: '' });
  assert.equal(none.assistant.hasKey, false);
  await assert.rejects(none.chat().send('move it'), (e) => e.code === 'nokey');
  assert.equal(t.calls.length + none.calls.length, 0);
});

test('a pasted key is checked before it is kept, and stays on the device', async () => {
  const good = make([json({ id: MODEL, type: 'model', display_name: 'Claude Sonnet 5.6', created_at: '2026-01-01T00:00:00Z' })], { key: '' });
  assert.deepEqual(await good.assistant.saveKey('  sk-ant-new  '), { checked: true });
  assert.equal(good.storage.getItem('keel.claude.key'), 'sk-ant-new');
  assert.equal(good.calls[0].url, `https://api.anthropic.com/v1/models/${MODEL}`);
  assert.equal(good.calls[0].headers.get('authorization'), 'Bearer sk-ant-new');
  assert.equal(good.assistant.hasKey, true);
  good.assistant.forgetKey();
  assert.equal(good.assistant.hasKey, false);

  const bad = make([apiError(401, 'authentication_error', 'invalid x-api-key')], { key: '' });
  await assert.rejects(bad.assistant.saveKey('sk-ant-wrong'), (e) => e.code === 'auth');
  assert.equal(bad.assistant.hasKey, false, 'a refused key is not kept');

  const offline = make([() => { throw new TypeError('Failed to fetch'); }], { key: '' });
  assert.deepEqual(await offline.assistant.saveKey('sk-ant-later'), { checked: false }, 'kept unchecked when there is no connection');
  assert.equal(offline.assistant.hasKey, true);

  await assert.rejects(make([], { key: '' }).assistant.saveKey('  '), (e) => e.code === 'nokey');
});
