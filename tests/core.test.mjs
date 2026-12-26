import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDue, addDays, diffDays, relativeDay, guessArea, autoMode, nextBoundary, DEFAULT_SETTINGS,
  derive, audit, reasonFor, claudeSession, looksLikeWaiting, waitingWho, parseCapture, reentry,
  selectNow, selectWaiting, selectDeep, selectAhead, selectUnclear, selectCarried, ownDay, dayWords, dayMeaning, afterWaiting, byRank, BUCKETS, pillFor,
} from '../js/core.js';

const TODAY = '2026-12-22';
let seq = 0;
const task = (content, o = {}) => ({
  id: o.id || `t${(seq += 1)}`,
  content,
  description: o.description || '',
  labels: o.labels || [],
  due: o.day === undefined ? null : { date: o.day, string: o.every || '', is_recurring: Boolean(o.every) },
  deadline: o.deadline ? { date: o.deadline } : null,
  duration: o.minutes ? { amount: o.minutes, unit: 'minute' } : null,
  at: o.at || null,
  fixed: Boolean(o.fixed),
  parent_id: o.parent || null,
  checked: Boolean(o.checked),
  is_deleted: Boolean(o.deleted),
  added_at: o.added || '2026-12-10T03:00:00Z',
  updated_at: o.updated || '2026-12-10T03:00:00Z',
});

test('dates: plain day, floating time and fixed moment are all read', () => {
  assert.deepEqual(parseDue({ date: '2026-12-22' }), { day: '2026-12-22', time: null });
  assert.deepEqual(parseDue({ date: '2026-12-22T09:00:00' }), { day: '2026-12-22', time: '09:00' });
  const fixed = parseDue({ date: '2026-12-22T12:00:00Z' });
  assert.match(fixed.day, /^2026-12-2[123]$/);
  assert.match(fixed.time, /^\d\d:\d\d$/);
  assert.equal(parseDue(null), null);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(diffDays('2027-01-01', '2026-12-22'), 10);
  assert.equal(relativeDay('2026-12-23', TODAY), 'tomorrow');
});

test('every open task lands in exactly one place, for 300 random lists', () => {
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  for (let run = 0; run < 300; run += 1) {
    const items = [];
    const n = 1 + Math.floor(Math.random() * 60);
    for (let i = 0; i < n; i += 1) {
      const parent = items.length && Math.random() < 0.25 ? pick(items).id : null;
      items.push(task(pick(['Reply to someone', 'Pay rent', 'Check for a reply; nudge if nothing', 'Write the report', 'x']), {
        day: Math.random() < 0.2 ? undefined : addDays(TODAY, Math.floor(Math.random() * 40) - 12) + (Math.random() < 0.2 ? 'T09:00:00' : ''),
        labels: [pick([[], ['work'], ['personal']]), pick([[], [], ['waiting'], ['deep']])].flat(),
        minutes: pick([0, 0, 10, 60, 120]),
        deadline: Math.random() < 0.1 ? addDays(TODAY, Math.floor(Math.random() * 10) - 2) : null,
        parent,
        checked: Math.random() < 0.1,
        every: Math.random() < 0.15 ? 'every month' : '',
        at: pick([null, null, { impact: 80 }, { urgent: 90, impact: 20, focus: 70, act: 10, work: 50, weight: 5, sure: 60, on: '2026-12-01' }]),
      }));
    }
    const rows = derive(items, TODAY);
    const a = audit(rows, TODAY);
    const open = items.filter((t) => !t.checked).length;
    assert.equal(a.total, open, 'the ledger counts every open task');
    assert.equal(a.ok, true, `no task is without a place: ${a.homeless.map((r) => r.content)}`);
    assert.equal(BUCKETS.reduce((s, b) => s + a.counts[b], 0), open, 'the four places add up to the total');
    assert.equal(a.perArea.work + a.perArea.personal, open, 'work plus personal adds up to the total');
    for (const r of rows.values()) assert.ok(BUCKETS.includes(r.bucket));
  }
});

