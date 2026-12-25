// Where a thought sits and where that puts it in the order. What must hold: what is about to be lost comes
// first, then what matters, as long as it is easy to start; small loud things stay small, and everything
// with a date drifts closer by itself.

import test from 'node:test';
import assert from 'node:assert/strict';
import { daysLeft, urgentIn, urgentNow, tideOf, wallOf, riskOf, reclock, pointOf, cleanPoint, AT_RISK } from '../js/space.js';
import { derive, addDays, selectNow, selectAhead, audit, fold, unfold } from '../js/core.js';

const P = { urgent: 50, impact: 50, focus: 40, act: 85, work: 85, weight: 30, sure: 80, loss: 10, clock: 'flat' };
const pull = (o, more) => tideOf({ ...P, ...o }, more).score;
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

test('waiting has a shape: a cliff costs nothing until the last safe start, a slope a little each day', () => {
  const risk = (o, more) => riskOf({ ...P, loss: 80, ...o }, more);
  assert.equal(risk({ clock: 'cliff', urgent: 55 }), 0, 'eleven days off, nothing is lost by leaving it');
  assert.ok(risk({ clock: 'cliff', urgent: 90 }) >= AT_RISK, 'with a day left it is');
  assert.ok(risk({ clock: 'cliff', urgent: 74 }, { minutes: 480 }) > risk({ clock: 'cliff', urgent: 74 }, { minutes: 15 }), 'a long one has to start sooner');
  assert.ok(risk({ clock: 'slope', urgent: 85 }) > risk({ clock: 'slope', urgent: 65 }));
  assert.equal(risk({ clock: 'grows', urgent: 95 }), 0);
  assert.ok(risk({ clock: 'flat', urgent: 95 }) < 0.02);
  assert.ok(pull({ clock: 'cliff', loss: 80, urgent: 90 }) > pull({ impact: 95, urgent: 60 }), 'what is about to be lost goes first');
});

test('a first step makes a thing easier to begin, and then the size of the whole hardly counts', () => {
  const big = { ...P, focus: 70, act: 55 };
  assert.ok(wallOf(big, { minutes: 240, step: true, stepMinutes: 5 }) < wallOf(big, { minutes: 240 }));
  assert.equal(wallOf(big, { minutes: 240, step: true, stepMinutes: 5 }), wallOf(big, { minutes: 60, step: true, stepMinutes: 5 }));
  assert.ok(pull({ focus: 70, act: 55 }, { minutes: 240, step: true }) > pull({ focus: 70, act: 55 }, { minutes: 240 }));
  assert.ok(pull({ focus: 10 }) > pull({ focus: 60 }), 'of two that matter alike, the easier one');
});

test('moving "how soon" by hand moves what waiting costs with it', () => {
  const now = reclock({ ...P, urgent: 92 });
  assert.equal(now.clock, 'slope');
  assert.ok(pull(now) > 2 * pull({ urgent: 92 }), 'or their move would hardly show');
  assert.deepEqual(reclock({ ...P, urgent: 20, loss: 70, clock: 'slope' }).clock, 'flat');
  assert.equal(reclock({ ...P, urgent: 92, clock: 'cliff', loss: 33 }).loss, 33, 'a deadline stays a deadline');
});

test('a bundle stands in the list as one thing, unless part of it is about to be lost', () => {
  const T = (name, bundle, at = {}, o = {}) => ({ ...task(name, at, o), bundle });
  const rows = derive([
    T('Order the cake', 'Party', { impact: 70 }), T('Buy candles', 'party', { impact: 40 }), T('Pick music', 'Party', { impact: 30 }),
    T('Send invites', 'Party', { impact: 20 }, { deadline: TODAY }), T('Budget', '', { impact: 60 }), T('Alone', 'Only one', { impact: 50 }), T('Taken out', '-', { impact: 45 }),
  ], TODAY);
  assert.equal(rows.get('Order the cake').bundle.size, 4, 'upper and lower case are the same name');
  assert.equal(rows.get('Alone').bundle, null, 'one task is no bundle');
  assert.equal(rows.get('Taken out').bundle, null);
  const now = selectNow(rows, 'all');
  const names = [...now.top, ...now.rest].map((r) => r.content);
  assert.deepEqual(names, ['Send invites', 'Budget', 'Alone', 'Taken out']);
  assert.deepEqual(now.top[0].more.map((r) => r.content), ['Order the cake', 'Buy candles', 'Pick music']);
  const late = fold([rows.get('Order the cake'), rows.get('Buy candles'), rows.get('Send invites')]);
  assert.deepEqual(late.map((r) => r.content), ['Order the cake', 'Send invites'], 'the one with a deadline today stands by itself');
  assert.equal(unfold(late).length, 3);
  const a = audit(rows, TODAY);
  assert.deepEqual([a.total, a.placed, a.ok], [7, 7, true], 'and what is tucked away still counts');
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
  assert.ok(tideOf(reply).score > tideOf(pointOf(null, { area: 'work' })).score, 'somebody waiting for an answer');
  assert.equal(pointOf(P, { area: 'work', deadline: true }).clock, 'cliff', 'a hard deadline is always one');
  assert.equal(pointOf({ ...P, loss: undefined, clock: undefined, urgent: 80 }, { area: 'work' }).clock, 'slope');
  assert.ok(reply.sure < 50);
});

test('only real scores are kept', () => {
  assert.equal(cleanPoint(null), null);
  assert.equal(cleanPoint({ urgent: null, impact: undefined }), null);
  assert.deepEqual(cleanPoint({ urgent: 61.6, impact: 'high', focus: NaN, sure: 130, loss: 44.4, clock: 'soon', on: TODAY }), { urgent: 62, sure: 100, loss: 44, on: TODAY });
  assert.deepEqual(cleanPoint({ clock: 'cliff' }), { clock: 'cliff' });
});
