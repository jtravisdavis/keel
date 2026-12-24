// When does a repeating task come back? Rules are written the way people say them:
// "every day", "every 2 weeks", "every 15th", "every May 1", "every month on the last friday".
// No DOM and no network here, so every rule can be tested on its own.

import { dayString, parseDay, addDays } from './core.js';

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const COUNT = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, other: 2, last: -1 };
const NUMBERS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const DAY = '(?:sun|mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?)(?:days?)?';
const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const NTH = '(?:\\d{1,2}(?:st|nd|rd|th)?)';

const dayIndex = (w) => DAYS.indexOf(w.slice(0, 3));
const monthIndex = (w) => MONTHS.indexOf(w.slice(0, 3));
const whole = (re) => new RegExp(`^${re}$`);
const list = (s) => s.split(/\s*(?:,|\band\b|&)\s*/).filter(Boolean);
const monthDay = (n) => n >= 1 && n <= 31;

/**
 * Read a rule. Returns null when the words are not understood, never a guess.
 * kinds: every n days/weeks/months/years, named weekdays, days of the month, a weekday of the month, days of the year.
 */
export function parseRepeat(text) {
  let s = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!s) return null;
  // A rule with an end is not the same rule without it.
  if (/\b(until|ending|for \d+|except)\b/.test(s)) return null;
  s = s.replace(/\s*\b(starting|start|beginning|from)\b.*$/, '');
  // The time of day is kept with the date, not with the rule: "at 9", "@ 9am", "9:00", "9 am".
  s = s.replace(/\s+(?:(?:at |@ ?)\d{1,2}(?::\d\d)?(?: ?[ap]m)?|\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m))$/, '').trim();
  s = s.replace(new RegExp(`\\b(${NUMBERS.join('|')})\\b`, 'g'), (w) => NUMBERS.indexOf(w) + 1);
  const fromDone = /^(every ?!|after\b)/.test(s);
  s = s.replace(/^(every ?!|every|each|after)\s*/, '').trim();
  s = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year', annually: 'year', quarterly: 'quarter', morning: 'day', evening: 'day', night: 'day', afternoon: 'day' }[s] || s;
  s = s.replace(/ (morning|afternoon|evening|night)$/, '');
  s = s.replace(/\bof (the|each|every) month$/, '').replace(/\bthe\b/g, '').replace(/\s+/g, ' ').trim();
  const rule = (r) => ({ ...r, fromDone });

  let m = s.match(whole('(?:(\\d+|other|second|third|fourth) )?(day|week|month|quarter|year)s?(?: on (.+))?'));
  if (m) {
    const n = m[1] ? COUNT[m[1]] || Number(m[1]) : 1;
    if (!n || n > 400) return null;
    const unit = m[2] === 'quarter' ? 'month' : m[2];
    const step = m[2] === 'quarter' ? n * 3 : n;
    if (!m[3]) return rule({ kind: 'step', unit, n: step });
    if (unit === 'day') return null;
    const on = parseRepeat(`every ${m[3]}`);
    if (!on) return null;
    if (unit === 'week' && on.kind === 'weekdays') return rule({ ...on, n: step });
    if (unit === 'month' && (on.kind === 'monthdays' || on.kind === 'nthday')) return rule({ ...on, n: step });
    if (unit === 'year' && on.kind === 'yeardays' && step === 1) return rule(on);
    return null;
  }
  if (/^(weekday|workday|work day|business day)s?$/.test(s)) return rule({ kind: 'weekdays', days: [1, 2, 3, 4, 5], n: 1 });
  if (/^weekends?$/.test(s)) return rule({ kind: 'weekdays', days: [6], n: 1 });

  m = s.match(whole(`other (${DAY})`));
  if (m) return rule({ kind: 'weekdays', days: [dayIndex(m[1])], n: 2 });
  m = s.match(whole(`(${NTH}|first|second|third|fourth|last) (${DAY})(?: of month)?`));
  if (m) {
    const nth = COUNT[m[1]] || parseInt(m[1], 10);
    return nth === -1 || (nth >= 1 && nth <= 4) ? rule({ kind: 'nthday', nth, day: dayIndex(m[2]), n: 1 }) : null;
  }
  if (/^last( day)?$/.test(s)) return rule({ kind: 'monthdays', days: [31], n: 1 });

  const parts = list(s);
  if (!parts.length) return null;
  if (parts.every((p) => whole(DAY).test(p))) return rule({ kind: 'weekdays', days: [...new Set(parts.map(dayIndex))].sort(), n: 1 });
  if (parts.every((p) => whole(NTH).test(p))) {
    const days = parts.map((p) => parseInt(p, 10));
    return days.every(monthDay) ? rule({ kind: 'monthdays', days: [...new Set(days)].sort((a, b) => a - b), n: 1 }) : null;
  }
  const dates = parts.map((p) => {
    const a = p.match(whole(`(${MONTH}) (${NTH})`));
    const b = p.match(whole(`(${NTH}) (?:of )?(${MONTH})`));
    const d = a ? { month: monthIndex(a[1]), day: parseInt(a[2], 10) } : b ? { month: monthIndex(b[2]), day: parseInt(b[1], 10) } : null;
    return d && monthDay(d.day) ? d : null;
  });
  return dates.every(Boolean) ? rule({ kind: 'yeardays', dates }) : null;
}

