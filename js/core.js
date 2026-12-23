// Pure logic: dates, sorting tasks into places, ranking, and the ledger audit.
// No DOM and no network here, so every rule can be tested on its own.

export const LABEL = {
  work: 'work',
  personal: 'personal',
  waiting: 'waiting',
  deep: 'deep',
  claude: 'claude',
  dropped: 'dropped',
  thought: 'thought', // kept for later: not a task yet, looked at again on its date
  memory: 'lam-gi-memory', // the one Todoist task whose comments hold what the app has learned
};

// Urgent or not, important or not. The four answers are Todoist's four priorities, so the
// Todoist apps and any other Claude session read the same marks. (In the API, p1 is 4 and p4 is 1.)
export const priorityFor = (urgency, impact) => (impact === 'high' ? (urgency === 'high' ? 4 : 3) : urgency === 'high' ? 2 : 1);
export const PLACE = { 4: 'Do first', 3: 'Plan it in', 2: 'Quick, then gone', 1: 'Out of the way' };

export const isMemory = (item) => (item.labels || []).includes(LABEL.memory);

/** What the app has learned about the person, oldest first. Each one is a comment on the memory task. */
export function lessonsFrom(notes) {
  const seen = new Set();
  const out = [];
  for (const n of [...(notes || [])].sort((a, b) => String(a.posted_at).localeCompare(String(b.posted_at)))) {
    const m = String(n.content || '').match(/^\s*learned:\s*([\s\S]+)/i);
    const text = m && !n.is_deleted ? m[1].trim() : '';
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push({ id: n.id, text });
  }
  return out;
}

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

// Todoist sends a date ("2026-12-22"), a floating time ("2026-12-22T09:00:00")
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

