// The card on Now: one thing to do, with its first step. This decides which one.
// It takes the order the lists have (Tideline, see space.js) and adds what an order alone cannot know: what
// was just put aside, what has a time of its own, and what the last few cards were.
// No DOM and no network here, so every rule can be tested on its own.

import { diffDays, inMode, stepIn, byRank } from './core.js';
import { AT_RISK } from './space.js';
import { withClaude } from './move.js';

export const LOOK_AHEAD = 7; // days: how far before its day a task may be offered
export const QUICK_RUN = 3; // after this many quick ones, one that needs real focus
const REST_HOURS = 3; // how long "Not now" puts a card aside
const WHY_AT = 1; // "Not now" was said this often to one step before: the 2nd time, and only then, it asks what is in the way
const SKIPS_DAYS = 21; // a count that nothing was added to for so long is forgotten, and starts anew
const EARLY = 15; // minutes before its time a task with a time comes up
const LATE = 60; // minutes after it that it still goes before everything else

const needsFocus = (row) => row.deep || row.point.focus >= 60 || row.minutes >= 90;
// By its name, so that the last one left of a bundle still counts as part of it.
const bundleOf = (row) => (row.bundleName ? row.bundleName.toLowerCase() : row.id);

/**
 * What the card shows of a task: the words in big letters, and which task a tap on Done finishes.
 * @param {string[]} [begun] repeating tasks whose first step was already done today
 */
export function faceOf(row, rows, begun = []) {
  const inside = stepIn(row, rows);
  if (inside) return { text: inside.content, of: row.content, id: inside.id, minutes: inside.minutes, part: false };
  const up = row.parentId ? rows.get(row.parentId) : null;
  if (!row.step || row.step === row.content || begun.includes(row.id)) return { text: row.content, of: up ? up.content : '', id: row.id, minutes: row.minutes, part: false };
  // The big words are only how it begins, so Done has to ask whether the rest is done too. Only when the step is
  // known to be most of the job does it go without asking.
  const most = row.minutes > 0 && row.stepMinutes > 0 && row.minutes <= 2 * row.stepMinutes;
  return { text: row.step, of: row.content, id: row.id, minutes: row.stepMinutes, part: !most };
}

/** The same, with a step that was made smaller today in its place. Done then finishes only that little bit. */
export function shownFace(row, rows, memory) {
  const face = faceOf(row, rows, memory.begun);
  const tiny = memory.tiny && memory.tiny[face.id];
  // Made from words that have changed since: then it is about something else.
  if (!tiny || tiny.of !== face.text) return face;
  if (!tiny.text) return { ...face, did: tiny.did };
  return { ...face, did: tiny.did, text: tiny.text, of: face.of || face.text, whole: face.text, minutes: 2, part: true, times: tiny.times };
}

function mayShow(row, rows, { mode, today, at, rest, now }) {
  if (row.thought || row.ridesWithParent || !inMode(row, mode)) return false;
  if (rest[row.id] && rest[row.id] > now.toISOString()) return false;
  // Handed to Claude and not back yet: there is nothing for them to do on it. With a plan it is their turn again.
  if (withClaude(row, now)) return false;
  const inside = stepIn(row, rows);
  if (inside && withClaude(inside, now)) return false; // the step it is on was handed over by itself
  // Every step inside it waits for a day of its own: there is nothing to do on the task itself yet.
  if (row.children.length && !inside) return false;
  if (row.bucket === 'now') return !(row.time && row.day === today && minutesOf(row.time) > at + EARLY);
  if (row.bucket !== 'ahead') return false;
  // A day the person chose, a time or a repeat means that day and not before.
  if (row.fixed || row.time || row.recurring) return false;
  return diffDays(row.day, today) <= LOOK_AHEAD || row.risk >= AT_RISK;
}

const minutesOf = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/**
 * The one thing to show, or null.
 * @param {Map} rows rows from derive()
 * @param {object} o
 * @param {string} o.mode 'work', 'personal' or 'all'
 * @param {object} o.memory see freshMemory()
 * @param {string|null} [o.held] the task on the card right now. It stays, unless something is about to be lost
 * @returns {{row: object, focus: boolean}|null} focus: offered because of the quick ones before it
 */
export function pickCard(rows, { mode, today, now = new Date(), memory, held = null }) {
  const at = now.getHours() * 60 + now.getMinutes();
  const list = [...rows.values()].filter((r) => mayShow(r, rows, { mode, today, at, rest: memory.rest, now })).sort(byRank);
  if (!list.length) return null;

  const due = list.find((r) => r.day === today && r.time && at <= minutesOf(r.time) + LATE);
  if (due) return { row: due, focus: false };
  const risky = list[0].risk >= AT_RISK;
  const kept = held && list.find((r) => r.id === held.id);
  if (kept && (!risky || kept.risk >= AT_RISK)) return { row: kept, focus: held.focus };

  if (memory.run >= QUICK_RUN && !list.some((r) => r.risk >= AT_RISK)) {
    const deep = list.filter(needsFocus).sort((a, b) => b.worth - a.worth)[0];
    if (deep) return { row: deep, focus: true };
  }
  // Two in a row from one bundle, then something else, so that one big thing does not take the whole day.
  const [a, b] = memory.last;
  const others = a && a === b ? list.filter((r) => bundleOf(r) !== a || r.risk >= AT_RISK) : list;
  return { row: others[0] || list[0], focus: false };
}