test('each task shows on exactly one of Now, Waiting, Ahead or No date', () => {
  const items = [
    task('due today', { day: TODAY }),
    task('carried', { day: addDays(TODAY, -5) }),
    task('future', { day: addDays(TODAY, 3) }),
    task('waiting', { day: addDays(TODAY, 2), labels: ['waiting'] }),
    task('no date'),
    task('deep today', { day: TODAY, labels: ['deep'] }),
  ];
  const rows = derive(items, TODAY);
  const now = selectNow(rows, 'all');
  const lists = {
    now: [...now.top, ...now.rest, ...now.deep].map((r) => r.content),
    waiting: selectWaiting(rows, 'all', TODAY).map((r) => r.content),
    ahead: selectAhead(rows, 'all', TODAY).flatMap((g) => g.rows).map((r) => r.content),
    unclear: selectUnclear(rows).map((r) => r.content),
  };
  assert.deepEqual(lists.now.sort(), ['carried', 'deep today', 'due today']);
  assert.deepEqual(lists.waiting, ['waiting']);
  assert.deepEqual(lists.ahead, ['future']);
  assert.deepEqual(lists.unclear, ['no date']);
  assert.deepEqual(now.deep.map((r) => r.content), ['deep today'], 'deep work is kept apart from quick tasks');
});

test('a subtask with no date travels with its parent and is still counted', () => {
  const parent = task('Birthday', { day: addDays(TODAY, 30), labels: ['personal'] });
  const kid = task('Gift idea', { parent: parent.id });
  const datedKid = task('Order the cake', { parent: parent.id, day: TODAY });
  const rows = derive([parent, kid, datedKid], TODAY);
  assert.equal(rows.get(kid.id).bucket, 'ahead');
  assert.equal(rows.get(kid.id).ridesWithParent, true);
  assert.equal(rows.get(kid.id).area, 'personal', 'it takes the side of its parent');
  assert.equal(rows.get(datedKid.id).bucket, 'now', 'a subtask with its own date shows on its own');
  const a = audit(rows, TODAY);
  assert.equal(a.total, 3);
  assert.equal(a.ok, true);
});

test('a subtask whose parent was finished does not vanish', () => {
  const orphan = task('Left behind', { parent: 'gone' });
  const rows = derive([orphan], TODAY);
  assert.equal(rows.get(orphan.id).bucket, 'unclear');
  assert.equal(audit(rows, TODAY).ok, true);
});

test('ranking: what is about to be lost, then what matters and is urgent, then people waiting, then carried', () => {
  const items = [
    task('Tidy notes', { day: TODAY }),
    task('Carried a while', { day: addDays(TODAY, -4), fixed: true }),
    task('Reply to Dana', { day: TODAY }),
    task('Survey', { day: TODAY, deadline: TODAY }),
    task('Placed by Claude', { day: TODAY, at: { urgent: 85, impact: 85, focus: 30, act: 90, work: 90, weight: 40, sure: 85, on: TODAY } }),
  ];
  const rows = derive(items, TODAY);
  const order = selectNow(rows, 'all');
  assert.deepEqual([...order.top, ...order.rest].map((r) => r.content), ['Survey', 'Placed by Claude', 'Reply to Dana', 'Carried a while', 'Tidy notes']);
  assert.equal(order.top.length, 3, 'never more than three on top');
});

test('ranking shows a reason, and a "Why now" comment from Claude wins', () => {
  const t = task('Reply to Dana', { day: TODAY });
  const rows = derive([{ ...t, why: 'she books travel this week.' }], TODAY);
  assert.equal(rows.get(t.id).reason, 'she books travel this week.');
  assert.equal(rows.get(t.id).why, 'she books travel this week.');
  const plain = derive([t], TODAY).get(t.id);
  assert.equal(plain.reason, 'Someone is waiting on you');
  const carried = derive([task('Old one', { day: addDays(TODAY, -5), fixed: true })], TODAY).values().next().value;
  assert.match(carried.reason, /Carried 5 days/);
  assert.equal(reasonFor({ content: 'x', day: TODAY, fixed: true, rolled: 0 }, TODAY), 'Due today');
  assert.equal(reasonFor({ content: 'x', day: TODAY, rolled: 0 }, TODAY), 'Any time', '"Due" is kept for a day of their own');
});

