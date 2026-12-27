// The task sheet: every task is one row of a plain table (CSV), which GitHub shows as a table and any
// spreadsheet can open. This file turns tasks into that text and back, and knows how one change alters it.
// No DOM and no network here, so every rule can be tested on its own.

import { FIND, LABEL, dayString } from './core.js';
import { nextRepeat, pinRepeat } from './repeat.js';
import { CLOCKS, cleanPoint } from './space.js';
import { readHanded } from './move.js';

export const COLUMNS = [
  'Task', 'Status', 'Side', 'Due', 'Time', 'Repeats', 'Deadline', 'Minutes', 'Labels', 'Fixed day', 'First step', 'Step minutes', 'Bundle', 'Why', 'Notes', 'Comments',
  'Urgent', 'Impact', 'Focus', 'Action', 'Work', 'Weight', 'Sure', 'Loss', 'Clock', 'Placed', 'Step of', 'Order', 'Added', 'Changed', 'Finished', 'Id',
  // Handed to Claude, see move.js. They come last, which is where a device with an older version of the app keeps
  // columns it does not know: the two then agree on the order, whichever of them saved last.
  'Claude', 'Claude link',
];
// Where the task sits, on scales from 0 to 100, and the day it was put there. See space.js.
const SCALES = { Urgent: 'urgent', Impact: 'impact', Focus: 'focus', Action: 'act', Work: 'work', Weight: 'weight', Sure: 'sure', Loss: 'loss' };
// open: to do. done and dropped: finished, kept as history. learned: something the app has learned about the person.
const STATUS = ['open', 'done', 'dropped', 'learned'];
const SIDES = [LABEL.work, LABEL.personal];

export class SheetError extends Error {
  constructor(message, file = 'tasks.csv') {
    super(message);
    this.file = file;
  }
}

// ---------- text ----------

const cell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Read CSV text into rows of cells. Throws when a quote is never closed, so half a file is never taken for a whole one. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let was = false; // this cell was written in quotes
  const s = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (s[i + 1] === '"') {
        field += '"';
        i += 1;
      } else quoted = false;
    } else if (c === '"' && field === '' && !was) {
      quoted = true;
      was = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
      was = false;
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.length > 1 || row[0] !== '' || was) rows.push(row);
      row = [];
      field = '';
      was = false;
    } else field += c;
  }
  if (quoted) throw new SheetError('a quotation mark is never closed');
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  return rows;
}

// The same words always give the same id, so two devices that read a row typed in by hand agree on what it is called.
function idFor(text) {
  let a = 0x811c9dc5;
  let b = 0x1b873593;
  for (let i = 0; i < text.length; i += 1) {
    a = Math.imul(a ^ text.charCodeAt(i), 0x01000193) >>> 0;
    b = Math.imul(b + text.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return `row-${a.toString(36)}${b.toString(36)}`;
}

// People type cells their own way, and a spreadsheet rewrites dates in its own. Each reader returns null for
// words it does not know; those words then go to the notes of the task, so nothing typed by hand is wiped.
const two = (n) => String(n).padStart(2, '0');
const STATUS_WORDS = {
  open: ['', 'open', 'to do', 'todo', 'not done', 'no'],
  done: ['done', 'finished', 'complete', 'completed', 'yes', 'x', '\u2713', '\u2714'],
  dropped: ['dropped', 'cancelled', 'canceled', 'skipped'],
  learned: ['learned'],
};
const readStatus = (s) => STATUS.find((k) => STATUS_WORDS[k].includes(s.toLowerCase())) || null;
const readYes = (s) => ({ yes: true, y: true, x: true, true: true, no: false, n: false, false: false }[s.toLowerCase()] ?? null);
const readClock = (s) => (CLOCKS.includes(s.toLowerCase()) ? s.toLowerCase() : null);
const readScore = (s) => (/^\d{1,3}(\.\d+)?$/.test(s) && Number(s) <= 100 ? Number(s) : null);
/** 2026-12-31, 2026-1-5, 12/31/2026 (month first, as a spreadsheet writes it), with or without a time behind it. */
function readDay(s) {
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ]+(.+))?$/);
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,? +(.+))?$/);
  const [y, m, d, rest] = iso ? iso.slice(1) : us ? [us[3], us[1], us[2], us[4]] : [];
  if (!y || Number(m) < 1 || Number(m) > 12 || Number(d) < 1 || Number(d) > new Date(Number(y), Number(m), 0).getDate()) return null;
  const time = rest ? readTime(rest) : '';
  return time === null ? null : { day: `${y}-${two(m)}-${two(d)}`, time };
}
/** 09:00, 9:00, 9:00 AM, 9am, 09:00:00 */
function readTime(s) {
  const m = s.toLowerCase().match(/^(\d{1,2})(?::(\d{2})(?::\d{2}(?:\.\d+)?)?)? ?(am|pm|z)?$/);
  if (!m || (!m[2] && !['am', 'pm'].includes(m[3]))) return null;
  let h = Number(m[1]);
  if (m[3] === 'am' || m[3] === 'pm') {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3] === 'pm' ? 12 : 0);
  }
  return h < 24 && Number(m[2] || 0) < 60 ? `${two(h)}:${m[2] || '00'}` : null;
}
/** 30, 30 min, 1.5 hours, 1h */
function readMinutes(s) {
  const m = s.toLowerCase().match(/^(\d+(?:\.\d+)?) ?(m|mins?|minutes?|h|hrs?|hours?)?\.?$/);
  const n = m ? Math.round(Number(m[1]) * ((m[2] || 'm')[0] === 'h' ? 60 : 1)) : 0;
  return n > 0 ? n : null;
}

