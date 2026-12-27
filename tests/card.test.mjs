// Which one thing the card on Home shows. What must hold: it is the first in the order that may be done now,
// it leaves alone what was put aside or belongs to another moment, and it does not jump about.

import test from 'node:test';
import assert from 'node:assert/strict';
import { derive, addDays } from '../js/core.js';
import { pickCard, faceOf, shownFace, stepOf, freshMemory, afterDone, afterRest, asksWhy, withTiny, withoutSkips } from '../js/card.js';

const TODAY = '2026-12-24';
const P = { urgent: 40, impact: 50, focus: 25, act: 90, work: 90, weight: 20, sure: 80, loss: 10, clock: 'flat', on: TODAY };
const task = (id, at = {}, o = {}) => ({
  id, content: o.content || id, labels: o.labels || ['work'], at: { ...P, ...at }, parent_id: o.parent || null, child_order: o.order || 0,
  due: { date: o.time ? `${o.day || TODAY}T${o.time}:00` : o.day || TODAY, string: o.every || '', is_recurring: Boolean(o.every) },
  deadline: o.deadline ? { date: o.deadline } : null, duration: o.minutes ? { amount: o.minutes, unit: 'minute' } : null,
  step: o.step || '', step_minutes: o.stepMinutes || 0, bundle: o.bundle || '', fixed: Boolean(o.fixed),
});
const at = (time) => new Date(`${TODAY}T${time}:00`);
const memory = (o = {}) => ({ ...freshMemory(null, TODAY), ...o });
function pick(items, { mode = 'all', now = at('10:00'), held = null, ...m } = {}) {
  const c = pickCard(derive(items, TODAY), { mode, today: TODAY, now, memory: memory(m), held });
  return c && (c.focus ? `focus: ${c.row.id}` : c.row.id);
}

test('one thing: the first in the order, on the side that shows, and nothing when nothing is there', () => {
  const list = [task('small', { impact: 20 }), task('big', { impact: 85 }), task('home', { impact: 95, work: 10 }, { labels: ['personal'] })];
  assert.equal(pick(list, { mode: 'work' }), 'big');
  assert.equal(pick(list, { mode: 'personal' }), 'home');
  assert.equal(pick([]), null);
  assert.equal(pick([task('idea', { act: 10, impact: 99 }, { labels: ['work', 'thought'] }), task('asked', { impact: 99 }, { labels: ['work', 'waiting'] })]), null, 'a thought is not work, and what waits on somebody is not theirs to do');
});

test('it looks a week ahead, but never before a day the person chose', () => {
  const soon = addDays(TODAY, 5);
  assert.equal(pick([task('due', { impact: 40 }), task('early', { impact: 90 }, { day: soon })]), 'early');
  assert.equal(pick([task('chosen', { impact: 90 }, { day: soon, fixed: true })]), null);
  assert.equal(pick([task('repeats', { impact: 90 }, { day: soon, every: 'every friday' })]), null);
  assert.equal(pick([task('timed', { impact: 90 }, { day: soon, time: '09:00' })]), null);
  assert.equal(pick([task('far', { impact: 90 }, { day: addDays(TODAY, 12) })]), null);
  assert.equal(pick([task('closing', { impact: 60, urgent: 88, loss: 80, clock: 'cliff' }, { day: addDays(TODAY, 12) })]), 'closing', 'unless waiting for its day would lose it');
});

test('a task with a time comes up at its time, and not in the morning for the afternoon', () => {
  const list = [task('call', { impact: 30 }, { time: '15:00' }), task('plan', { impact: 90 })];
  assert.equal(pick(list), 'plan');
  assert.equal(pick(list, { now: at('14:50') }), 'call');
  assert.equal(pick(list, { now: at('14:50'), held: { id: 'plan' } }), 'call');
  assert.equal(pick(list, { now: at('17:30') }), 'plan');
});

