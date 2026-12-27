// Answers to the check page's 26 sentences, written by hand, NOT by a model: one set as a careful reader of the
// instructions would answer, and one with the old mistakes. They stand in for Claude in the tests of the check page.

import { describeTasks } from '../js/assistant.js';
import { VIEW, rows } from '../js/check-cases.js';

const { ids } = describeTasks(rows(), VIEW);
const ref = (id) => ids.get(id);

const KEEP = { title: null, day: null, own_day: false, time: null, repeat: null, side: null, waiting: null, deep: null, minutes: null, deadline: null, note: null, impact: null, urgent: null, step: '', bundle: '' };
const NEW = { time: null, repeat: '', side: 'personal', waiting: false, deep: false, minutes: null, deadline: null, note: '', step: '', bundle: '' };
const edit = (id, o) => ({ text: 'Changing it.', calls: [{ name: 'edit_task', input: { task: ref(id), ...KEEP, ...o } }] });
const add = (title, o) => ({ text: 'Adding it.', calls: [{ name: 'add_task', input: { ...NEW, title, ...o } }] });
const POINT = { urgent: 40, impact: 40, focus: 25, act: 85, work: 20, weight: 20, sure: 75, loss: 20, clock: 'flat' };
const one = (o) => ({ items: [{ change: false, title: 'Something', ...POINT, step: '', step_minutes: 0, bundle: '', fixed_day: false, bundle_with: [], steps: [], day: '2027-01-12', time: null, repeat: null, deadline: null, minutes: null, waiting: false, note: '', why: '', already: null, ...o }], question: null, lesson: null });

export const careful = {
  tell: {
    T01: edit('news', { day: '2027-01-15', own_day: true }),
    T02: edit('permit', { day: '2027-01-18', own_day: true }),
    T03: edit('plumber', { day: '2027-01-11', own_day: true }),
    T04: edit('news', { day: '2027-01-11', own_day: true }),
    T05: add('Call the bank', { day: '2027-01-11', own_day: true }),
    T06: add('Pick up the dry cleaning', { day: '2027-01-14', own_day: true }),
    T07: add('Order printer paper', { day: '2027-01-11', own_day: false }),
    T08: edit('flights', { day: '2027-01-24', own_day: false }),
    T09: edit('quote', { waiting: true, day: '2027-01-14', own_day: false }),
    T10: edit('hall', { waiting: true, day: '2027-01-14', own_day: false }),
    T11: edit('quote', { waiting: true, day: '2027-01-14', own_day: true }),
    T12: edit('permit', { deadline: '2027-01-20' }),
    T13: edit('news', { repeat: 'every wednesday', day: '2027-01-13', own_day: true }),
    T14: edit('budget', { time: '10:00' }),
  },
  sort: {
    S01: one({ title: 'Fill in the school trip form', day: '2027-01-14', fixed_day: true }),
    S02: one({ title: 'Call the insurance office', day: '2027-01-11', fixed_day: false }), // the app keeps this one itself
    S03: one({ title: 'Send the rent transfer', day: '2027-01-11', fixed_day: true }),
    S04: one({ title: 'Email the landlord about the heater', day: '2027-01-12', fixed_day: true }),
    S05: one({ title: 'Plan the team lunch', day: '2027-01-18', fixed_day: false, work: 80 }),
    S06: one({ title: 'Sort out the garage shelves', day: '2027-01-16' }),
    S07: one({ title: 'Learn to sail', day: '2027-02-08', act: 10 }),
    S08: one({ title: 'Contract back from Mr Y', day: '2027-01-14', waiting: true, work: 80 }),
    S09: one({ title: 'Chase Mr Y for the contract', day: '2027-01-15', waiting: true, fixed_day: true, work: 80 }),
    S10: one({ title: 'Write the grant report', day: '2027-01-18', deadline: '2027-01-22', work: 80 }),
    S11: one({ title: 'Pick up the cake', day: '2027-01-16', fixed_day: true }),
    S12: one({ title: 'Take the bins out', day: '2027-01-12', repeat: 'every tuesday' }),
  },
};

// The old mistakes: a day Claude chose reported as theirs, and a named day not reported.
export const careless = JSON.parse(JSON.stringify(careful));
careless.tell.T07.calls[0].input.own_day = true;
careless.tell.T09.calls[0].input.own_day = true;
careless.tell.T01.calls[0].input.own_day = false;
careless.tell.T03 = { text: 'It already is on today.', calls: [] };
careless.sort.S01.items[0].fixed_day = false;
careless.sort.S06.items[0].fixed_day = true;
careless.sort.S02.items[0].day = '2027-01-12'; // filed on another day than the one typed
delete careless.sort.S12;

/** The sentence a request to Claude carries: the last thing the person said. */
export function sentenceOf(body) {
  const last = body.messages[body.messages.length - 1].content;
  if (typeof last === 'string') return last.split('\n').slice(1).join('\n'); // "They typed:" and then the sentence
  return last.filter((b) => b.type === 'text').map((b) => b.text).pop();
}