/** The sheet as a Map from id to task, in the order of the rows. Throws SheetError when it cannot be read safely. */
export function fromCsv(text) {
  const [head, ...lines] = parseCsv(text);
  if (!head) return new Map();
  const names = head.map((h) => h.trim());
  for (const need of ['Task', 'Status', 'Id']) if (!names.includes(need)) throw new SheetError(`the column "${need}" is missing`);
  const rows = new Map();
  lines.forEach((cells, i) => {
    if (cells.length !== names.length) throw new SheetError(`row ${i + 2} has ${cells.length} cells and needs ${names.length}`);
    const c = Object.fromEntries(names.map((n, k) => [n, cells[k]]));
    const get = (n) => (c[n] || '').trim();
    if (cells.every((v) => !v.trim())) return;
    let id = get('Id');
    // A row typed in by hand has no id, and a copied row has somebody else's.
    if (!id || rows.has(id)) for (let n = 0; !id || rows.has(id); n += 1) id = idFor(`${cells.join('\u0001')}${n}`);
    const lost = []; // words in a cell that mean nothing to the app
    const said = (name, reader) => {
      if (!get(name)) return null;
      const value = reader(get(name));
      if (value === null) lost.push(`${name}: ${get(name)}`);
      return value;
    };
    const status = said('Status', readStatus) || 'open';
    const side = get('Side').toLowerCase();
    const labels = [...new Set([side, ...get('Labels').split(',').map((l) => l.trim())].filter(Boolean))];
    const due = said('Due', readDay);
    const day = due && due.day;
    const every = get('Repeats');
    const time = said('Time', (s) => (day ? readTime(s) : null)) || (due && due.time);
    const deadline = said('Deadline', readDay);
    const minutes = said('Minutes', readMinutes);
    const at = Object.fromEntries(Object.entries(SCALES).map(([name, key]) => [key, said(name, readScore)]));
    const clock = said('Clock', readClock);
    const placed = said('Placed', readDay);
    const stepMinutes = said('Step minutes', readMinutes);
    const extra = Object.fromEntries(names.filter((n) => n && !COLUMNS.includes(n) && c[n] !== '').map((n) => [n, c[n]]));
    rows.set(id, {
      id,
      content: get('Task') ? c.Task : 'Untitled',
      status,
      checked: status === 'done' || status === 'dropped',
      labels,
      at: cleanPoint({ ...at, clock, on: placed ? placed.day : null }),
      due: day || every ? { date: day ? (time ? `${day}T${time}:00` : day) : null, string: every, is_recurring: Boolean(every) } : null,
      deadline: deadline ? { date: deadline.day } : null,
      duration: minutes ? { amount: minutes, unit: 'minute' } : null,
      fixed: said('Fixed day', readYes) || false,
      step: get('First step').replace(/\s+/g, ' ').trim(),
      step_minutes: stepMinutes || 0,
      bundle: get('Bundle'),
      why: c.Why || '',
      description: [c.Notes, ...lost].filter(Boolean).join('\n'),
      comments: c.Comments || '',
      parent_id: get('Step of') || null,
      child_order: Number(get('Order')) || 0,
      added_at: get('Added') || null,
      updated_at: get('Changed') || get('Added') || null,
      finished_at: get('Finished') || null,
      handed: readHanded(get('Claude')),
      handed_link: get('Claude link'),
      ...(Object.keys(extra).length ? { extra } : {}),
    });
  });
  return rows;
}