test('"Not now" rests that one for three hours, and nothing else about it changes', () => {
  const list = [task('a', { impact: 90 }), task('b', { impact: 50 })];
  const row = derive(list, TODAY).get('a');
  const m = afterRest(memory(), { row, focus: false }, at('10:00'));
  assert.equal(pick(list, m), 'b');
  assert.equal(pick(list, { ...m, now: at('12:59') }), 'b');
  assert.equal(pick(list, { ...m, now: at('13:01') }), 'a');
  assert.deepEqual(freshMemory(m, addDays(TODAY, 1), at('10:00')).rest, m.rest, 'a rest that began before midnight goes on');
  assert.deepEqual(freshMemory(m, TODAY, at('13:01')).rest, {});
});

test('the second "Not now" to one task asks what is in the way, and no other ever does', () => {
  const rows = derive([task('a'), task('b')], TODAY);
  const a = rows.get('a');
  let m = memory();
  const asked = [];
  for (let n = 1; n <= 20; n += 1) {
    if (asksWhy(m, 'a')) asked.push(n);
    m = afterRest(m, { row: a, focus: false }, at('10:00'));
  }
  assert.deepEqual(asked, [2]);
  assert.equal(asksWhy(m, 'b'), false, 'another task has a count of its own');
  assert.equal(asksWhy(afterRest(memory(), { row: rows.get('b'), focus: false }), 'b'), true);
});

test('the count of "Not now" is for the step: a step that was rewritten starts at one, and a smaller one made of it does not', () => {
  const rows = derive([task('a', {}, { step: 'Find the letter', stepMinutes: 2, minutes: 40 })], TODAY);
  const a = rows.get('a');
  const first = stepOf(shownFace(a, rows, memory()));
  assert.equal(first, 'Find the letter');
  const once = afterRest(memory(), { row: a, focus: false, step: first }, at('10:00'));
  assert.deepEqual(once.skips.a, { n: 1, day: TODAY, step: 'Find the letter' });
  assert.equal(asksWhy(once, 'a', first), true, 'the same step again asks');

  // Rewritten by "Change it", by Tell Claude or on another device: other words are another step.
  const next = 'Draft two lines of the answer';
  assert.equal(asksWhy(once, 'a', next), false, 'the first "Not now" to the new step does not ask');
  const anew = afterRest(once, { row: a, focus: false, step: next }, at('11:00'));
  assert.deepEqual(anew.skips.a, { n: 1, day: TODAY, step: next }, 'it starts at one');
  assert.equal(asksWhy(anew, 'a', next), true, 'the second one to it asks');
  assert.equal(asksWhy(anew, 'a', first), false, 'what was said to the step before is forgotten');
  const twice = afterRest(anew, { row: a, focus: false, step: next }, at('12:00'));
  assert.equal(twice.skips.a.n, 2);
  assert.equal(asksWhy(twice, 'a', next), false, 'and no later one does');

  // Made smaller for today: it is still that step, and what was counted for it goes on.
  const small = shownFace(a, rows, withTiny(once, shownFace(a, rows, once), 'Two minutes, then stop: Find the letter'));
  assert.equal(small.text, 'Two minutes, then stop: Find the letter');
  assert.equal(stepOf(small), 'Find the letter');
  assert.equal(stepOf({ text: 'Buy soap' }), 'Buy soap');

  // A count kept without the words of a step is a count for no step: it matches none that has words.
  assert.equal(asksWhy({ ...memory(), skips: { a: { n: 1, day: TODAY } } }, 'a', first), false);
  assert.equal(asksWhy({ ...memory(), skips: { a: { n: 1, day: TODAY } } }, 'a'), true);
});