test('only a day of their own can be carried: one the app picked is no promise', () => {
  const past = addDays(TODAY, -5);
  const items = [
    task('Picked by the app', { day: past }),
    task('Their day', { day: past, fixed: true }),
    task('Their time', { day: `${past}T09:00:00` }),
    task('Their repeat', { day: past, every: 'every week' }),
    task('Same thing today', { day: TODAY }),
    task('Picked, with a deadline gone', { day: past, deadline: addDays(TODAY, -1) }),
  ];
  const rows = derive(items, TODAY);
  const by = (name) => [...rows.values()].find((r) => r.content === name);
  const soft = by('Picked by the app');
  assert.equal(soft.rolled, 0, 'a day nobody named cannot be late');
  assert.equal(soft.bucket, 'now', 'it is there to be done from that day on');
  assert.equal(soft.reason, 'Any time', 'and its line says nothing of a day that has gone');
  assert.equal(soft.urgent, by('Same thing today').urgent, 'nor does it climb for it');
  assert.equal(soft.score, by('Same thing today').score);
  for (const name of ['Their day', 'Their time', 'Their repeat']) {
    assert.equal(by(name).rolled, 5, `${name} is theirs, so it is carried`);
    assert.match(by(name).reason, /Carried 5 days/);
    assert.ok(by(name).urgent > soft.urgent, `${name} climbs`);
  }
  assert.deepEqual(selectCarried(rows).map((r) => r.content).sort(), ['Their day', 'Their repeat', 'Their time']);
  assert.match(by('Picked, with a deadline gone').reason, /Hard deadline passed/, 'a real deadline still speaks');
  assert.equal(by('Picked, with a deadline gone').rolled, 0);
  assert.equal(ownDay({ fixed: true }), true);
  assert.equal(ownDay({ time: '09:00' }), true);
  assert.equal(ownDay({ recurring: true }), true);
  assert.equal(ownDay({ day: past }), false);
  assert.equal(reasonFor({ content: 'x', day: TODAY, fixed: true, rolled: 0 }, TODAY), 'Due today');
  assert.equal(reasonFor({ content: 'x', day: addDays(TODAY, 2), fixed: true, rolled: 0 }, TODAY), `Due ${relativeDay(addDays(TODAY, 2), TODAY)}`);
  assert.equal(reasonFor({ content: 'x', day: TODAY, rolled: 0 }, TODAY), 'Any time', 'on its day a picked task is already free');
  assert.equal(reasonFor({ content: 'x', day: addDays(TODAY, 2), rolled: 0 }, TODAY), `Comes up ${relativeDay(addDays(TODAY, 2), TODAY)}`);
});