const lastOf = (y, m) => new Date(y, m + 1, 0).getDate();
const onDay = (y, m, d) => dayString(new Date(y, m, Math.min(d, lastOf(y, m))));

function addMonths(day, n) {
  const d = parseDay(day);
  const m = d.getMonth() + n;
  const y = d.getFullYear() + Math.floor(m / 12);
  return onDay(y, ((m % 12) + 12) % 12, d.getDate());
}

/**
 * The next day a rule falls on: always after `day` (where the task stands now) and after `today`,
 * so a task finished late does not come back in the past and one finished early does not come back twice.
 * Null when the rule is not understood.
 */
export function nextRepeat(text, day, today) {
  const r = parseRepeat(text);
  if (!r) return null;
  const at = r.fromDone || !day ? today : day;
  const after = at > today ? at : today;

  if (r.kind === 'step') {
    if (r.unit === 'day' || r.unit === 'week') {
      const size = r.n * (r.unit === 'week' ? 7 : 1);
      let next = addDays(at, size);
      while (next <= after) next = addDays(next, size);
      return next;
    }
    const size = r.n * (r.unit === 'year' ? 12 : 1);
    // Counted from where the task stands. That a 31st stays a 31st after February is up to pinRepeat.
    for (let i = 1; ; i += 1) {
      const next = addMonths(at, size * i);
      if (next > after) return next;
    }
  }
  if (r.kind === 'weekdays') {
    let next = addDays(after, 1);
    // Every second week and so on: weeks are counted from the week the task stands in.
    const monday = (d) => addDays(d, -((parseDay(d).getDay() + 6) % 7));
    const week = (d) => Math.round((parseDay(monday(d)) - parseDay(monday(at))) / (7 * 86400000));
    while (!r.days.includes(parseDay(next).getDay()) || week(next) % r.n !== 0) next = addDays(next, 1);
    return next;
  }
  const from = parseDay(after);
  if (r.kind === 'yeardays') {
    const all = [];
    for (let y = from.getFullYear(); y <= from.getFullYear() + 1; y += 1) for (const d of r.dates) all.push(onDay(y, d.month, d.day));
    return all.filter((d) => d > after).sort()[0];
  }
  // Days of the month, or the third Friday and the like. With "every 3 months" the months are counted from this one.
  const start = parseDay(at);
  for (let i = 0; ; i += 1) {
    const y = start.getFullYear() + Math.floor((start.getMonth() + i * r.n) / 12);
    const m = (start.getMonth() + i * r.n) % 12;
    let days;
    if (r.kind === 'monthdays') days = r.days.map((d) => onDay(y, m, d));
    else {
      const first = new Date(y, m, 1).getDay();
      let d = 1 + ((r.day - first + 7) % 7) + (r.nth > 0 ? (r.nth - 1) * 7 : 21);
      if (r.nth === -1 && d + 7 <= lastOf(y, m)) d += 7;
      days = [onDay(y, m, d)];
    }
    const next = days.sort().find((d) => d > after);
    if (next) return next;
  }
}

/** Is this a rule the app can keep? Written back the way it is stored, or null. */
export function cleanRepeat(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s || !parseRepeat(s)) return null;
  return /^(every|each|after)\b/i.test(s) || /ly$/i.test(s) ? s : `every ${s}`;
}

/**
 * "Every month" on a task that stands on the 29th, 30th or 31st, or "every year" on February 29: say the day in the
 * rule itself, because after a shorter month the date alone no longer tells. Any other rule comes back as it is.
 */
export function pinRepeat(text, day) {
  const r = parseRepeat(text);
  if (!r || !day || r.kind !== 'step' || r.fromDone) return text;
  const d = parseDay(day).getDate();
  if (r.unit === 'month' && d > 28) return `every ${r.n === 1 ? 'month' : `${r.n} months`} on the ${d}${d === 31 ? 'st' : 'th'}`;
  if (r.unit === 'year' && r.n === 1 && day.endsWith('-02-29')) return 'every february 29';
  return text;
}

/** The first day a new rule falls on, today included. */
export function firstRepeat(text, today) {
  const r = parseRepeat(text);
  if (!r) return null;
  return r.kind === 'step' ? today : nextRepeat(text, null, addDays(today, -1));
}
