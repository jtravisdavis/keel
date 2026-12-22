import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDue, addDays, diffDays, relativeDay, guessArea, autoMode, nextBoundary, DEFAULT_SETTINGS,
  derive, audit, rank, claudeSession, looksLikeWaiting, waitingWho, parseCapture, reentry,
  selectNow, selectWaiting, selectDeep, selectAhead, selectUnclear, BUCKETS, pillFor,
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
  priority: o.priority || 1,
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
        deleted: Math.random() < 0.05,
        every: Math.random() < 0.15 ? 'every month' : '',
        priority: pick([1, 1, 1, 2, 3, 4]),
      }));
    }
    const rows = derive(items, [], TODAY);
    const a = audit(rows, TODAY);
    const open = items.filter((t) => !t.checked && !t.is_deleted).length;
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
  const rows = derive(items, [], TODAY);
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
  const rows = derive([parent, kid, datedKid], [], TODAY);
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
  const rows = derive([orphan], [], TODAY);
  assert.equal(rows.get(orphan.id).bucket, 'unclear');
  assert.equal(audit(rows, TODAY).ok, true);
});

test('ranking: Claude priority, then hard deadlines, then people waiting, then carried', () => {
  const items = [
    task('Tidy notes', { day: TODAY }),
    task('Carried a while', { day: addDays(TODAY, -4) }),
    task('Reply to Dana', { day: TODAY }),
    task('Survey', { day: TODAY, deadline: TODAY }),
    task('Chosen by Claude', { day: TODAY, priority: 4 }),
  ];
  const rows = derive(items, [], TODAY);
  const order = selectNow(rows, 'all');
  assert.deepEqual([...order.top, ...order.rest].map((r) => r.content), ['Chosen by Claude', 'Survey', 'Reply to Dana', 'Carried a while', 'Tidy notes']);
  assert.equal(order.top.length, 3, 'never more than three on top');
});

test('ranking shows a reason, and a "Why now" comment from Claude wins', () => {
  const t = task('Reply to Dana', { day: TODAY });
  const rows = derive([t], [{ id: 'n1', item_id: t.id, content: 'Why now: she books travel this week.', posted_at: '2026-12-21T00:00:00Z' }], TODAY);
  assert.equal(rows.get(t.id).reason, 'she books travel this week.');
  assert.equal(rows.get(t.id).why, 'she books travel this week.');
  const plain = derive([t], [], TODAY).get(t.id);
  assert.equal(plain.reason, 'Someone is waiting on you');
  const carried = derive([task('Old one', { day: addDays(TODAY, -5) })], [], TODAY).values().next().value;
  assert.match(carried.reason, /Carried 5 days/);
  assert.equal(rank({ priority: 1, content: 'x', day: TODAY, rolled: 0 }, TODAY).reason, 'Due today');
});

test('work or personal: tags win, words are only a guess', () => {
  assert.equal(guessArea('Pay rent'), 'personal');
  assert.equal(guessArea('Email the team'), 'work');
  assert.equal(guessArea('Oscar called about the plan'), 'work');
  assert.equal(guessArea('Call Northbank', 'northbank, lee family'), 'personal');
  const rows = derive([task('Pay the venue invoice', { labels: ['work'], day: TODAY }), task('Pay rent', { day: TODAY })], [], TODAY);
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
  const d = selectDeep(derive(items, [], TODAY), 'all', TODAY);
  assert.deepEqual(d.needsBlock.map((r) => r.content), ['Report']);
  assert.deepEqual(d.blockedToday.map((r) => r.content), ['Outline']);
  assert.deepEqual(d.later.map((r) => r.content), ['Later piece']);
});

test('capture reads a day and a side from the end of the line', () => {
  assert.deepEqual(parseCapture('call the bank tomorrow #p', TODAY, 'work'), { content: 'call the bank', area: 'personal', day: '2026-12-23' });
  assert.deepEqual(parseCapture('  Nadia  ', TODAY, 'work'), { content: 'Nadia', area: 'work', day: TODAY });
  assert.deepEqual(parseCapture('send deck #w next week', TODAY, 'personal'), { content: 'send deck', area: 'work', day: '2026-12-29' });
  assert.equal(parseCapture('Vitamin p', TODAY, 'personal').content, 'Vitamin p');
});

test('welcome back appears only after a real gap and reports what moved', () => {
  const items = [
    task('New while away', { day: TODAY, added: '2026-12-20T05:00:00Z' }),
    task('Carried', { day: addDays(TODAY, -2) }),
    task('Deadline soon', { day: addDays(TODAY, 2), deadline: addDays(TODAY, 3) }),
    task('Waiting', { day: TODAY, labels: ['waiting'] }),
  ];
  const rows = derive(items, [], TODAY);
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
  assert.equal(pillFor({ state: 'auth', total: 12, outbox: 3 }).text, 'Todoist key stopped working');
  assert.equal(pillFor({ state: 'offline', outbox: 2 }).text, 'Offline. 2 changes saved here.');
  assert.equal(pillFor({ state: 'offline' }).text, 'Offline. Showing your saved copy.');
  assert.equal(pillFor({ state: 'offline', loaded: false }).text, 'Offline. Nothing loaded yet.', 'no saved copy is claimed before the first list arrived');
  assert.equal(pillFor({ state: 'error', loaded: false }).text, 'Sync problem. Nothing loaded yet.');
  assert.equal(pillFor({ state: 'ok', failed: 1, total: 5 }).text, '1 change refused');
  assert.equal(pillFor({ state: 'ok', homeless: 2, total: 5 }).text, '2 without a place');
  assert.equal(pillFor({ state: 'ok', counting: true }).text, 'Counting your tasks');
  // A broken link to Todoist outranks everything else: the counts below it cannot be trusted.
  assert.equal(pillFor({ state: 'error', failed: 2, homeless: 1 }).tone, 'warn');
  assert.match(pillFor({ state: 'error', failed: 2, homeless: 1 }).text, /^Sync problem/);
});