test('a day the app picked that has passed moves nothing: not the order, not the words', () => {
  const old = addDays(TODAY, -9);
  // The same in everything but the day and when they were added. Before, the older day went first.
  const items = [
    { ...task('Picked long ago', { day: old }), added_at: '2026-12-20T00:00:00Z' },
    { ...task('Picked for today', { day: TODAY }), added_at: '2026-12-10T00:00:00Z' },
  ];
  const rows = derive(items, TODAY);
  const by = (name) => [...rows.values()].find((r) => r.content === name);
  assert.equal(by('Picked long ago').score, by('Picked for today').score, 'the passed day adds nothing to the score');
  assert.equal(by('Picked long ago').rankDay, TODAY);
  assert.deepEqual([...rows.values()].sort(byRank).map((r) => r.content), ['Picked for today', 'Picked long ago'], 'the tie goes to the one added first, not to the older day');
  const own = derive([task('Their day', { day: old, fixed: true })], TODAY).values().next().value;
  assert.equal(own.rankDay, old, 'a day of their own still counts as its day');

  // Deep work: a weak task from long ago does not stand above a strong one for today.
  const deep = derive([
    task('Weak, picked long ago', { day: old, labels: ['work', 'deep'] }),
    task('Strong, for today', { day: TODAY, labels: ['work', 'deep'], deadline: TODAY }),
  ], TODAY);
  assert.deepEqual(selectDeep(deep, 'all', TODAY).needsBlock.map((r) => r.content), ['Strong, for today', 'Weak, picked long ago']);

  // A hard deadline far off still speaks, in place of "Any time".
  const far = derive([task('Picked, deadline far off', { day: addDays(TODAY, -3), deadline: addDays(TODAY, 10) })], TODAY).values().next().value;
  assert.match(far.reason, /^Hard deadline /);
  assert.doesNotMatch(far.reason, /Any time/);

  // In words: nothing about a day that is gone, unless the day was theirs.
  assert.equal(dayWords({ day: old }, TODAY), 'any time');
  assert.equal(dayWords({ day: old, fixed: true }, TODAY), relativeDay(old, TODAY));
  assert.equal(dayWords({ day: TODAY }, TODAY), relativeDay(TODAY, TODAY));

  // The day after they tapped "Today": the day was theirs, so now it is carried.
  const tapped = derive([task('Tapped Today yesterday', { day: addDays(TODAY, -1), fixed: true })], TODAY).values().next().value;
  assert.equal(tapped.rolled, 1);
  assert.match(tapped.reason, /Carried from yesterday/);
});

test('while a task waits on someone its day is the day to check, never a day that was missed', () => {
  const past = addDays(TODAY, -4);
  const items = [
    task('Their own day to check', { day: past, fixed: true, labels: ['work', 'waiting'] }),
    task('A repeat that waits', { day: past, every: 'every week', labels: ['work', 'waiting'] }),
    task('A check day the app set', { day: past, labels: ['work', 'waiting'] }),
    task('Their day, not waiting', { day: past, fixed: true, labels: ['work'] }),
    task('A repeat, no longer waiting', { day: past, every: 'every week', labels: ['work'] }),
  ];
  const rows = derive(items, TODAY);
  const by = (name) => [...rows.values()].find((r) => r.content === name);
  for (const name of ['Their own day to check', 'A repeat that waits', 'A check day the app set']) {
    assert.equal(by(name).bucket, 'waiting');
    assert.equal(by(name).rolled, 0, `${name}: not carried`);
    assert.doesNotMatch(by(name).reason, /Carried/);
    assert.equal(dayMeaning(by(name), TODAY), 'Check today');
    assert.equal(dayWords(by(name), TODAY, { kind: true }), 'check today');
  }
  assert.equal(by('Their own day to check').urgent, by('A check day the app set').urgent, 'and it does not climb for it');
  assert.equal(by('Their day, not waiting').rolled, 4, 'the same day on a task that is theirs to do is carried');
  // A repeat whose day has passed is carried like any repeat. "Stop waiting" does not leave one like this: see afterWaiting below.
  assert.equal(by('A repeat, no longer waiting').rolled, 4);
  assert.deepEqual(selectCarried(rows).map((r) => r.content).sort(), ['A repeat, no longer waiting', 'Their day, not waiting']);
});