function cellsOf(t) {
  const labels = t.labels || [];
  const side = labels.find((l) => SIDES.includes(l)) || '';
  const [day, time] = t.due && t.due.date ? [t.due.date.slice(0, 10), t.due.date.slice(11, 16)] : ['', ''];
  return {
    ...(t.extra || {}),
    Task: t.content,
    Status: t.status,
    Side: side,
    Due: day,
    Time: time,
    Repeats: t.due && t.due.is_recurring ? t.due.string : '',
    Deadline: t.deadline ? t.deadline.date : '',
    Minutes: t.duration ? (t.duration.unit === 'day' ? t.duration.amount * 480 : t.duration.amount) : '',
    Labels: labels.filter((l) => l !== side).map((l) => l.replace(/,/g, ' ')).join(', '),
    'Fixed day': t.fixed ? 'yes' : '',
    'First step': t.step,
    'Step minutes': t.step_minutes || '',
    Bundle: t.bundle,
    Why: t.why,
    Notes: t.description,
    Comments: t.comments,
    ...Object.fromEntries(Object.entries(SCALES).map(([name, key]) => [name, t.at ? t.at[key] : ''])),
    Clock: t.at ? t.at.clock : '',
    Placed: t.at ? t.at.on : '',
    'Step of': t.parent_id,
    Order: t.child_order || '',
    Added: t.added_at,
    Changed: t.updated_at,
    Finished: t.finished_at,
    Id: t.id,
    Claude: t.handed || '',
    'Claude link': t.handed_link || '',
  };
}

/** The sheet as text: open tasks first, then what was learned, then finished tasks with the newest on top. */
export function toCsv(rows) {
  const all = [...rows.values()];
  const finished = all.filter((t) => t.checked).sort((a, b) => String(b.finished_at).localeCompare(String(a.finished_at)));
  const list = [...all.filter((t) => t.status === 'open'), ...all.filter((t) => t.status === 'learned'), ...finished];
  // A column somebody added by hand is kept.
  const more = [...new Set(all.flatMap((t) => Object.keys(t.extra || {})))];
  const names = [...COLUMNS, ...more];
  return `${[names, ...list.map((t) => { const c = cellsOf(t); return names.map((n) => c[n]); })].map((r) => r.map(cell).join(',')).join('\n')}\n`;
}

// ---------- changes ----------

/**
 * Lay one change over the sheet. Every change can be laid on twice with the same result, because a change
 * whose answer was lost is laid on again: that is what keeps a task from being added or finished twice.
 */
