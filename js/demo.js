// Sample data for trying the app without a Todoist key. Every name and task here is invented.
// The backend answers the same calls Todoist would, in memory only.

import { dayString, addDays } from './core.js';

let n = 0;
const id = () => `demo${(n += 1)}`;

function fixtures() {
  const today = dayString(new Date());
  const d = (offset) => addDays(today, offset);
  const iso = (offset) => new Date(Date.now() + offset * 86400000).toISOString();
  const items = [];
  const notes = [];
  const task = (content, o = {}) => {
    const t = {
      id: id(),
      content,
      description: o.description || '',
      labels: o.labels || [],
      due: o.day === undefined ? null : { date: o.time ? `${d(o.day)}T${o.time}:00` : d(o.day), string: o.every || '', is_recurring: Boolean(o.every), lang: 'en' },
      deadline: o.deadline === undefined ? null : { date: d(o.deadline), lang: 'en' },
      duration: o.minutes ? { amount: o.minutes, unit: 'minute' } : null,
      priority: o.priority || 1,
      parent_id: o.parent || null,
      checked: false,
      is_deleted: false,
      added_at: iso(o.added === undefined ? -6 : o.added),
      updated_at: iso(o.updated === undefined ? (o.added === undefined ? -6 : o.added) : o.updated),
    };
    items.push(t);
    if (o.why) notes.push({ id: id(), item_id: t.id, content: `Why now: ${o.why}`, posted_at: iso(-0.2), is_deleted: false });
    return t;
  };

  // work, due now
  task('Reply to Dana about meeting in Lisbon (Mar 4 to 7)', { day: 0, labels: ['work'], added: -3, why: 'Dana asked three days ago and is booking travel this week.' , priority: 4});
  task('Fill in the mid-year survey', { day: 0, deadline: 2, labels: ['work'], minutes: 15, added: -2 });
  task('Message Priya to confirm the start date for the new hire', { day: -1, labels: ['work'], added: -4 });
  task('Send the venue shortlist to the planning team', { day: -4, labels: ['work'], added: -9 });
  task('RSVP to the regional leads lunch', { day: 0, labels: ['work'], minutes: 5 });
  task('Email Marco the chapter link', { day: 0, labels: ['work'], minutes: 5, description: 'Draft is ready. Link: [the chapter](https://example.org/chapter)' });
  task('Book flights for the March gathering', { day: 0, labels: ['work'], description: 'Dates are fixed: Mar 8 to 12. Morning flight if possible.' });
  task('Weekly review: open Planning and say "weekly review"', { day: 0, labels: ['work', 'claude'], minutes: 30 });

  // deep work
  task('Write the annual report for the board', { day: 0, labels: ['work', 'deep'], minutes: 120, deadline: 9, description: 'What happened in each region, what is next, and what it costs.' });
  task('Draft training outlines for day 1 and day 2', { day: 3, labels: ['work', 'deep'], minutes: 90 });
  task('Plan next year: step 4 (open Strategy, say "step 4")', { day: 6, time: '09:00', labels: ['work', 'deep'], minutes: 60 });

  // waiting on someone
  task("Check for Sam's reply about the January call (messaged " + monthDay(-6) + '); nudge if nothing', { day: 0, labels: ['work', 'waiting'], added: -6 });
  task('Waiting on Lena to send the signed agreement', { day: 4, labels: ['work', 'waiting'], added: -2 });
  task("Check for the landlord's reply about the lease renewal", { day: 2, labels: ['personal', 'waiting'], added: -5 });

  // personal
  task('Pay rent', { day: 0, every: 'every 22nd', labels: ['personal'] });
  task('Book a dentist appointment', { day: -2, labels: ['personal'], added: -12 });
  task('Review last month of finances', { day: 0, every: 'every month', labels: ['personal'], minutes: 30 });
  const bday = task("Alex's birthday", { day: 40, every: 'every year', labels: ['personal'] });
  task('Vinyl record', { parent: bday.id });
  task('Sunglasses', { parent: bday.id });
  task('Handwritten letter', { parent: bday.id });
  task('Pickup laundry', { day: 0, added: -0.3 });

  // ahead
  task('Send figures and a story to the designer for the quarterly report', { day: 1, labels: ['work'] });
  task('Schedule the monthly call with the Lisbon team', { day: 2, every: 'every 10th', labels: ['work'] });
  task('Review the designer draft of the quarterly report', { day: 8, labels: ['work'] });
  task('Send the quarterly report to members', { day: 15, deadline: 19, labels: ['work'] });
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

  return { items, notes };
}

function monthDay(offset) {
  const dt = new Date(Date.now() + offset * 86400000);
  return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][dt.getMonth()]} ${dt.getDate()}`;
}

export function createDemoBackend() {
  const state = fixtures();
  const find = (taskId) => state.items.find((t) => t.id === taskId);
  let version = 1;

  return {
    async request(path, body) {
      await new Promise((r) => setTimeout(r, 60));
      if (path === '/sync') {
        const out = { sync_status: {}, temp_id_mapping: {} };
        for (const cmd of (body && body.commands) || []) {
          if (cmd.type === 'item_add') {
            const t = {
              id: id(),
              content: cmd.args.content,
              description: cmd.args.description || '',
              labels: cmd.args.labels || [],
              due: cmd.args.due ? { string: '', is_recurring: false, lang: 'en', ...cmd.args.due } : null,
              deadline: cmd.args.deadline || null,
              duration: cmd.args.duration || null,
              priority: cmd.args.priority || 1,
              parent_id: cmd.args.parent_id || null,
              child_order: cmd.args.child_order || 0,
              checked: false,
              is_deleted: false,
              added_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            };
            state.items.push(t);
            out.temp_id_mapping[cmd.temp_id] = t.id;
          } else if (cmd.type === 'item_update') {
            const t = find(cmd.args.id);
            if (t) Object.assign(t, cmd.args, { updated_at: new Date().toISOString() });
          } else if (cmd.type === 'note_add') {
            const note = { id: id(), item_id: cmd.args.item_id, content: cmd.args.content, posted_at: new Date().toISOString(), is_deleted: false };
            state.notes.push(note);
            out.temp_id_mapping[cmd.temp_id] = note.id;
          } else if (cmd.type === 'note_delete') {
            state.notes = state.notes.filter((note) => note.id !== cmd.args.id);
          }
          out.sync_status[cmd.uuid] = 'ok';
        }
        if (body && body.commands) return out;
        version += 1;
        return {
          full_sync: true,
          sync_token: `demo-${version}`,
          items: state.items.filter((t) => !t.checked).map((t) => JSON.parse(JSON.stringify(t))),
          notes: state.notes,
        };
      }
      const m = path.match(/^\/tasks\/([^/]+)\/(close|reopen)$/);
      if (m) {
        const t = find(decodeURIComponent(m[1]));
        if (t && m[2] === 'close') {
          if (t.due && t.due.is_recurring) t.due = { ...t.due, date: addDays(t.due.date.slice(0, 10), 30) };
          else t.checked = true;
        } else if (t) t.checked = false;
        return {};
      }
      return {};
    },
  };
}