test('after waiting, a day to check that has passed becomes today and is not theirs; a thought is never carried', () => {
  const past = addDays(TODAY, -4);
  const later = addDays(TODAY, 3);
  assert.deepEqual(afterWaiting({ due: { date: past }, fixed: true }, TODAY), { due: { date: TODAY }, fixed: false });
  assert.deepEqual(afterWaiting({ due: { date: `${past}T09:00:00` } }, TODAY), { due: { date: TODAY }, fixed: false }, 'the time went with the day to check');
  assert.deepEqual(afterWaiting({ due: { date: past, string: 'every week', is_recurring: true } }, TODAY), { due: { date: TODAY, string: 'every week', is_recurring: true }, fixed: false }, 'a repeat keeps its rule');
  assert.equal(afterWaiting({ due: { date: TODAY }, fixed: true }, TODAY), null, 'today has not passed');
  assert.equal(afterWaiting({ due: { date: later }, fixed: true }, TODAY), null, 'a day still to come stays as it is, theirs or not');
  assert.equal(afterWaiting({ due: null }, TODAY), null);
  assert.equal(afterWaiting(null, TODAY), null);

  // What that leaves on the list: nothing carried, for a plain task and for a repeat.
  const freed = (o) => ({ ...afterWaiting({ due: { date: past, string: o.every || '', is_recurring: Boolean(o.every) } }, TODAY) });
  const rows = derive([
    { ...task('Was waiting', { labels: ['work'] }), ...freed({}) },
    { ...task('Was waiting, repeats', { labels: ['work'] }), ...freed({ every: 'every week' }) },
    task('Idea with a marked day', { day: past, fixed: true, labels: ['personal', 'thought'] }),
    task('The same day on a task', { day: past, fixed: true, labels: ['personal'] }),
  ], TODAY);
  const by = (name) => [...rows.values()].find((r) => r.content === name);
  assert.deepEqual([by('Was waiting').rolled, dayMeaning(by('Was waiting'), TODAY)], [0, 'Any time']);
  assert.deepEqual([by('Was waiting, repeats').rolled, dayMeaning(by('Was waiting, repeats'), TODAY)], [0, 'Due today'], 'what repeats keeps to its days, so today is its own');
  const idea = by('Idea with a marked day');
  assert.equal(idea.rolled, 0, 'a thought is never carried, whoever marked its day');
  assert.doesNotMatch(idea.reason, /Carried/);
  assert.equal(dayMeaning(idea, TODAY), 'A thought to look at again');
  assert.ok(idea.urgent < by('The same day on a task').urgent, 'and it does not climb for it');
  assert.deepEqual(selectCarried(rows).map((r) => r.content), ['The same day on a task']);
});

test('the Ledger says what a day means for each sort of task', () => {
  const past = addDays(TODAY, -3);
  const soon = addDays(TODAY, 2);
  const items = [
    task('No day'),
    task('Waiting, check day gone', { day: past, labels: ['work', 'waiting'] }),
    task('Waiting, check day ahead', { day: soon, labels: ['work', 'waiting'] }),
    task('Thought, day gone', { day: past, labels: ['work', 'thought'] }),
    task('Thought, resting', { day: soon, labels: ['work', 'thought'] }),
    task('Their day, gone', { day: past, fixed: true }),
    task('Picked day, gone', { day: past }),
    task('Their day, today', { day: TODAY, fixed: true }),
    task('Timed today', { day: `${TODAY}T15:00:00` }),
    task('Picked for today', { day: TODAY }),
    task('Their day, ahead', { day: soon, fixed: true }),
    task('Picked day, ahead', { day: soon }),
  ];
  const rows = derive(items, TODAY);
  const say = (name) => dayMeaning([...rows.values()].find((r) => r.content === name), TODAY);
  const when = relativeDay(soon, TODAY);
  assert.deepEqual(items.map((t) => [t.content, say(t.content)]), [
    ['No day', 'No date'],
    ['Waiting, check day gone', 'Check today'],
    ['Waiting, check day ahead', `Check ${when}`],
    ['Thought, day gone', 'A thought to look at again'],
    ['Thought, resting', `A thought, back ${when}`],
    ['Their day, gone', `Carried from ${relativeDay(past, TODAY)}`],
    ['Picked day, gone', 'Any time'],
    ['Their day, today', 'Due today'],
    ['Timed today', 'Due today'],
    ['Picked for today', 'Any time'],
    ['Their day, ahead', `Comes up ${when}`],
    ['Picked day, ahead', `Comes up ${when}`],
  ]);
  // On its day the Ledger and Now say the same.
  const now = (name) => [...rows.values()].find((r) => r.content === name).reason;
  assert.equal(now('Their day, today'), 'Due today');
  assert.equal(now('Picked for today'), 'Any time');

  // A search result names the day in a few words. Waiting and thoughts get their own there, and nowhere else.
  const words = (name, o) => dayWords([...rows.values()].find((r) => r.content === name), TODAY, o);
  assert.equal(words('Waiting, check day gone', { kind: true }), 'check today');
  assert.equal(words('Waiting, check day ahead', { kind: true }), `check ${when}`);
  assert.equal(words('Thought, day gone', { kind: true }), 'to look at again');
  assert.equal(words('Thought, resting', { kind: true }), `back ${when}`);
  assert.equal(words('Picked day, gone', { kind: true }), 'any time');
  assert.equal(words('Their day, gone', { kind: true }), relativeDay(past, TODAY));
  assert.equal(words('Waiting, check day ahead'), when, 'the receipt on Home keeps the plain day');
});

