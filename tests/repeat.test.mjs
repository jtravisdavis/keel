// When repeating tasks come back.

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRepeat, nextRepeat, firstRepeat, cleanRepeat, pinRepeat } from '../js/repeat.js';

const TODAY = '2026-12-24'; // a Thursday
const cases = [
  // rule, where the task stands, where it goes when finished today
  ['every 1', '2027-01-01', '2027-02-01'],
  ['every May 1', '2027-05-01', '2028-05-01'],
  ['every 7th', '2027-01-19', '2027-02-07'],
  ['every year', '2027-06-17', '2028-06-17'],
  ['every apr 15', '2027-04-15', '2028-04-15'],
  ['every month', '2027-01-19', '2027-02-19'],
  ['every 28', '2026-12-28', '2027-01-28'],
  ['every 2 weeks', '2027-01-11', '2027-01-25'],
  ['every month on the 15th starting Jan 15 2027', '2027-01-15', '2027-02-15'],
  // finished late: the next one is after today, never in the past
  ['every day', '2026-12-20', '2026-12-25'],
  ['every 3 days', '2026-12-20', '2026-12-26'],
  ['every 2 weeks', '2026-11-05', '2026-12-31'],
  ['every month', '2026-09-30', '2026-12-30'],
  ['every 22nd', '2026-12-22', '2027-01-22'],
  // weekdays
  ['every weekday', '2026-12-24', '2026-12-25'],
  ['every weekday', '2026-12-25', '2026-12-28'],
  ['every monday', '2026-12-21', '2026-12-28'],
  ['every mon, wed and fri', '2026-12-23', '2026-12-25'],
  ['every other tuesday', '2026-12-22', '2027-01-05'],
  ['every 2 weeks on tue', '2026-12-22', '2027-01-05'],
  ['every weekend', '2026-12-19', '2026-12-26'],
  ['weekly', '2026-12-24', '2026-12-31'],
  // the month and the year
  ['every 31', '2027-01-31', '2027-02-28'],
  ['every last day', '2027-02-28', '2027-03-31'],
  ['every 1st and 15th', '2027-01-01', '2027-01-15'],
  ['every 3rd friday', '2026-12-18', '2027-01-15'],
  ['every month on the last friday', '2026-12-25', '2027-01-29'],
  ['every first monday of the month', '2026-12-07', '2027-01-04'],
  ['every quarter', '2026-11-30', '2027-02-28'],
  ['every 3 months on the 10th', '2026-12-10', '2027-03-10'],
  ['every 6 months', '2026-12-24', '2027-06-24'],
  ['every feb 29', '2027-02-28', '2028-02-29'],
  ['every jan 1, jul 1', '2027-01-01', '2027-07-01'],
  ['every 4 july', '2026-07-04', '2027-07-04'],
  // counted from the day it was done
  ['every! 10 days', '2026-12-01', '2027-01-03'],
  ['every day at 9am', '2026-12-24', '2026-12-25'],
];
for (const [rule, at, next] of cases) {
  test(`"${rule}" from ${at} comes back on ${next}`, () => assert.equal(nextRepeat(rule, at, TODAY), next));
}

test('a rule that is not understood gives no date instead of a guess', () => {
  for (const s of ['', 'every blue moon', 'every 45th', 'every day until march 1', 'every 5th friday', 'every day on monday', 'tomorrow', 'every month on may 1']) {
    assert.equal(parseRepeat(s), null, s);
    assert.equal(nextRepeat(s, '2026-12-24', TODAY), null, s);
  }
});

test('whatever the rule, the next day is later than today and later than where the task stands', () => {
  for (const [rule] of cases) {
    for (const at of ['2024-02-29', '2026-12-23', '2026-12-24', '2026-12-31', '2027-01-31', null]) {
      const next = nextRepeat(rule, at, TODAY);
      assert.ok(next > TODAY, `${rule} from ${at}: ${next}`);
      if (at && !rule.includes('!')) assert.ok(next > at, `${rule} from ${at}: ${next}`);
    }
  }
});

test('a rule is kept the way it was said, with "every" in front', () => {
  assert.equal(cleanRepeat('  every  15th '), 'every 15th');
  assert.equal(cleanRepeat('monday'), 'every monday');
  assert.equal(cleanRepeat('monthly'), 'monthly');
  assert.equal(cleanRepeat('whenever'), null);
});

test('a new rule starts today when today fits, and otherwise on the first day that does', () => {
  assert.equal(firstRepeat('every day', TODAY), TODAY);
  assert.equal(firstRepeat('every month', TODAY), TODAY);
  assert.equal(firstRepeat('every thursday', TODAY), TODAY);
  assert.equal(firstRepeat('every friday', TODAY), '2026-12-25');
  assert.equal(firstRepeat('every 15th', TODAY), '2027-01-15');
  assert.equal(firstRepeat('every full moon', TODAY), null);
});

test('a time of day behind the rule, and numbers in words, are understood', () => {
  for (const rule of ['every day 9am', 'every day 9:00', 'every day @ 9am', 'every day at 9', 'every day at 9:30 pm']) assert.equal(nextRepeat(rule, '2026-12-24', '2026-12-24'), '2026-12-25', rule);
  assert.equal(nextRepeat('every monday 10:00', '2026-12-28', '2026-12-28'), '2027-01-04');
  assert.equal(nextRepeat('every sunday night', '2026-12-27', '2026-12-27'), '2027-01-03');
  assert.equal(nextRepeat('every two weeks', '2026-12-24', '2026-12-24'), '2027-01-07');
  assert.equal(nextRepeat('every may 1', '2026-12-24', '2026-12-24'), '2027-05-01');
});

test('a task that repeats at the end of the month stays at the end of the month', () => {
  const walk = (rule, day, times) => {
    const out = [];
    for (let i = 0; i < times; i += 1) {
      const next = nextRepeat(rule, day, day);
      rule = pinRepeat(rule, day);
      day = next;
      out.push(day);
    }
    return out;
  };
  assert.deepEqual(walk('every month', '2027-01-31', 4), ['2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31']);
  assert.deepEqual(walk('every quarter', '2026-11-30', 3), ['2027-02-28', '2027-05-30', '2027-08-30']);
  assert.deepEqual(walk('every year', '2028-02-29', 4), ['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']);
  assert.equal(pinRepeat('every month', '2027-01-15'), 'every month');
  assert.equal(pinRepeat('every 2 weeks', '2027-01-31'), 'every 2 weeks');
});
