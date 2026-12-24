// Moving out of Todoist. The app used to keep its tasks there; now they are copied into the task sheet,
// and tasks that other helpers still add there keep being copied until that is switched off.
// Nothing here ever writes to Todoist.

import { parseDue } from './core.js';
import { cleanRepeat } from './repeat.js';

// What a Todoist priority says about where a task sits. It is a hint: Claude finds the real place later.
const HINTS = { 4: { urgent: 80, impact: 85 }, 3: { urgent: 40, impact: 75 }, 2: { urgent: 75, impact: 40 } };
const hintFor = (priority) => (HINTS[priority] ? { ...HINTS[priority], sure: 30 } : null);
const withPlace = ({ priority, ...rest }) => (priority === undefined ? rest : { ...rest, at: hintFor(priority) });

const API = 'https://api.todoist.com/api/v1';

export class TodoistError extends Error {
  constructor(message, { auth = false } = {}) {
    super(message);
    this.auth = auth;
  }
}

/** Everything in Todoist, or only what changed since `since` (the marker from the last answer). */
export async function readTodoist(key, { since = '*', fetch = (...a) => globalThis.fetch(...a), timeoutMs = 25000 } = {}) {
  const ctl = new AbortController();
  const clock = setTimeout(() => ctl.abort(), timeoutMs);
  if (typeof clock.unref === 'function') clock.unref();
  try {
    let res;
    try {
      res = await fetch(`${API}/sync`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sync_token: since, resource_types: ['items', 'notes'] }),
        signal: ctl.signal,
      });
    } catch {
      throw new TodoistError('No connection to Todoist');
    }
    if (res.status === 401 || res.status === 403) throw new TodoistError('Todoist did not accept the key', { auth: true });
    if (!res.ok) throw new TodoistError(`Todoist answered with an error (${res.status})`);
    let data;
    try {
      data = await res.json();
    } catch {
      throw new TodoistError('The answer from Todoist was cut off');
    }
    if (!data || !Array.isArray(data.items) || !data.sync_token) throw new TodoistError('Todoist did not send its list');
    return data;
  } finally {
    clearTimeout(clock);
  }
}

/** Open Todoist tasks as rows of the sheet. Each keeps its Todoist id, so none can be copied twice. */
export function rowsFromTodoist({ items = [], notes = [] }) {
  const said = new Map();
  for (const n of [...notes].sort((a, b) => String(a.posted_at).localeCompare(String(b.posted_at)))) {
    if (n.is_deleted || !n.item_id) continue;
    const at = said.get(n.item_id) || { why: '', comments: [] };
    const why = String(n.content || '').match(/^\s*why now:\s*([\s\S]+)/i);
    const file = n.file_attachment && (n.file_attachment.file_url || n.file_attachment.url);
    if (why) at.why = why[1].trim();
    else at.comments.push([String(n.content || '').trim(), file].filter(Boolean).join(' '));
    said.set(n.item_id, at);
  }
  return items
    .filter((t) => !t.checked && !t.is_deleted)
    .map((t) => {
      const due = parseDue(t.due);
      const every = t.due && t.due.is_recurring ? cleanRepeat(t.due.string) || String(t.due.string || '').trim() : '';
      const { why, comments } = said.get(t.id) || { why: '', comments: [] };
      return {
        id: String(t.id),
        content: t.content,
        status: 'open',
        checked: false,
        labels: [...(t.labels || [])],
        at: hintFor(t.priority),
        due: due ? { date: due.time ? `${due.day}T${due.time}:00` : due.day, string: every, is_recurring: Boolean(every) } : null,
        deadline: t.deadline && t.deadline.date ? { date: t.deadline.date.slice(0, 10) } : null,
        duration: t.duration && t.duration.amount ? { amount: t.duration.amount, unit: t.duration.unit } : null,
        why,
        description: t.description || '',
        comments: comments.join('\n\n'),
        parent_id: t.parent_id ? String(t.parent_id) : null,
        child_order: t.child_order || 0,
        added_at: t.added_at || null,
        updated_at: t.updated_at || t.added_at || null,
        finished_at: null,
      };
    });
}

/** Tasks that were finished in Todoist itself: their ids and when. */
export const finishedInTodoist = ({ items = [] }) => items.filter((t) => t.checked && !t.is_deleted && t.completed_at).map((t) => ({ id: String(t.id), at: t.completed_at }));

/**
 * Changes that were still waiting for Todoist when this device moved over, as changes to the sheet.
 * `ids` maps the temporary ids of tasks typed here to the ids Todoist gave them.
 */
export function opsFromWaiting(ops, ids, rows) {
  const real = { ...ids };
  const taken = new Set(Object.values(ids));
  const idOf = (id) => real[id] || id;
  const out = [];
  for (const op of ops) {
    const base = { uuid: op.uuid, createdAt: op.createdAt, label: op.label || 'A change' };
    if (op.kind === 'add') {
      if (real[op.tempId]) continue; // it had already arrived
      // It may have arrived without the answer getting back: then Todoist has the same words, added after they were typed.
      const later = (r) => new Date(r.added_at) - new Date(op.createdAt);
      const twin = rows.find((r) => r.content === op.args.content && !taken.has(r.id) && later(r) > -5 * 60000 && later(r) < 48 * 3600000);
      if (twin) {
        real[op.tempId] = twin.id;
        taken.add(twin.id);
        continue;
      }
      const args = withPlace(op.args);
      if (args.parent_id) args.parent_id = idOf(args.parent_id);
      out.push({ ...base, kind: 'add', id: op.tempId, args });
    } else if (op.kind === 'update') {
      out.push({ ...base, kind: 'update', id: idOf(op.id), args: withPlace(op.args) });
    } else if (op.kind === 'close') {
      out.push({ ...base, kind: 'close', id: idOf(op.id), dueBefore: op.dueBefore || undefined });
    } else if (op.kind === 'reopen' && op.snapshot) {
      out.push({ ...base, kind: 'back', rows: [{ why: '', comments: '', ...withPlace(op.snapshot), id: idOf(op.id), status: 'open', checked: false }] });
    }
  }
  return out;
}