test('work or personal: tags win, words are only a guess', () => {
  assert.equal(guessArea('Pay rent'), 'personal');
  assert.equal(guessArea('Email the team'), 'work');
  assert.equal(guessArea('Oscar called about the plan'), 'work');
  assert.equal(guessArea('Call Northbank', 'northbank, lee family'), 'personal');
  const rows = derive([task('Pay the venue invoice', { labels: ['work'], day: TODAY }), task('Pay rent', { day: TODAY })], TODAY);
  const [tagged, guessed] = [...rows.values()];
  assert.equal(tagged.area, 'work');
  assert.equal(tagged.areaGuessed, false);
  assert.equal(guessed.area, 'personal');
  assert.equal(guessed.areaGuessed, true);
});

test('the screen follows work hours and a manual choice ends at the next change', () => {
  const s = DEFAULT_SETTINGS;
  assert.equal(autoMode(new Date(2026, 11, 22, 10, 0), s), 'work');
  assert.equal(autoMode(new Date(2026, 11, 22, 19, 0), s), 'personal');
  assert.equal(autoMode(new Date(2026, 11, 26, 10, 0), s), 'personal', 'Saturday');
  const b = nextBoundary(new Date(2026, 11, 22, 10, 0), s);
  assert.equal(b.getHours(), 18);
  const weekend = nextBoundary(new Date(2026, 11, 26, 10, 0), s);
  assert.equal(weekend.getDate(), 28);
});

test('waiting and Claude sessions are recognised from how tasks are written', () => {
  assert.equal(looksLikeWaiting("Check for Sam's reply (messaged Dec 15); nudge if nothing"), true);
  assert.equal(looksLikeWaiting('Reply to Sam'), false);
  assert.equal(waitingWho("Check for Sam's reply about the call"), 'Sam');
  assert.equal(waitingWho('Waiting on Lena to send the form'), 'Lena');
  assert.deepEqual(claudeSession('Weekly review: open Planning and say "weekly review"'), { url: null, project: 'Planning', phrase: 'weekly review' });
  assert.deepEqual(claudeSession('Plan next year (Strategy project, say "step 4")'), { url: null, project: 'Strategy', phrase: 'step 4' });
  assert.equal(claudeSession('Draft', 'Thread: https://claude.ai/code/project/abc?thread=1').url, 'https://claude.ai/code/project/abc?thread=1');
  assert.equal(claudeSession('Buy milk'), null);
});

test('deep work: a tag or a long duration, split by whether it has a block', () => {
  const items = [
    task('Report', { day: TODAY, minutes: 120 }),
    task('Outline', { day: `${TODAY}T09:00:00`, labels: ['deep'] }),
    task('Later piece', { day: addDays(TODAY, 4), labels: ['deep'] }),
    task('Quick call', { day: TODAY, minutes: 10 }),
  ];
  const d = selectDeep(derive(items, TODAY), 'all', TODAY);
  assert.deepEqual(d.needsBlock.map((r) => r.content), ['Report']);
  assert.deepEqual(d.blockedToday.map((r) => r.content), ['Outline']);
  assert.deepEqual(d.later.map((r) => r.content), ['Later piece']);
});

