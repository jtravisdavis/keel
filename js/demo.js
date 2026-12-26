// Sample data for trying the app without connecting anything. Every name and task here is invented.

import { dayString, addDays } from './core.js';
import { toCsv } from './sheet.js';

const SHEET_FILE = 'tasks.csv';

let n = 0;
const id = () => `demo${(n += 1)}`;

function fixtures() {
  const today = dayString(new Date());
  const d = (offset) => addDays(today, offset);
  const iso = (offset) => new Date(Date.now() + offset * 86400000).toISOString();
  const items = [];
  const task = (content, o = {}) => {
    const t = {
      id: id(),
      content,
      description: o.description || '',
      labels: o.labels || [],
      due: o.day === undefined ? null : { date: o.time ? `${d(o.day)}T${o.time}:00` : d(o.day), string: o.every || '', is_recurring: Boolean(o.every) },
      deadline: o.deadline === undefined ? null : { date: d(o.deadline) },
      duration: o.minutes ? { amount: o.minutes, unit: 'minute' } : null,
      at: o.at ? { focus: 25, act: 95, work: 90, weight: 40, sure: 80, ...o.at, on: d(o.added || 0) } : null,
      parent_id: o.parent || null,
      why: o.why || '',
      step: o.step || '',
      step_minutes: o.stepMinutes || 0,
      bundle: o.bundle || '',
      fixed: Boolean(o.fixed),
      status: 'open',
      checked: false,
      added_at: iso(o.added === undefined ? -6 : o.added),
      updated_at: iso(o.updated === undefined ? (o.added === undefined ? -6 : o.added) : o.updated),
    };
    items.push(t);
    return t;
  };

  // work, due now
  task('Reply to Dana about meeting in Lisbon (Mar 4 to 7)', { day: 0, labels: ['work'], added: -3, why: 'Dana asked three days ago and is booking travel this week.', step: 'Check your calendar for Mar 4 to 7', stepMinutes: 3, at: { urgent: 84, impact: 72, loss: 55, clock: 'slope' } });
  task('Fill in the mid-year survey', { day: 0, deadline: 2, labels: ['work'], minutes: 15, added: -2 });
  task('Message Priya to confirm the start date for the new hire', { day: -1, fixed: true, labels: ['work'], added: -4 });
  task('Send the venue shortlist to the planning team', { day: -4, fixed: true, labels: ['work'], added: -9, bundle: 'March gathering', step: 'Pick the three best venues' });
  task('RSVP to the regional leads lunch', { day: 0, labels: ['work'], minutes: 5 });
  task('Email Marco the chapter link', { day: 0, labels: ['work'], minutes: 5, description: 'Draft is ready. Link: [the chapter](https://example.org/chapter)' });
  task('Book flights for the March gathering', { day: 0, labels: ['work'], bundle: 'March gathering', step: 'Look up morning flights for Mar 8', stepMinutes: 5, description: 'Dates are fixed: Mar 8 to 12. Morning flight if possible.' });
  task('Weekly review: open Planning and say "weekly review"', { day: 0, labels: ['work', 'claude'], minutes: 30 });

  // deep work
  task('Write the annual report for the board', { day: 0, labels: ['work', 'deep'], minutes: 120, deadline: 9, step: 'Open last year’s report and copy its headings', stepMinutes: 5, description: 'What happened in each region, what is next, and what it costs.' });
  task('Draft training outlines for day 1 and day 2', { day: 3, labels: ['work', 'deep'], minutes: 90, bundle: 'March gathering', step: 'Write down what people should be able to do after day 1' });
  task('Plan next year: step 4 (open Strategy, say "step 4")', { day: 6, time: '09:00', labels: ['work', 'deep'], minutes: 60 });

  // waiting on someone
  task("Check for Sam's reply about the January call (messaged " + monthDay(-6) + '); nudge if nothing', { day: 0, labels: ['work', 'waiting'], added: -6 });
  task('Waiting on Lena to send the signed agreement', { day: 4, labels: ['work', 'waiting'], added: -2 });
  task("Check for the landlord's reply about the lease renewal", { day: 2, labels: ['personal', 'waiting'], added: -5 });

  // personal
  task('Pay rent', { day: 0, every: 'every 22nd', labels: ['personal'] });
  task('Book a dentist appointment', { day: -2, fixed: true, labels: ['personal'], added: -12, step: 'Find the dentist’s number', stepMinutes: 2 });
  task('Review last month of finances', { day: 0, every: 'every month', labels: ['personal'], minutes: 30 });
  const bday = task("Alex's birthday", { day: 40, every: 'every year', labels: ['personal'] });
  task('Vinyl record', { parent: bday.id });
  task('Sunglasses', { parent: bday.id });
  task('Handwritten letter', { parent: bday.id });
  task('Pickup laundry', { day: 0, added: -0.3 });

  // ahead
  task('Send figures and a story to the designer for the quarterly report', { day: 1, labels: ['work'], bundle: 'Quarterly report', step: 'Copy last quarter’s figures into a new page' });
  task('Schedule the monthly call with the Lisbon team', { day: 2, every: 'every 10th', labels: ['work'] });
  task('Review the designer draft of the quarterly report', { day: 8, labels: ['work'], bundle: 'Quarterly report' });
  task('Send the quarterly report to members', { day: 15, deadline: 19, labels: ['work'], bundle: 'Quarterly report' });
  task('Cancel the virtual office subscription before it renews', { day: 20, labels: ['personal'] });
  task('Reach out to Jordan (monthly catch-up)', { day: 12, every: 'every month', labels: ['personal'] });
  task('Check investments', { day: 28, every: 'every month', labels: ['personal'] });
  task('Renew passport', { day: 60, deadline: 90, labels: ['personal'] });

  // captured fragments with no date
  task('Nadia', { added: -1 });
  task('Idea: short video update', { added: -8 });

  // thoughts kept for later, each with a day to look at it again
  task('What if the team day had a quiet hour', { day: 0, labels: ['work', 'thought'], added: -16 });
  task('Learn to bake sourdough', { day: 18, labels: ['personal', 'thought'], added: -3 });

  return items;
}

function monthDay(offset) {
  const dt = new Date(Date.now() + offset * 86400000);
  return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][dt.getMonth()]} ${dt.getDate()}`;
}

/** Stands in for the data repository: the sample tasks as a sheet, kept in memory only. */
export function createDemoFiles() {
  let version = 1;
  // Named after the visit, so a sheet from the last one is never taken for this one.
  const visit = `demo-${Date.now()}`;
  const files = new Map([[SHEET_FILE, { text: toCsv(new Map(fixtures().map((t) => [t.id, t]))), sha: `${visit}-1` }]]);
  return {
    async read(path) {
      await new Promise((r) => setTimeout(r, 60));
      return files.get(path) || null;
    },
    async write(path, text) {
      await new Promise((r) => setTimeout(r, 60));
      version += 1;
      files.set(path, { text, sha: `${visit}-${version}` });
      return `${visit}-${version}`;
    },
  };
}