// ---------- what the card remembers, on this device ----------
// For the day, but for two things: a rest that began before midnight goes on, and how often "Not now" was said
// to a step is kept for three weeks.

/**
 * run: quick ones finished in a row. last: the bundles of the last two cards. rest: put aside until when. begun: see faceOf().
 * tiny: steps made smaller today, { task id: { text, of, times, did } }. did: the small ones finished since this morning.
 *   Tomorrow the step is back as it was.
 * skips: how often "Not now" was said to the step of a task, { task id: { n, day, step } }. step: the words of
 *   that step, see stepOf(). Kept over the days, see asksWhy().
 */
export function freshMemory(saved, today, now = new Date()) {
  const m = saved && typeof saved === 'object' ? saved : {};
  const rest = Object.fromEntries(Object.entries(m.rest || {}).filter(([, until]) => until > now.toISOString()));
  const counted = m.skips && typeof m.skips === 'object' ? Object.entries(m.skips) : [];
  const skips = Object.fromEntries(counted.filter(([, s]) => s && s.n > 0 && typeof s.day === 'string' && diffDays(today, s.day) <= SKIPS_DAYS));
  return m.day === today ? { day: today, run: m.run || 0, last: m.last || [], begun: m.begun || [], rest, tiny: m.tiny || {}, skips } : { day: today, run: 0, last: [], begun: [], rest, tiny: {}, skips };
}
const seen = (memory, row) => [...memory.last, bundleOf(row)].slice(-2);

/** A task or a step was finished. top: the task itself, when a step inside it was. */
export function afterDone(memory, row, top = row) {
  return { ...withoutSkips(withoutSkips(memory, row.id), top.id), run: needsFocus(row) ? 0 : memory.run + 1, last: seen(memory, top) };
}
/** A smaller step in place of the one that was too big. face: what is on the card now. last: it does not get smaller than this. */
export function withTiny(memory, face, text, last = false) {
  return { ...memory, tiny: { ...memory.tiny, [face.id]: { text, of: face.whole || face.text, times: last ? 99 : (face.times || 0) + 1, did: face.did || [] } } };
}
/** The smaller step was done. The real one is back, and when it is made smaller again the next bit follows on from this one. */
export function withoutTiny(memory, id) {
  const { text, of, did = [] } = memory.tiny[id];
  return { ...memory, tiny: { ...memory.tiny, [id]: { text: '', of, times: 0, did: [...did, text] } } };
}

/**
 * The words of the step a face shows, as they stand on the list. A smaller one made of it for today is still that
 * step: what is counted for the step goes on. Words that were rewritten are another step.
 */
export const stepOf = (face) => face.whole || face.text;

/**
 * "Not now": it rests, and nothing else about it changes. With a time today it is back when it starts, at the latest.
 * step: the words of the step it was said to, see stepOf()
 */
export function afterRest(memory, { row, focus, step = '' }, now = new Date()) {
  const later = new Date(now.getTime() + REST_HOURS * 3600000);
  const start = new Date(now);
  if (row.time && row.day === memory.day) start.setHours(0, minutesOf(row.time), 0, 0);
  const until = (start > now && start < later ? start : later).toISOString();
  return { ...skipped(memory, row.id, step), run: focus ? 0 : memory.run, last: seen(memory, row), rest: { ...memory.rest, [row.id]: until } };
}
/** One more "Not now" to this step of the task, wherever it was said: on the card on Now or on the page of the one step. */
export function skipped(memory, id, step = '') {
  const was = memory.skips[id];
  // Said to other words before: that was another step, and this one starts at one.
  const n = was && (was.step || '') === step ? was.n : 0;
  return { ...memory, skips: { ...memory.skips, [id]: { n: n + 1, day: memory.day, step } } };
}

/**
 * Whether this "Not now" should ask what is in the way, on top of resting the task once more. One "Not now" is only a
 * moment that did not fit. The same step turned down again is something the list should know about: it may be
 * waiting on someone, set for the wrong day, too big, unclear, or not needed. It asks that once: the count goes on past
 * it, so no later "Not now" to the same step asks again. It can ask anew only after the count has started over:
 * something was done about the task (see withoutSkips), the step was rewritten, or three weeks passed without a
 * "Not now" to it.
 */
export function asksWhy(memory, id, step = '') {
  const said = memory.skips[id];
  return Boolean(said) && (said.step || '') === step && said.n === WHY_AT;
}
/** Something was done about the task, so its count starts again. */
export function withoutSkips(memory, id) {
  if (!memory.skips[id]) return memory;
  const { [id]: gone, ...skips } = memory.skips;
  return { ...memory, skips };
}
