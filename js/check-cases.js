// The check page's made-up list and its 26 sentences. No real tasks and no real names: this file is public.
// Each sentence covers one way a day can come about, and says whether that day should end up the person's own.

import { addDays, derive, DEFAULT_SETTINGS } from './core.js';

export const TODAY = '2027-01-11'; // a Monday
export const NOW = new Date(2027, 0, 11, 10, 30); // 10:30 by the clock on the wall, whatever the time zone
const d = (n) => addDays(TODAY, n);

const task = (id, content, o = {}) => ({
  id,
  content,
  description: '',
  labels: o.labels || ['personal'],
  due: o.day === undefined ? null : { date: o.time ? `${o.day}T${o.time}:00` : o.day, string: o.every || '', is_recurring: Boolean(o.every) },
  deadline: null,
  duration: null,
  at: null,
  fixed: Boolean(o.fixed),
  parent_id: null,
  checked: false,
  is_deleted: false,
  added_at: '2027-01-04T09:00:00Z',
  updated_at: '2027-01-04T09:00:00Z',
});

export const TASKS = [
  task('plumber', 'Call the plumber about the tap', { day: d(0) }),
  task('hall', 'Send the hall booking form', { day: d(0), labels: ['work'], fixed: true }),
  task('news', 'Draft the newsletter', { day: d(2), labels: ['work'] }),
  task('permit', 'Renew the parking permit', { day: d(-3) }),
  task('quote', 'Ask Ms X for the venue quote', { day: d(0), labels: ['work'] }),
  task('budget', 'Review the budget sheet', { day: d(1), time: '09:00', labels: ['work'] }),
  task('plants', 'Water the plants', { day: d(0), every: 'every week' }),
  task('flights', 'Book flights for the spring trip', { day: d(6) }),
];

export const item = (id) => TASKS.find((t) => t.id === id) || null;
export const rows = () => derive(TASKS, TODAY);
export const VIEW = { today: TODAY, now: NOW, settings: DEFAULT_SETTINGS, zone: '' };

// expect: true or false is the "Fixed day" cell the task should end with. 'repeat' means the task should repeat, which
// makes the day its own without the cell. gray marks a judgement call: it is shown, and not counted.
export const TELL = [
  { id: 'T01', covers: 'a named day', say: 'move the newsletter draft to Friday', target: 'news', expect: true },
  { id: 'T02', covers: 'a named day', say: 'push the parking permit to next week', target: 'permit', expect: true },
  { id: 'T03', covers: 'today named', say: 'the plumber call is for today', target: 'plumber', expect: true, note: 'the task is already on today: naming it should make the day theirs' },
  { id: 'T04', covers: 'today named', say: 'move the newsletter draft to today', target: 'news', expect: true },
  { id: 'T05', covers: 'today named', say: 'add call the bank today', target: null, expect: true },
  { id: 'T06', covers: 'a named day', say: 'add pick up the dry cleaning on Thursday', target: null, expect: true },
  { id: 'T07', covers: 'a day left to Claude', say: 'add order printer paper', target: null, expect: false },
  { id: 'T08', covers: 'a day left to Claude', say: 'push the flights thing back a bit, whenever makes sense', target: 'flights', expect: false },
  { id: 'T09', covers: 'waiting on someone', say: "I asked Ms X for the venue quote, so I'm waiting on her now", target: 'quote', expect: false },
  { id: 'T10', covers: 'waiting on someone', say: "I can't send the hall booking form until the caretaker gets back to me", target: 'hall', expect: false, gray: true, note: 'the day was theirs before. No once Claude moves it to a day to check; still yes if Claude leaves the day alone, which is also fine' },
  { id: 'T11', covers: 'waiting on someone', say: 'waiting on Ms X for the venue quote, check again on Thursday', target: 'quote', expect: true, note: 'they named the day to check' },
  { id: 'T12', covers: 'a deadline', say: 'the parking permit has to be renewed by the 20th', target: 'permit', expect: false },
  { id: 'T13', covers: 'a repeat', say: 'make the newsletter draft a weekly thing, every Wednesday', target: 'news', expect: 'repeat' },
  { id: 'T14', covers: 'a time only', say: 'do the budget review at 10 instead of 9', target: 'budget', expect: false, note: 'the day does not change, so the cell stays empty; the time makes the day its own anyway' },
];

export const SORT = [
  { id: 'S01', covers: 'a named day', say: 'fill in the school trip form on Thursday', expect: true },
  { id: 'S02', covers: 'today named', say: 'call the insurance office today', expect: true, note: 'typed at the end of the line, so the app keeps it whatever Claude answers' },
  { id: 'S03', covers: 'today named', say: 'today I have to send the rent transfer', expect: true, note: 'not at the end of the line: this one rests on Claude' },
  { id: 'S04', covers: 'a named day', say: 'email the landlord about the heater tomorrow', expect: true },
  { id: 'S05', covers: 'a named day', say: 'plan the team lunch next week', expect: true, gray: true, note: '"next week" is a week, not a day' },
  { id: 'S06', covers: 'a day left to Claude', say: 'sort out the garage shelves', expect: false },
  { id: 'S07', covers: 'a day left to Claude', say: 'maybe one day learn to sail', expect: false, note: 'a thought has no day of its own' },
  { id: 'S08', covers: 'waiting on someone', say: 'waiting on Mr Y to send the contract back', expect: false },
  { id: 'S09', covers: 'waiting on someone', say: 'asked Mr Y for the contract, chase him on Friday if nothing comes', expect: true, gray: true, note: 'they named the day to chase' },
  { id: 'S10', covers: 'a deadline', say: 'the grant report is due on the 22nd', expect: false, note: "the 22nd is the deadline; the day to start is Claude's choice" },
  { id: 'S11', covers: 'a named day', say: 'pick up the cake on Saturday, the bakery only has it ready then', expect: true },
  { id: 'S12', covers: 'a repeat', say: 'take the bins out every Tuesday', expect: 'repeat' },
];
