// Pure logic: dates, sorting tasks into places, ranking, and the ledger audit.
// No DOM and no network here, so every rule can be tested on its own.

import { AT_RISK, pointOf, tideOf, urgentNow, onBothSides } from './space.js';

export const FIND = '?'; // in First step: one step is done and Claude is to find the next
export const ALONE = '-'; // in Bundle: the person took it out of one, so nothing puts it back

export const LABEL = {
  work: 'work',
  personal: 'personal',
  waiting: 'waiting',
  deep: 'deep',
  claude: 'claude',
  dropped: 'dropped',
  thought: 'thought', // kept for later: not a task yet, looked at again on its date
};

export const DEFAULT_SETTINGS = {
  workStart: '08:30',
  workEnd: '18:00',
  workDays: [1, 2, 3, 4, 5],
  personalWords: '',
  burstMinutes: 10,
  deepMinutes: 45,
};

// ---------- dates ----------

const pad = (n) => String(n).padStart(2, '0');

export function dayString(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function parseDay(day) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function addDays(day, n) {
  const d = parseDay(day);
  d.setDate(d.getDate() + n);
  return dayString(d);
}

export function diffDays(a, b) {
  return Math.round((parseDay(a) - parseDay(b)) / 86400000);
}

// A due date is a day ("2026-12-22"), a floating time ("2026-12-22T09:00:00")
// or a fixed moment ("2026-12-22T02:00:00Z"). Floating values are read as written,
// so "9am" stays 9am in whatever time zone the device is in.
export function parseDue(due) {
  if (!due || !due.date) return null;
  const raw = due.date;
  if (raw.length <= 10) return { day: raw.slice(0, 10), time: null };
  if (/Z$|[+-]\d\d:?\d\d$/.test(raw)) {
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return { day: raw.slice(0, 10), time: null };
    return { day: dayString(d), time: `${pad(d.getHours())}:${pad(d.getMinutes())}` };
  }
  return { day: raw.slice(0, 10), time: raw.slice(11, 16) };
}

// The due value for a day and an optional time. A repeating task keeps its rule,
// unless another one is given ('' stops it repeating).
export function dueFor(item, day, time = null, repeat = null) {
  const string = repeat != null ? repeat : item && item.due && item.due.is_recurring ? item.due.string : '';
  const date = time ? `${day}T${time}:00` : day;
  return string ? { date, string, is_recurring: true } : { date };
}

/**
 * What "Stop waiting" does to the day. While a task waits, its day is the day to check, and that is never a promise.
 * So once that day has passed the task comes up today, and the day is not theirs. A day still to come stays as it is,
 * theirs or not. Returns what to change, or null. A repeating task keeps its rule, and a time goes with its old day.
 */
export function afterWaiting(item, today) {
  const cur = parseDue(item && item.due);
  return cur && cur.day < today ? { due: dueFor(item, today), fixed: false } : null;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function weekdayName(day) {
  return WEEKDAYS[parseDay(day).getDay()];
}

export function shortDate(day) {
  const d = parseDay(day);
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

export function longDate(day) {
  const d = parseDay(day);
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

export function relativeDay(day, today) {
  const n = diffDays(day, today);
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  if (n === -1) return 'yesterday';
  if (n > 1 && n < 7) return weekdayName(day);
  if (n < -1 && n > -7) return `last ${weekdayName(day)}`;
  return shortDate(day);
}

export function formatMinutes(min) {
  if (!min) return '';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

// ---------- work or personal ----------

const PERSONAL_WORDS = [
  'pay', 'rent', 'bill', 'bank', 'credit card', 'invest', 'finances', 'tax return', 'insurance',
  'subscription', 'birthday', 'bday', 'anniversary', 'gift', 'dentist', 'doctor', 'meds',
  'pharmacy', 'gym', 'workout', 'laundry', 'groceries', 'haircut', 'passport', 'family trip',
  'health benefit', 'fitness', 'landlord', 'lease',
];

const escapeRe = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Guess from the words when a task has no work or personal tag yet. Tags always win.
export function guessArea(text, extraWords = '') {
  const extra = extraWords
    .split(',')
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
  const words = [...PERSONAL_WORDS, ...extra].map(escapeRe).join('|');
  return new RegExp(`\\b(?:${words})`, 'i').test(text) ? 'personal' : 'work';
}

function minutesOf(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

// Which side the screen shows when you have not chosen one yourself.
export function autoMode(now, settings) {
  const mins = now.getHours() * 60 + now.getMinutes();
  const isWorkDay = settings.workDays.includes(now.getDay());
  if (isWorkDay && mins >= minutesOf(settings.workStart) && mins < minutesOf(settings.workEnd)) {
    return 'work';
  }
  return 'personal';
}

// A manual choice holds until the next time the automatic side would change.
export function nextBoundary(now, settings) {
  const candidates = [];
  for (let offset = 0; offset < 8; offset += 1) {
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    if (!settings.workDays.includes(base.getDay())) continue;
    for (const hhmm of [settings.workStart, settings.workEnd]) {
      const t = new Date(base.getTime() + minutesOf(hhmm) * 60000);
      if (t > now) candidates.push(t);
    }
  }
  candidates.sort((a, b) => a - b);
  return candidates[0] || new Date(now.getTime() + 12 * 3600000);
}

// ---------- what kind of task is this ----------

const WAITING_PATTERNS = [/^check for .*repl/i, /nudge if (nothing|no)/i, /^waiting (on|for) /i];

export function looksLikeWaiting(content) {
  return WAITING_PATTERNS.some((re) => re.test(content));
}

export function waitingWho(content) {
  let m = content.match(/check for (.+?)(?:'s|’s) (?:reply|response|answer)/i);
  if (m) return m[1];
  m = content.match(/waiting (?:on|for) (.+?)(?: to | about |[:,.(]|$)/i);
  if (m) return m[1];
  return null;
}

export function waitingSince(content, addedAt) {
  const m = content.match(/\b(?:messaged|emailed|texted|asked|sent|called)\s+((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d{1,2})/i);
  if (m) return m[1];
  if (addedAt) return shortDate(dayString(new Date(addedAt)));
  return null;
}

// Passed to somebody with "Pass it to someone": one line in the notes says to whom and when, so that every device, the
// lists here and whoever reads the sheet can tell who it waits on. The last such line is the one that counts. A task that
// is set to waiting later without a name gets a line that says that, or the name from before would still stand for it.
const PASSED = /^(?:Passed to (.+) on|Waiting on someone since) (\d{4}-\d{2}-\d{2})(?: at \d{2}:\d{2})?$/;
/** The notes without these lines. Every guess is made from this: a name must not decide which side a task is on. */
export const ownNotes = (notes) => String(notes || '').split('\n').filter((l) => !PASSED.test(l.trim())).join('\n');
const passedLines = (notes) => String(notes || '').split('\n').map((l) => l.trim()).filter((l) => PASSED.test(l));

/** Who the notes say it was passed to last, and on which day, or null. An empty name: it waits on somebody the notes do not name. */
export function passedTo(notes) {
  const last = passedLines(notes).at(-1);
  if (!last) return null;
  const [, name = '', day] = last.match(PASSED);
  return { name, day };
}

/** The line to add, or '' when the notes say it already. A line that stands further up, before another one, gets the time as well. */
export function passedLine(notes, name, now = new Date()) {
  const line = `${name ? `Passed to ${name} on` : 'Waiting on someone since'} ${dayString(now)}`;
  const said = passedLines(notes);
  if (said.at(-1) === line) return '';
  return said.includes(line) ? `${line} at ${pad(now.getHours())}:${pad(now.getMinutes())}` : line;
}

/** Who a waiting task waits on: the one it was passed to, or the one its title names, or null. */
export const waitsOn = (row) => (row.passed && row.passed.name) || waitingWho(row.content);
export const waitsSince = (row) => (row.passed ? shortDate(row.passed.day) : waitingSince(row.content, row.addedAt));

// Tasks that are really "open this Claude session and say this".
export function claudeSession(content, description = '') {
  const text = `${content}\n${description}`;
  const url = (text.match(/https:\/\/claude\.ai\/[^\s)\]]+/) || [null])[0];
  let project = null;
  let phrase = null;
  let m = text.match(/open (?:the )?([A-Z][\w& ]{1,40}?)(?: project| thread)?,? (?:and )?say ["“]([^"”]{1,80})["”]/);
  if (!m) m = text.match(/\(([A-Z][\w& ]{1,40}?) project, say ["“]([^"”]{1,80})["”]\)/);
  if (m) {
    project = m[1].trim();
    phrase = m[2].trim();
  }
  if (!url && !phrase) return null;
  return { url, project, phrase };
}

const REPLY_WORDS = /^(reply|rsvp|respond|answer|get back to|confirm with)\b/i;
const MONEY_WORDS = /\b(pay|invoice|rent|reimburse|wire|bill|refund|downgrade|cancel)\b/i;
const OUTREACH_WORDS = /^(message|text|email|call|send|tell|ask|nudge|follow up|schedule|book)\b/i;

// ---------- derive: one task from the sheet becomes one row the screens understand ----------

export function durationMinutes(duration) {
  if (!duration || !duration.amount) return 0;
  return duration.unit === 'day' ? duration.amount * 480 : duration.amount;
}

export function derive(items, today, settings = DEFAULT_SETTINGS) {
  const open = items.filter((t) => !t.checked);
  const byId = new Map(open.map((t) => [t.id, t]));

  const rows = new Map();
  for (const t of open) {
    const labels = t.labels || [];
    const due = parseDue(t.due);
    const notes = ownNotes(t.description);
    const hasArea = labels.includes(LABEL.work) || labels.includes(LABEL.personal);
    const minutes = durationMinutes(t.duration);
    const waitingTagged = labels.includes(LABEL.waiting);
    const waitingGuess = !waitingTagged && looksLikeWaiting(t.content);
    rows.set(t.id, {
      id: t.id,
      content: t.content,
      description: t.description || '',
      labels,
      parentId: t.parent_id && byId.has(t.parent_id) ? t.parent_id : null,
      day: due ? due.day : null,
      time: due ? due.time : null,
      recurring: Boolean(t.due && t.due.is_recurring),
      dueString: t.due ? t.due.string || '' : '',
      deadline: t.deadline ? t.deadline.date : null,
      minutes,
      addedAt: t.added_at || null,
      updatedAt: t.updated_at || t.added_at || null,
      area: labels.includes(LABEL.personal)
        ? 'personal'
        : labels.includes(LABEL.work)
          ? 'work'
          : guessArea(`${t.content} ${notes}`, settings.personalWords),
      areaGuessed: !hasArea,
      waiting: waitingTagged || waitingGuess,
      waitingGuessed: waitingGuess,
      passed: waitingTagged ? passedTo(t.description) : null, // who it was passed to, for as long as it waits
      thought: labels.includes(LABEL.thought),
      order: t.child_order || 0,
      deep: labels.includes(LABEL.deep) || minutes >= settings.deepMinutes,
      claude: labels.includes(LABEL.claude)
        ? claudeSession(t.content, notes) || { url: null, project: null, phrase: null }
        : claudeSession(t.content, notes),
      why: t.why || null,
      placed: t.at || null,
      step: t.step && t.step !== FIND ? t.step : '',
      stepMinutes: t.step_minutes || 0,
      finding: t.step === FIND,
      fixed: Boolean(t.fixed),
      handed: t.handed || '', // handed to Claude: 'asked', 'has', 'plan' or 'done', see move.js
      handedLink: t.handed_link || '',
      bundleName: t.bundle && t.bundle !== ALONE ? t.bundle : '',
      bundle: null,
      children: [],
      pending: Boolean(t._pending),
    });
  }

  // A subtask with no date of its own travels with its parent. Subtasks inherit
  // the parent's side unless they were tagged themselves.
  const effectiveDay = (row, depth = 0) => {
    if (row.day || !row.parentId || depth > 6) return row.day;
    return effectiveDay(rows.get(row.parentId), depth + 1);
  };

  for (const row of rows.values()) {
    const parent = row.parentId ? rows.get(row.parentId) : null;
    if (parent && row.areaGuessed) {
      row.area = parent.area;
    }
    row.ridesWithParent = Boolean(parent && !row.day);
    row.effectiveDay = effectiveDay(row);
    if (parent) parent.children.push(row.id);
  }
  // Steps show in the order they were written.
  for (const row of rows.values()) {
    if (row.children.length > 1) row.children.sort((a, b) => rows.get(a).order - rows.get(b).order);
  }

  // A bundle is there once two open tasks carry its name. A step travels with its task, and a thought is not work yet.
  const bundles = new Map();
  for (const row of rows.values()) {
    if (!row.bundleName || row.parentId || row.thought) continue;
    const key = row.bundleName.toLowerCase();
    if (!bundles.has(key)) bundles.set(key, { key, name: row.bundleName, size: 0 });
    row.bundle = bundles.get(key);
    row.bundle.size += 1;
  }
  for (const row of rows.values()) if (row.bundle && row.bundle.size < 2) row.bundle = null;

  for (const row of rows.values()) {
    row.bucket = bucketOf(row, rows, today);
    // Only a day of their own can be carried. One the app picked is no promise: it says from when, not by when.
    // While a task waits on someone its day is the day to check, whoever chose it: that is never carried either.
    // Nor is a thought, whose day is the day to look at it again.
    row.rolled = row.day && row.day < today && ownDay(row) && row.bucket !== 'waiting' && !row.thought ? diffDays(today, row.day) : 0;
    // For the order too: a day the app picked that has passed counts as today, so it cannot put a task ahead.
    row.rankDay = row.day && row.day < today && !ownDay(row) ? today : row.day;
    place(row, rows, today);
    row.reason = reasonFor(row, today);
  }
  return rows;
}

// Every open task lands in exactly one of these four places.
export const BUCKETS = ['unclear', 'waiting', 'now', 'ahead'];

function bucketOf(row, rows, today) {
  if (!row.effectiveDay) return 'unclear';
  if (row.ridesWithParent) {
    let parent = rows.get(row.parentId);
    let guard = 0;
    while (parent && parent.ridesWithParent && guard < 6) {
      parent = rows.get(parent.parentId);
      guard += 1;
    }
    if (parent && parent.waiting) return 'waiting';
  } else if (row.waiting) {
    return 'waiting';
  }
  return row.effectiveDay <= today ? 'now' : 'ahead';
}

// ---------- ranking, with the reason shown to the user ----------

/** Whether the day on a task is the person's own: one they chose, a time, or a repeat. Any other day the app picked. */
export const ownDay = (row) => Boolean(row.fixed || row.time || row.recurring);

/**
 * A task's day in words. A day the app picked that has passed says nothing about when: "any time".
 * With `kind`, for a list that mixes every sort of task: a waiting task's day is the day to check, and a thought's
 * the day it comes back. Neither is ever late.
 */
export function dayWords(row, today, { kind = false } = {}) {
  if (kind && row.day && row.bucket === 'waiting') return row.day <= today ? 'check today' : `check ${relativeDay(row.day, today)}`;
  if (kind && row.day && row.thought) return row.day <= today ? 'to look at again' : `back ${relativeDay(row.day, today)}`;
  return row.day && row.day < today && !ownDay(row) ? 'any time' : relativeDay(row.day, today);
}

/** What a task's day means for it now, as one line of its own. The Ledger shows it under tasks of every sort. */
export function dayMeaning(row, today) {
  if (!row.day) return 'No date';
  const when = relativeDay(row.day, today);
  if (row.bucket === 'waiting') return row.day <= today ? 'Check today' : `Check ${when}`;
  if (row.thought) return row.day <= today ? 'A thought to look at again' : `A thought, back ${when}`;
  if (row.rolled > 0) return `Carried from ${when}`;
  // On its day a task reads as it does on Now: "Due" is kept for a day of their own.
  if (row.day <= today) return row.day === today && ownDay(row) ? 'Due today' : 'Any time';
  return `Comes up ${when}`;
}

/**
 * The step inside a task that comes next, or null: the innermost one, so that nothing is finished along with it
 * that was never seen. A step with a day of its own waits for that day.
 */
export function stepIn(row, rows, depth = 0) {
  for (const id of row.children) {
    const kid = rows.get(id);
    if (!kid.ridesWithParent) continue;
    if (!kid.children.length || depth > 8) return kid;
    const deeper = stepIn(kid, rows, depth + 1);
    if (deeper) return deeper;
  }
  return null;
}

// Works out where the task sits today and how much it is worth doing now. See space.js.
function place(row, rows, today) {
  row.point = pointOf(row.placed, {
    area: row.area,
    thought: row.thought,
    deep: row.deep,
    steps: row.children.length > 0,
    reply: REPLY_WORDS.test(row.content),
    money: MONEY_WORDS.test(row.content),
    message: OUTREACH_WORDS.test(row.content),
    deadline: Boolean(row.deadline),
  });
  const on = row.placed && row.placed.on;
  const deadline = row.deadline ? diffDays(row.deadline, today) : null;
  row.urgent = Math.round(urgentNow(row.point, { since: on ? diffDays(today, on) : 0, deadline, timed: row.day === today && Boolean(row.time), carried: row.rolled }));
  const first = stepIn(row, rows);
  Object.assign(row, tideOf(row.point, {
    urgent: row.urgent,
    minutes: row.minutes || row.children.reduce((sum, id) => sum + rows.get(id).minutes, 0),
    step: Boolean(first || row.step),
    stepMinutes: first ? first.minutes : row.stepMinutes,
    lastDay: deadline !== null && deadline <= 0,
  }));
  row.both = onBothSides(row.point);
}

/** The line under a task: what Claude wrote, or else the plainest thing that is true about it. */
export function reasonFor(row, today) {
  if (row.why) return row.why;
  const reasons = [];
  const add = (weight, text) => reasons.push({ weight, text });

  if (row.deadline) {
    const d = diffDays(row.deadline, today);
    if (d < 0) add(950, `Hard deadline passed ${relativeDay(row.deadline, today)}`);
    else if (d === 0) add(900, 'Hard deadline is today');
    else if (d <= 2) add(600, `Hard deadline ${relativeDay(row.deadline, today)}`);
    else if (d <= 7) add(200, `Hard deadline ${shortDate(row.deadline)}`);
  }

  if (row.day === today && row.time) add(120, `Set for ${row.time} today`);

  if (row.rolled >= 3) add(Math.min(row.rolled, 10) * 25, `Carried ${row.rolled} days. Do it, move it or drop it.`);
  else if (row.rolled > 0) add(row.rolled * 25, `Carried from ${relativeDay(row.day, today)}`);

  if (REPLY_WORDS.test(row.content)) add(180, 'Someone is waiting on you');
  else if (MONEY_WORDS.test(row.content)) add(160, 'Money or a renewal with a real date');
  else if (OUTREACH_WORDS.test(row.content)) add(60, 'One message moves this forward');

  if (row.minutes && row.minutes <= 15) add(30, `Quick: ${formatMinutes(row.minutes)}`);

  reasons.sort((a, b) => b.weight - a.weight);
  if (reasons[0]) return reasons[0].text;
  // A day the app picked says from when, not by when: once it has come the task can be done any time.
  // "Due" is kept for a day of their own. A hard deadline still speaks.
  if (row.day && !ownDay(row)) {
    if (row.day > today) return `Comes up ${relativeDay(row.day, today)}`;
    return row.deadline ? `Hard deadline ${shortDate(row.deadline)}` : 'Any time';
  }
  return row.day === today ? 'Due today' : row.day ? `Due ${relativeDay(row.day, today)}` : 'No date yet';
}

export function byRank(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  const da = a.rankDay || a.day || '9999';
  const db = b.rankDay || b.day || '9999';
  if (da !== db) return da.localeCompare(db);
  if ((a.time || '') !== (b.time || '')) return (a.time || '99').localeCompare(b.time || '99');
  return String(a.addedAt || '').localeCompare(String(b.addedAt || ''));
}

// ---------- the lists each screen shows ----------

// Something that truly belongs to both sides shows on both.
export const inMode = (row, mode) => mode === 'all' || row.area === mode || row.both;
const shown = (row) => !row.ridesWithParent;

// A thought kept for later is never ranked against tasks, so it cannot take a place among them.
const isThought = (row) => row.thought && (row.bucket === 'now' || row.bucket === 'ahead');

/**
 * Tasks of one bundle show as one thing: the first of them stands in the list and holds the others in `more`.
 * Something that is about to be lost is never tucked away. It stands in the list by itself.
 */
export function fold(list) {
  const leads = new Map();
  const out = [];
  for (const row of list) {
    const lead = row.bundle && leads.get(row.bundle.key);
    if (lead && row.risk < AT_RISK) lead.more.push(row);
    else if (lead || !row.bundle) out.push(row);
    else {
      const copy = { ...row, more: [] };
      leads.set(row.bundle.key, copy);
      out.push(copy);
    }
  }
  return out;
}
/** The same tasks with nothing tucked away. */
export const unfold = (list) => list.flatMap((r) => [r, ...(r.more || [])]);

export function selectNow(rows, mode) {
  const all = fold([...rows.values()].filter((r) => r.bucket === 'now' && shown(r) && !isThought(r) && inMode(r, mode)).sort(byRank));
  const quick = all.filter((r) => !r.deep);
  return { top: quick.slice(0, 3), rest: quick.slice(3), deep: all.filter((r) => r.deep) };
}

export function selectWaiting(rows, mode, today) {
  return [...rows.values()]
    .filter((r) => r.bucket === 'waiting' && shown(r) && inMode(r, mode))
    .sort((a, b) => (a.day || '').localeCompare(b.day || ''))
    .map((r) => ({ ...r, nudgeDue: r.day <= today }));
}

/** Thoughts kept for later: the ones whose day has come, and the ones still resting. */
export function selectThoughts(rows, mode, today) {
  const all = [...rows.values()]
    .filter((r) => isThought(r) && shown(r) && inMode(r, mode))
    .sort((a, b) => a.day.localeCompare(b.day) || String(a.addedAt || '').localeCompare(String(b.addedAt || '')));
  return { due: all.filter((r) => r.day <= today), resting: all.filter((r) => r.day > today) };
}

export function selectDeep(rows, mode, today) {
  const all = [...rows.values()].filter((r) => r.deep && !r.thought && shown(r) && r.bucket !== 'unclear' && r.bucket !== 'waiting' && inMode(r, mode));
  const sort = (a, b) => (a.rankDay || a.day || '').localeCompare(b.rankDay || b.day || '') || byRank(a, b);
  return {
    needsBlock: all.filter((r) => r.day <= today && !(r.day === today && r.time)).sort(sort),
    blockedToday: all.filter((r) => r.day === today && r.time).sort(sort),
    later: all.filter((r) => r.day > today).sort(sort),
  };
}

export function selectAhead(rows, mode, today) {
  const all = fold([...rows.values()]
    .filter((r) => r.bucket === 'ahead' && shown(r) && !isThought(r) && inMode(r, mode))
    .sort((a, b) => a.day.localeCompare(b.day) || byRank(a, b)));
  const groups = [];
  const push = (label, row) => {
    let g = groups[groups.length - 1];
    if (!g || g.label !== label) {
      g = { label, rows: [] };
      groups.push(g);
    }
    g.rows.push(row);
  };
  for (const r of all) {
    const n = diffDays(r.day, today);
    if (n === 1) push('Tomorrow', r);
    else if (n <= 7) push('Next 7 days', r);
    else if (n <= 30) push('Next 30 days', r);
    else push('Later', r);
  }
  return groups;
}

export function selectUnclear(rows) {
  return [...rows.values()].filter((r) => r.bucket === 'unclear' && shown(r));
}

export function selectCarried(rows, mode = 'all') {
  return [...rows.values()]
    .filter((r) => r.bucket === 'now' && r.rolled > 0 && shown(r) && !isThought(r) && inMode(r, mode))
    .sort((a, b) => b.rolled - a.rolled);
}

// ---------- the ledger: proof that nothing is lost ----------

// Counts every open task in the sheet and checks that each one has a place on a screen.
// "homeless" must always be empty. If it is not, the Ledger shows those tasks by name.
export function audit(rows, today) {
  const counts = { unclear: 0, waiting: 0, now: 0, ahead: 0 };
  const perArea = { work: 0, personal: 0 };
  const homeless = [];
  const visible = new Set();

  const collect = (list) => unfold(list).forEach((r) => visible.add(r.id));
  const now = selectNow(rows, 'all');
  collect(now.top);
  collect(now.rest);
  collect(now.deep);
  collect(selectWaiting(rows, 'all', today));
  selectAhead(rows, 'all', today).forEach((g) => collect(g.rows));
  collect(selectUnclear(rows));
  const thoughts = selectThoughts(rows, 'all', today);
  collect(thoughts.due);
  collect(thoughts.resting);

  for (const r of rows.values()) {
    if (!BUCKETS.includes(r.bucket)) {
      homeless.push(r);
      continue;
    }
    counts[r.bucket] += 1;
    perArea[r.area] += 1;
    if (r.ridesWithParent) {
      // shown inside its parent, so the parent chain must end in a visible row
      let p = rows.get(r.parentId);
      let guard = 0;
      while (p && p.ridesWithParent && guard < 6) {
        p = rows.get(p.parentId);
        guard += 1;
      }
      if (!p || !visible.has(p.id)) homeless.push(r);
    } else if (!visible.has(r.id)) {
      homeless.push(r);
    }
  }

  const total = rows.size;
  const placed = total - homeless.length;
  const guessedArea = [...rows.values()].filter((r) => r.areaGuessed && !r.ridesWithParent).length;
  const oldest = [...rows.values()]
    .filter((r) => !r.ridesWithParent && !r.recurring && r.updatedAt)
    .sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)))
    .slice(0, 5);
  return { total, placed, counts, perArea, homeless, guessedArea, oldest, ok: homeless.length === 0 };
}

// ---------- the status line at the top ----------

// Trouble comes first, so "all in place" is only ever said after a sync that worked.
// state: 'auth', 'offline' or 'error' when the last sync ended that way, otherwise anything else.
export function pillFor({ state = 'ok', outbox = 0, homeless = 0, total = 0, counting = false, loaded = true } = {}) {
  const n = (count) => `${count} ${count === 1 ? 'change' : 'changes'}`;
  // Before the first list has ever arrived there is no saved copy to speak of.
  const copy = loaded ? 'Showing your saved copy.' : 'Nothing loaded yet.';
  if (state === 'auth') return { tone: 'warn', text: 'GitHub token stopped working' };
  if (state === 'error') return { tone: 'warn', text: outbox ? `Sync problem. ${n(outbox)} saved here.` : `Sync problem. ${copy}` };
  if (state === 'offline') return { tone: 'plain', text: `Offline. ${outbox ? `${n(outbox)} saved here.` : copy}` };
  if (homeless) return { tone: 'warn', text: `${homeless} without a place` };
  if (counting) return { tone: 'plain', text: 'Counting your tasks', still: true };
  return { tone: 'ok', text: `All ${total} in place` };
}

// ---------- re-entry after time away ----------

export function reentry(rows, lastOpenIso, today, now = new Date()) {
  if (!lastOpenIso) return null;
  const hoursAway = (now - new Date(lastOpenIso)) / 3600000;
  if (hoursAway < 36) return null;
  const all = [...rows.values()].filter((r) => !r.ridesWithParent);
  const added = all.filter((r) => r.addedAt && r.addedAt > lastOpenIso);
  const carried = all.filter((r) => r.bucket === 'now' && r.rolled > 0 && !r.thought);
  const deadlines = all
    .filter((r) => r.deadline && diffDays(r.deadline, today) >= 0 && diffDays(r.deadline, today) <= 7)
    .sort((a, b) => a.deadline.localeCompare(b.deadline));
  const nudges = all.filter((r) => r.bucket === 'waiting' && r.day <= today);
  return { daysAway: Math.max(1, Math.round(hoursAway / 24)), added, carried, deadlines, nudges };
}

// ---------- capture: read a typed line into a task ----------

// "call the bank tomorrow #p" -> personal, tomorrow. Plain text otherwise.
export function parseCapture(text, today, fallbackArea) {
  let content = text.trim().replace(/\s+/g, ' ');
  let area = null;
  let day = today;
  let named = false; // whether they typed the day themselves, today included
  let m = content.match(/\s[#@](w|work|p|personal)$/i);
  if (m) {
    area = m[1].toLowerCase().startsWith('w') ? 'work' : 'personal';
    content = content.slice(0, m.index).trim();
  }
  m = content.match(/\s(today|tomorrow|tmrw|next week)$/i);
  if (m) {
    const word = m[1].toLowerCase();
    day = word === 'today' ? today : word === 'next week' ? addDays(today, 7) : addDays(today, 1);
    named = true;
    content = content.slice(0, m.index).trim();
  }
  if (!area) {
    const m2 = content.match(/\s[#@](w|work|p|personal)$/i);
    if (m2) {
      area = m2[1].toLowerCase().startsWith('w') ? 'work' : 'personal';
      content = content.slice(0, m2.index).trim();
    }
  }
  return { content, area: area || fallbackArea, day, named };
}