test('the count of "Not now" lasts over the days, ends when something is done about the task, and is forgotten after three weeks', () => {
  const rows = derive([task('a'), task('b'), task('p'), task('s', {}, { parent_id: 'p' })], TODAY);
  const once = afterRest(memory(), { row: rows.get('a'), focus: false }, at('10:00'));
  const next = freshMemory(JSON.parse(JSON.stringify(once)), addDays(TODAY, 1), at('10:00'));
  assert.equal(asksWhy(next, 'a'), true, 'the day after, a second "Not now" asks');
  assert.equal(next.run, 0, 'while the rest of the day\'s memory starts again');
  assert.equal(asksWhy(freshMemory(once, addDays(TODAY, 21), at('10:00')), 'a'), true);
  assert.equal(asksWhy(freshMemory(once, addDays(TODAY, 22), at('10:00')), 'a'), false, 'forgotten');
  const twice = afterRest(next, { row: rows.get('a'), focus: false }, at('10:00'));
  assert.equal(freshMemory(twice, addDays(TODAY, 20), at('10:00')).skips.a.n, 2, 'each one counts from the day of the last');

  assert.equal(asksWhy(afterDone(once, rows.get('a')), 'a'), false, 'done');
  const inside = afterRest(memory(), { row: rows.get('p'), focus: false }, at('10:00'));
  assert.equal(asksWhy(afterDone(inside, rows.get('s'), rows.get('p')), 'p'), false, 'a step inside it done counts too');
  assert.equal(asksWhy(withoutSkips(once, 'a'), 'a'), false);
  assert.equal(withoutSkips(once, 'b'), once, 'nothing to forget: the same memory');

  assert.deepEqual(freshMemory({ day: TODAY, run: 2, rest: {} }, TODAY).skips, {}, 'a memory saved before this was counted');
  assert.deepEqual(freshMemory({ day: TODAY, skips: { a: 3, b: { n: 0, day: TODAY }, c: { n: 2 }, d: null, e: { n: 1, day: TODAY, step: 'Buy soap' } } }, TODAY).skips, { e: { n: 1, day: TODAY, step: 'Buy soap' } }, 'only counts it can read');
  assert.deepEqual(freshMemory({ day: TODAY, skips: 'x' }, TODAY).skips, {});
});

test('after three quick ones comes one that needs focus, unless something is about to be lost', () => {
  const list = [task('quick', { impact: 60 }), task('report', { impact: 80, focus: 80 }, { labels: ['work', 'deep'], minutes: 120 }), task('essay', { impact: 60, focus: 85 }, { labels: ['work', 'deep'] })];
  let m = memory();
  const done = [...derive(['q1', 'q2', 'q3'].map((id) => task(id)), TODAY).values()];
  m = afterDone(afterDone(m, done[0]), done[1]);
  assert.equal(pick([list[0], list[2]], m), 'quick');
  m = afterDone(m, done[2]);
  assert.equal(pick(list, m), 'focus: report');
  assert.equal(pick([...list, task('late', { impact: 40, urgent: 95, loss: 90, clock: 'cliff' })], m), 'late');
  const deep = derive(list, TODAY).get('report');
  assert.equal(afterDone(m, deep).run, 0);
  assert.equal(afterRest(m, { row: deep, focus: true }).run, 0, 'turned down: quick ones again');
  assert.equal(freshMemory(m, addDays(TODAY, 1)).run, 0, 'a new day starts at nothing');
});

test('after two from one bundle something else has a turn', () => {
  const list = [task('p1', { impact: 90 }, { bundle: 'Party' }), task('p2', { impact: 85 }, { bundle: 'Party' }), task('p3', { impact: 80 }, { bundle: 'Party' }), task('other', { impact: 40 })];
  const rows = derive(list, TODAY);
  let m = afterDone(memory(), rows.get('p1'));
  assert.equal(pick(list.slice(1), m), 'p2');
  m = afterDone(m, rows.get('p2'));
  assert.equal(pick(list.slice(2), m), 'other');
  assert.equal(pick([list[1], list[2]], m), 'p2', 'when there is nothing else, it goes on');
  const late = task('p4', { urgent: 95, loss: 90, clock: 'cliff' }, { bundle: 'Party' });
  assert.equal(pick([...list.slice(1), late], m), 'p4', 'and what is about to be lost does not wait its turn');
});