// The due value to send to Todoist for a day and an optional time. A repeating task keeps its rule.
export function dueFor(item, day, time = null) {
  const date = time ? `${day}T${time}:00` : day;
  if (item && item.due && item.due.is_recurring) {
    return { date, string: item.due.string, is_recurring: true, lang: item.due.lang || 'en' };
  }
  return { date };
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

// ---------- derive: one flat task from Todoist becomes one row the app understands ----------

export function durationMinutes(duration) {
  if (!duration || !duration.amount) return 0;
  return duration.unit === 'day' ? duration.amount * 480 : duration.amount;
}

export function derive(items, notes, today, settings = DEFAULT_SETTINGS) {
  const open = items.filter((t) => !t.checked && !t.is_deleted && !isMemory(t));
  const byId = new Map(open.map((t) => [t.id, t]));

  const whyByTask = new Map();
  const sortedNotes = [...(notes || [])]
    .filter((n) => !n.is_deleted && n.item_id)
    .sort((a, b) => String(a.posted_at).localeCompare(String(b.posted_at)));
  for (const n of sortedNotes) {
    const m = String(n.content || '').match(/^\s*why now:\s*(.+)/i);
    if (m) whyByTask.set(n.item_id, m[1].trim());
  }

  const rows = new Map();
  for (const t of open) {
    const labels = t.labels || [];
    const due = parseDue(t.due);
    const text = `${t.content} ${t.description || ''}`;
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
      priority: t.priority || 1,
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
          : guessArea(text, settings.personalWords),
      areaGuessed: !hasArea,
      waiting: waitingTagged || waitingGuess,
      waitingGuessed: waitingGuess,
      thought: labels.includes(LABEL.thought),
      order: t.child_order || 0,
      deep: labels.includes(LABEL.deep) || minutes >= settings.deepMinutes,
      claude: labels.includes(LABEL.claude)
        ? claudeSession(t.content, t.description) || { url: null, project: null, phrase: null }
        : claudeSession(t.content, t.description),
      why: whyByTask.get(t.id) || null,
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

  for (const row of rows.values()) {
    row.rolled = row.day && row.day < today ? diffDays(today, row.day) : 0;
    row.bucket = bucketOf(row, rows, today);
    const ranked = rank(row, today);
    row.score = ranked.score;
    row.reason = ranked.reason;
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

export function rank(row, today) {
  const reasons = [];
  const add = (weight, text) => reasons.push({ weight, text });

  if (row.priority === 4) add(1000, 'Marked as a top priority');
  else if (row.priority === 3) add(400, 'Marked as important');
  else if (row.priority === 2) add(150, 'Marked as worth doing soon');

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
  const score = reasons.reduce((sum, r) => sum + r.weight, 0);
  const fallback = row.day === today ? 'Due today' : row.day ? `Due ${relativeDay(row.day, today)}` : 'No date yet';
  return { score, reason: row.why || (reasons[0] ? reasons[0].text : fallback) };
}

export function byRank(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  if ((a.day || '') !== (b.day || '')) return (a.day || '9999').localeCompare(b.day || '9999');
  if ((a.time || '') !== (b.time || '')) return (a.time || '99').localeCompare(b.time || '99');
  return String(a.addedAt || '').localeCompare(String(b.addedAt || ''));
}

// ---------- the lists each screen shows ----------

const inMode = (row, mode) => mode === 'all' || row.area === mode;
const shown = (row) => !row.ridesWithParent;

// A thought kept for later is never ranked against tasks, so it cannot take a place among them.
const isThought = (row) => row.thought && (row.bucket === 'now' || row.bucket === 'ahead');

export function selectNow(rows, mode) {
  const all = [...rows.values()].filter((r) => r.bucket === 'now' && shown(r) && !isThought(r) && inMode(r, mode));
  const quick = all.filter((r) => !r.deep).sort(byRank);
  const deep = all.filter((r) => r.deep).sort(byRank);
  return { top: quick.slice(0, 3), rest: quick.slice(3), deep };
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
  const sort = (a, b) => (a.day || '').localeCompare(b.day || '') || byRank(a, b);
  return {
    needsBlock: all.filter((r) => r.day <= today && !(r.day === today && r.time)).sort(sort),
    blockedToday: all.filter((r) => r.day === today && r.time).sort(sort),
    later: all.filter((r) => r.day > today).sort(sort),
  };
}

export function selectAhead(rows, mode, today) {
  const all = [...rows.values()]
    .filter((r) => r.bucket === 'ahead' && shown(r) && !isThought(r) && inMode(r, mode))
    .sort((a, b) => a.day.localeCompare(b.day) || byRank(a, b));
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

// Counts every open task Todoist holds and checks that each one has a place on a screen.
// "homeless" must always be empty. If it is not, the Ledger shows those tasks by name.
export function audit(rows, today) {
  const counts = { unclear: 0, waiting: 0, now: 0, ahead: 0 };
  const perArea = { work: 0, personal: 0 };
  const homeless = [];
  const visible = new Set();

  const collect = (list) => list.forEach((r) => visible.add(r.id));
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

// Trouble comes first, so "all in place" is only ever said after a sync with Todoist that worked.
// state: 'auth', 'offline' or 'error' when the last sync ended that way, otherwise anything else.
export function pillFor({ state = 'ok', failed = 0, outbox = 0, homeless = 0, total = 0, counting = false, loaded = true } = {}) {
  const n = (count) => `${count} ${count === 1 ? 'change' : 'changes'}`;
  // Before the first list has ever arrived there is no saved copy to speak of.
  const copy = loaded ? 'Showing your saved copy.' : 'Nothing loaded yet.';
  if (state === 'auth') return { tone: 'warn', text: 'Todoist key stopped working' };
  if (state === 'error') return { tone: 'warn', text: outbox ? `Sync problem. ${n(outbox)} saved here.` : `Sync problem. ${copy}` };
  if (failed) return { tone: 'warn', text: `${n(failed)} refused` };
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
  let m = content.match(/\s[#@](w|work|p|personal)$/i);
  if (m) {
    area = m[1].toLowerCase().startsWith('w') ? 'work' : 'personal';
    content = content.slice(0, m.index).trim();
  }
  m = content.match(/\s(today|tomorrow|tmrw|next week)$/i);
  if (m) {
    const word = m[1].toLowerCase();
    day = word === 'today' ? today : word === 'next week' ? addDays(today, 7) : addDays(today, 1);
    content = content.slice(0, m.index).trim();
  }
  if (!area) {
    const m2 = content.match(/\s[#@](w|work|p|personal)$/i);
    if (m2) {
      area = m2[1].toLowerCase().startsWith('w') ? 'work' : 'personal';
      content = content.slice(0, m2.index).trim();
    }
  }
  return { content, area: area || fallbackArea, day };
}
