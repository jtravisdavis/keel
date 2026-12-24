// Where a thought sits and how hard it pulls. What must hold: the order follows what matters first and time
// second, small loud things stay small, and everything with a date drifts closer by itself.

import test from 'node:test';
import assert from 'node:assert/strict';
import { daysLeft, urgentIn, urgentNow, pullOf, pointOf, cleanPoint } from '../js/space.js';
import { derive, addDays, selectNow, selectAhead, audit } from '../js/core.js';

const P = { urgent: 50, impact: 50, focus: 40, act: 85, work: 85, weight: 30, sure: 80 };
const pull = (o, more) => pullOf({ ...P, ...o }, more);
const TODAY = '2026-12-24';
const task = (content, at, o = {}) => ({ id: content, content, labels: o.labels || ['work'], due: { date: o.day || TODAY }, at: at && { ...P, on: TODAY, ...at }, deadline: o.deadline ? { date: o.deadline } : null, parent_id: null });

test('urgency is a clock that halves with every ten points', () => {
  assert.deepEqual([90, 80, 70, 60, 50].map(daysLeft), [1, 2, 4, 8, 16]);
  for (const u of [95, 72, 41, 13]) assert.ok(Math.abs(urgentIn(daysLeft(u)) - u) < 1e-9, 'and it reads the same both ways');
  assert.equal(daysLeft(0), Infinity);
  assert.equal(urgentIn(Infinity), 0);
  assert.equal(urgentIn(-3), 100, 'what is past is as close as it gets');
});

test('the four corners come out in the right order, with everything between them in between', () => {
  const corners = [pull({ urgent: 85, impact: 85 }), pull({ urgent: 25, impact: 85 }), pull({ urgent: 85, impact: 25 }), pull({ urgent: 25, impact: 25 })];
  assert.deepEqual([...corners].sort((a, b) => b - a), corners, 'both, then what matters, then what is only loud, then neither');
  // No steps anywhere: a little more on either scale is always a little more pull.
  for (const key of ['urgent', 'impact']) {
    for (let n = 1; n <= 100; n += 1) assert.ok(pull({ [key]: n }) > pull({ [key]: n - 1 }), `${key} ${n}`);
  }
});

test('something small does not win by being loud, but the last day of a hard deadline always counts', () => {
  assert.ok(pull({ impact: 15, urgent: 100 }) < pull({ impact: 80, urgent: 30 }));
  assert.ok(pull({ impact: 20 }, { urgent: 100, lastDay: true }) > pull({ impact: 80, urgent: 30 }));
});

test('a quick thing that nags is worth a little more, an unsure guess a little less', () => {
  assert.ok(pull({ weight: 90, focus: 5 }) > pull({ weight: 5, focus: 5 }));
  assert.ok(pull({ weight: 90, focus: 5 }) < pull({ weight: 5, focus: 5, impact: 75 }), 'but never as much as mattering more');
  assert.ok(pull({ impact: 90, sure: 10 }) < pull({ impact: 90, sure: 90 }));
});

test('days pass and everything drifts closer by itself, within reason', () => {
  const week = { ...P, urgent: 60 }; // eight days
  assert.equal(urgentNow(week, { since: 0 }), 60);
  assert.equal(Math.round(urgentNow(week, { since: 6 })), 80, 'two days left');
  assert.equal(urgentNow({ ...P, urgent: 40 }, { since: 400 }), 65, 'time alone does not turn a someday into an emergency');
  assert.equal(urgentNow({ ...P, urgent: 0 }, { since: 400 }), 0, 'and what never presses never will');
  assert.equal(urgentNow({ ...P, urgent: 20 }, { deadline: 1 }), 90, 'a hard deadline is followed all the way');
  assert.ok(urgentNow({ ...P, urgent: 20 }, { timed: true }) >= 95);
});

test('the same list is in another order a week later, with nobody touching it', () => {
  const list = [task('Write the plan', { urgent: 35, impact: 88 }), task('Book the venue', { urgent: 50, impact: 48 }, { deadline: addDays(TODAY, 8) })];
  const order = (today) => {
    const now = selectNow(derive(list, today), 'work');
    return [...now.top, ...now.rest].map((r) => r.content);
  };
  assert.deepEqual(order(TODAY), ['Write the plan', 'Book the venue']);
  assert.deepEqual(order(addDays(TODAY, 7)), ['Book the venue', 'Write the plan']);
});

test('what belongs to both sides shows on both, and the count stays right', () => {
  const rows = derive([task('Dinner with a friend from work', { work: 52 }), task('Budget', { work: 90 }), task('Later for both', { work: 45 }, { labels: ['personal'], day: addDays(TODAY, 3) })], TODAY);
  const names = (mode) => selectNow(rows, mode).top.map((r) => r.content).sort();
  assert.deepEqual(names('work'), ['Budget', 'Dinner with a friend from work']);
  assert.deepEqual(names('personal'), ['Dinner with a friend from work']);
  assert.equal(selectAhead(rows, 'work', TODAY).length, 1);
  const a = audit(rows, TODAY);
  assert.deepEqual([a.total, a.placed, a.ok], [3, 3, true]);
});

test('a mark set by hand goes before the place, and a task without one gets a sensible guess', () => {
  const asPersonal = pointOf({ ...P, work: 88 }, { area: 'personal' });
  assert.ok(asPersonal.work < 50);
  assert.ok(pointOf({ ...P, act: 10 }, { area: 'work', thought: false }).act >= 35, 'a thought that was made a task');
  assert.ok(pointOf({ ...P, focus: 20 }, { area: 'work', deep: true }).focus >= 65);
  assert.ok(pointOf({ ...P, focus: 90 }, { area: 'work', deep: false }).focus < 65);
  const reply = pointOf(null, { area: 'work', reply: true });
  assert.ok(pullOf(reply) > pullOf(pointOf(null, { area: 'work' })), 'somebody waiting for an answer');
  assert.ok(reply.sure < 50);
});

test('only real scores are kept', () => {
  assert.equal(cleanPoint(null), null);
  assert.equal(cleanPoint({ urgent: null, impact: undefined }), null);
  assert.deepEqual(cleanPoint({ urgent: 61.6, impact: 'high', focus: NaN, sure: 130, on: TODAY }), { urgent: 62, sure: 100, on: TODAY });
});