test('the card stays put while the list changes around it, except when something is about to be lost', () => {
  const list = [task('a', { impact: 50 }), task('b', { impact: 90 })];
  assert.equal(pick(list, { held: { id: 'a' } }), 'a');
  assert.equal(pick([...list, task('fire', { urgent: 96, loss: 90, clock: 'cliff' })], { held: { id: 'a' } }), 'fire');
  assert.equal(pick(list, { held: { id: 'gone' } }), 'b');
});

test('the big words are the first step, or the next one inside, or the task itself', () => {
  const list = [
    task('one', {}, { content: 'Book flights', step: 'Look up the dates', stepMinutes: 5, minutes: 10 }),
    task('vague', {}, { content: 'Thank the twelve', step: 'Write down their names', stepMinutes: 5 }),
    task('long', { focus: 80 }, { content: 'Write the report', step: 'Open the old one', stepMinutes: 5, minutes: 120 }),
    task('bare', {}, { content: 'Pay rent' }),
    task('again', { focus: 80 }, { content: 'Close the month', step: 'Open the bank', minutes: 90, every: 'every month' }),
    { ...task('trip', {}, { content: 'Plan the trip' }), step: 'unused' },
    { ...task('s2', {}, { content: 'Book a room', parent: 'trip', order: 2 }), due: null },
    { ...task('s1', {}, { content: 'Travel', parent: 'trip', order: 1 }), due: null },
    { ...task('s1a', {}, { content: 'Pick a week', parent: 's1', order: 1 }), due: null },
    { ...task('s1b', {}, { content: 'Book the train', parent: 's1', order: 2 }), due: null },
    task('dated', {}, { content: 'Send the form', parent: 'trip' }),
  ];
  const rows = derive(list, TODAY);
  const face = (id) => faceOf(rows.get(id), rows);
  assert.deepEqual(face('one'), { text: 'Look up the dates', of: 'Book flights', id: 'one', minutes: 5, part: false });
  assert.equal(face('long').part, true, 'its first step is not the whole of it, so Done has to ask');
  assert.equal(face('vague').part, true, 'and when nobody knows how long the whole takes');
  assert.equal(face('again').part, true);
  assert.equal(faceOf(rows.get('again'), rows, ['again']).text, 'Close the month', 'what repeats shows the rest of it once its step is done today');
  assert.deepEqual([face('bare').text, face('bare').of], ['Pay rent', '']);
  assert.deepEqual([face('trip').text, face('trip').of, face('trip').id], ['Pick a week', 'Plan the trip', 's1a'], 'the innermost step: Done finishes nothing that was not shown');
  assert.equal(face('dated').of, 'Plan the trip');
});

test('a task whose steps all wait for a day of their own is not offered itself', () => {
  assert.equal(pick([task('trip', { impact: 90 }), task('step', {}, { parent: 'trip', day: addDays(TODAY, 9) })]), null);
});

test('"Not now" on something with a time today: it is back when it starts, at the latest', () => {
  const now = new Date();
  now.setHours(10, 0, 0, 0);
  const row = (o) => ({ id: 'a', labels: [], bundle: null, day: memory().day, time: '', ...o });
  const until = (o) => new Date(afterRest(memory(), { row: row(o), focus: false }, now).rest.a);
  const hours = (d) => `${d.getHours()}:${d.getMinutes()}`;
  assert.equal(hours(until({ time: '10:05' })), '10:5');
  assert.equal(hours(until({})), '13:0');
  assert.equal(hours(until({ time: '17:00' })), '13:0');
  assert.equal(hours(until({ time: '09:30' })), '13:0', 'it has started already');
  assert.equal(hours(until({ time: '10:05', day: '2031-01-01' })), '13:0', 'another day');
});