export function applyOp(rows, op) {
  const id = op.id;
  const t = rows.get(id);
  const at = op.createdAt || new Date().toISOString();
  const put = (key, value) => rows.set(key, value);
  // Finished or dropped, it is not with Claude any more: both cells are emptied, so that no session takes up or goes on
  // with something that is over.
  const finish = (task, status) => put(task.id, { ...task, status, checked: true, finished_at: at, updated_at: at, ...NOT_HANDED, _pending: true });

  if (op.kind === 'add') {
    if (t) return;
    const a = op.args;
    put(id, {
      id, content: a.content, status: 'open', checked: false, labels: a.labels || [], at: a.at || null, due: a.due || null, deadline: a.deadline || null,
      duration: a.duration || null, fixed: Boolean(a.fixed), step: a.step || '', step_minutes: a.step_minutes || 0, bundle: a.bundle || '', why: a.why || '', description: a.description || '', comments: '', parent_id: a.parent_id || null, child_order: a.child_order || 0,
      added_at: at, updated_at: at, finished_at: null, _pending: true,
    });
  } else if (op.kind === 'update') {
    // An Undo carries a picture of the task, so it works even when the row is not in the sheet any more.
    const from = t || op.snapshot;
    if (from) put(id, { ...from, ...op.args, id, updated_at: at, _pending: true });
  } else if (op.kind === 'step') {
    // One step of it is done. Only that line is added to the notes and only that step is taken away, so notes and
    // steps written on another device in the meantime stay. Undo takes back the same two things.
    if (!t || t.checked) return;
    // An Undo only goes over a step that came from here. One written elsewhere since stands, with its notes.
    if (op.back && !op.over.includes(t.step || '')) return;
    const line = `Done: ${op.done}`;
    const lines = t.description ? t.description.split('\n') : [];
    const next = { ...t, updated_at: at, _pending: true };
    if (op.back) {
      const i = op.had ? -1 : lines.lastIndexOf(line);
      if (i >= 0) next.description = lines.filter((_, n) => n !== i).join('\n');
      Object.assign(next, { step: op.done, step_minutes: op.minutes || 0 });
    } else {
      if (!lines.includes(line)) next.description = [...lines, line].join('\n');
      if (t.step === op.done) Object.assign(next, { step: op.next || '', step_minutes: 0 });
    }
    put(id, next);
  } else if (op.kind === 'note') {
    // One line for the notes. Only that line is added or, with Undo, taken away: what another device wrote there stays.
    if (!t) return;
    const lines = t.description ? t.description.split('\n') : [];
    const i = lines.lastIndexOf(op.line);
    if (op.back ? i < 0 : i >= 0) return;
    if (op.back) lines.splice(i, 1);
    // The empty line that was put in front of it goes with it.
    if (op.back && i > 0 && lines[i - 1] === '') lines.splice(i - 1, 1);
    put(id, { ...t, description: op.back ? lines.join('\n') : [t.description, op.line].filter(Boolean).join('\n\n'), updated_at: at, _pending: true });
  } else if (op.kind === 'close') {
    if (!t || t.checked) return;
    // A step of a repeating task that has come back since: this finish was for the round before.
    if (above(rows, t).some((up) => up.due && up.due.is_recurring && up.finished_at > at)) return;
    if (t.due && t.due.is_recurring) {
      const today = op.today || dayString(new Date(at));
      const next0 = (from) => nextRepeat(t.due.string, from ? from.slice(0, 10) : null, today);
      const was = t.due.date || null;
      if (op.dueBefore !== undefined && was !== op.dueBefore) {
        // It stands on another date than when it was finished. Either it has come back already, by the first try or
        // because another device finished it too, or it was only moved to another day and this finish still counts.
        const back = op.dueBefore && next0(op.dueBefore);
        if (!was || !back || was.slice(0, 10) >= back) return;
      }
      const time = was ? was.slice(10) : '';
      const next = next0(was);
      // A rule the app cannot read: the task keeps its rule, loses its date, and asks for one under "No date yet".
      put(id, { ...t, due: { ...t.due, string: next && was ? pinRepeat(t.due.string, was.slice(0, 10)) : t.due.string, date: next ? `${next}${time}` : null }, finished_at: at, updated_at: at, ...NOT_HANDED, _pending: true });
      // Its steps start again with it.
      for (const s of inside(rows, id)) if (s.status === 'done') put(s.id, { ...s, status: 'open', checked: false, finished_at: null, updated_at: at, _pending: true });
      return;
    }
    const dropped = (t.labels || []).includes(LABEL.dropped);
    finish(t, dropped ? 'dropped' : 'done');
    // Finishing a task finishes the steps still open inside it.
    for (const s of inside(rows, id)) if (!s.checked) finish(s, dropped ? 'dropped' : 'done');
  } else if (op.kind === 'back') {
    // Undo of a finish or a drop: the task, and the steps that went or came back with it, as they were before.
    for (const was of op.rows) {
      const now = rows.get(was.id);
      // Nothing to undo: it is as it was already, or it has been finished once more after this Undo.
      if (now && ((now.finished_at || null) === (was.finished_at || null) || now.finished_at > at)) continue;
      const again = { status: was.status || 'open', checked: Boolean(was.checked), labels: was.labels || [], due: was.due || null, finished_at: was.finished_at || null };
      // Its hand-over to Claude comes back only as the app's own word for it. What a session wrote there is never
      // written by the app, so that stays away, and so does its link. What stands there now is left alone.
      const held = now && (now.handed || now.handed_link) ? { handed: now.handed, handed_link: now.handed_link } : { ...NOT_HANDED, handed: was.handed === 'asked' ? 'asked' : '' };
      put(was.id, { ...was, ...(now || {}), ...again, ...held, updated_at: at, _pending: true });
    }
  } else if (op.kind === 'hand') {
    // "Claude, do this", and "Take it back". The first writes the one word the app may write, and only into an
    // empty cell of an open task: a task that a session has taken up meanwhile is left as that session wrote it.
    // The second empties both cells, whatever stands there, but for one case: taken back while it still said "asked"
    // on that device, and a session has written there since. That is asked about first, so it is left as it is.
    if (!t || t.status !== 'open') return;
    if (op.back ? !t.handed && !t.handed_link : Boolean(t.handed)) return;
    if (op.back && op.saw === 'asked' && t.handed && t.handed !== 'asked') return;
    put(id, { ...t, handed: op.back ? '' : 'asked', handed_link: '', updated_at: at, _pending: true });
  } else if (op.kind === 'learn') {
    if (!t) put(id, { id, content: op.text, status: 'learned', checked: false, labels: [], added_at: at, updated_at: at, _pending: true });
  } else if (op.kind === 'forget') {
    if (t && t.status === 'learned') rows.delete(id);
  } else if (op.kind === 'place') {
    // Claude found a place, a first step or a bundle for tasks that had none. What a task has got in the meantime
    // it keeps, and so does a score somebody typed in by hand. The task itself stays as it is, so it does not count as touched.
    for (const [key, p] of Object.entries(op.points)) {
      const task = rows.get(key);
      if (!task || task.status !== 'open') continue;
      const { step, step_minutes: stepMinutes, bundle, fixed, ...spot } = p;
      const next = { ...task };
      if (Object.keys(spot).length) {
        if (!task.at || !task.at.on) next.at = { ...spot, ...(task.at && task.at.sure === undefined ? task.at : {}), on: op.on };
        else if (task.at.loss === undefined && spot.loss !== undefined) next.at = { ...task.at, loss: spot.loss, clock: task.at.clock || spot.clock };
        // Only a day that is still to come, or today. Marking a day that has passed would make the task carried at once.
        // Never for something they wait on, whose day is the day to check, nor for a thought, which is never late.
        const plain = !(task.labels || []).some((l) => l === LABEL.waiting || l === LABEL.thought);
        if (fixed && plain && next.at !== task.at && task.due && String(task.due.date || '').slice(0, 10) >= op.on) next.fixed = true;
      }
      if (step !== undefined && (!task.step || task.step === FIND)) Object.assign(next, { step, step_minutes: stepMinutes || 0 });
      if (bundle && !task.bundle) next.bundle = bundle;
      put(key, next);
    }
  } else if (op.kind === 'bring') {
    // Tasks brought over from Todoist, each once.
    for (const r of op.rows) if (!rows.has(r.id)) put(r.id, { ...r });
  } else if (op.kind === 'shelve') {
    // Finished long ago and already written to the year's file.
    for (const old of op.ids) if (rows.has(old) && rows.get(old).checked) rows.delete(old);
  }
}

const NOT_HANDED = { handed: '', handed_link: '' };

/** The task a step is in, the task that one is in, and so on. */
function above(rows, t) {
  const out = [];
  for (let up = rows.get(t.parent_id); up && up !== t && !out.includes(up); up = rows.get(up.parent_id)) out.push(up);
  return out;
}

/** Every step inside a task, and the steps inside those. */
export function inside(rows, id) {
  const out = [];
  const next = [id];
  while (next.length) {
    const parent = next.shift();
    for (const t of rows.values()) {
      if (t.parent_id !== parent || t.status === 'learned' || t.id === id || out.includes(t)) continue;
      out.push(t);
      next.push(t.id);
    }
  }
  return out;
}

/** The sheet with changes laid over it. The rows given are left as they are. */
export function project(rows, ops) {
  const out = new Map(rows);
  for (const op of ops) applyOp(out, op);
  return out;
}

/** Finished tasks that have been in the sheet long enough: they move to the file of their year. Steps stay as long as a task above them is open. */
export function shelvable(rows, beforeIso) {
  return [...rows.values()].filter((t) => t.checked && t.finished_at && t.finished_at < beforeIso && above(rows, t).every((up) => up.checked));
}