test('capture reads a day and a side from the end of the line', () => {
  assert.deepEqual(parseCapture('call the bank tomorrow #p', TODAY, 'work'), { content: 'call the bank', area: 'personal', day: '2026-12-23', named: true });
  assert.deepEqual(parseCapture('  Nadia  ', TODAY, 'work'), { content: 'Nadia', area: 'work', day: TODAY, named: false });
  assert.deepEqual(parseCapture('send deck #w next week', TODAY, 'personal'), { content: 'send deck', area: 'work', day: '2026-12-29', named: true });
  assert.deepEqual(parseCapture('call the bank today', TODAY, 'work'), { content: 'call the bank', area: 'work', day: TODAY, named: true }, 'today, typed, is a day they named');
  assert.equal(parseCapture('Vitamin p', TODAY, 'personal').content, 'Vitamin p');
});

test('welcome back appears only after a real gap and reports what moved', () => {
  const items = [
    task('New while away', { day: TODAY, added: '2026-12-20T05:00:00Z' }),
    task('Carried', { day: addDays(TODAY, -2), fixed: true }),
    task('Picked by the app', { day: addDays(TODAY, -2) }),
    task('Deadline soon', { day: addDays(TODAY, 2), deadline: addDays(TODAY, 3) }),
    task('Waiting', { day: TODAY, labels: ['waiting'] }),
  ];
  const rows = derive(items, TODAY);
  const now = new Date('2026-12-22T03:00:00Z');
  assert.equal(reentry(rows, '2026-12-21T20:00:00Z', TODAY, now), null, 'a few hours away is not a return');
  const w = reentry(rows, '2026-12-18T03:00:00Z', TODAY, now);
  assert.equal(w.daysAway, 4);
  assert.deepEqual(w.added.map((r) => r.content), ['New while away']);
  assert.deepEqual(w.carried.map((r) => r.content), ['Carried']);
  assert.deepEqual(w.deadlines.map((r) => r.content), ['Deadline soon']);
  assert.deepEqual(w.nudges.map((r) => r.content), ['Waiting']);
});

test('on the status line, trouble with the sync outranks every count', () => {
  assert.deepEqual(pillFor({ state: 'ok', total: 12 }), { tone: 'ok', text: 'All 12 in place' });
  assert.equal(pillFor({ state: 'error', total: 12 }).text, 'Sync problem. Showing your saved copy.');
  assert.equal(pillFor({ state: 'error', total: 12 }).tone, 'warn');
  assert.equal(pillFor({ state: 'error', outbox: 1 }).text, 'Sync problem. 1 change saved here.');
  assert.equal(pillFor({ state: 'auth', total: 12, outbox: 3 }).text, 'GitHub token stopped working');
  assert.equal(pillFor({ state: 'offline', outbox: 2 }).text, 'Offline. 2 changes saved here.');
  assert.equal(pillFor({ state: 'offline' }).text, 'Offline. Showing your saved copy.');
  assert.equal(pillFor({ state: 'offline', loaded: false }).text, 'Offline. Nothing loaded yet.', 'no saved copy is claimed before the first list arrived');
  assert.equal(pillFor({ state: 'error', loaded: false }).text, 'Sync problem. Nothing loaded yet.');
  assert.equal(pillFor({ state: 'ok', homeless: 2, total: 5 }).text, '2 without a place');
  assert.equal(pillFor({ state: 'ok', counting: true }).text, 'Counting your tasks');
  // A broken link to the sheet outranks everything else: the counts below it cannot be trusted.
  assert.equal(pillFor({ state: 'error', homeless: 1 }).tone, 'warn');
  assert.match(pillFor({ state: 'error', homeless: 1 }).text, /^Sync problem/);
});
