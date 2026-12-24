// Where a thought sits. Not in a box: at a point, on six scales from 0 to 100, so that fifty thoughts lie
// scattered like stars and no two need to be alike. Claude places a new thought by comparing it with what is
// already there. The app then works out how hard each one pulls today, and only that decides the order.
//
// The pull works like gravity. How much a thing matters is its mass, the time left until something is lost
// is its distance, and as the days pass everything with a date drifts closer without anybody touching it.
// No DOM and no network here, so every rule can be tested on its own.

export const AXES = ['urgent', 'impact', 'focus', 'act', 'work', 'weight'];

// The few places where the app has to say yes or no read it off the point.
export const THOUGHT_BELOW = 35; // on "act": less than this is a thought to keep, not something to do
export const DEEP_FROM = 65; // on "focus": from here on it needs a block of time to itself
export const WORK_FROM = 50; // on "work"
const BOTH_WITHIN = 10; // this close to the middle of "work" it belongs to both sides, and shows on both
export const BY_HAND = 95; // on "sure": the person moved it there themselves

const DRIFT_MOST = 25; // how far time alone may carry a thing that has no hard deadline
const TYPICAL = 45; // where impact is taken to be when nothing is known
const LAST_DAY = 60; // the least impact of a thing on the last day of its hard deadline
const STEP = 7; // days: the distance at which the pull of time is half as strong

export const clamp = (n) => Math.min(100, Math.max(0, Math.round(n)));
const isScore = (n) => typeof n === 'number' && Number.isFinite(n);

// "Urgent" is a clock that runs in halves, because time is felt that way: a day more matters a lot when two
// are left and nothing when sixty are. 100 is within hours, 90 a day, 80 two days, 70 four, and so on.
export const daysLeft = (urgent) => (urgent <= 0 ? Infinity : 0.5 * 2 ** ((100 - urgent) / 10));
export const urgentIn = (days) => (days <= 0.5 ? 100 : days === Infinity ? 0 : Math.max(0, 100 - 10 * Math.log2(2 * days)));

/** Keep only what is a real score. Returns null when nothing is left. */
export function cleanPoint(p) {
  if (!p) return null;
  const out = {};
  for (const k of [...AXES, 'sure']) if (isScore(p[k])) out[k] = clamp(p[k]);
  if (p.on) out.on = p.on;
  return Object.keys(out).length ? out : null;
}

/**
 * How urgent it is today, some days after it was placed.
 * @param {object} p the point
 * @param {object} o
 * @param {number} [o.since] days since it was placed
 * @param {number|null} [o.deadline] days until it must be finished
 * @param {boolean} [o.timed] it has a time today
 * @param {number} [o.carried] days it has been carried over
 */
export function urgentNow(p, { since = 0, deadline = null, timed = false, carried = 0 } = {}) {
  let u = p.urgent;
  if (u > 0 && since > 0) u = Math.min(urgentIn(daysLeft(u) - since), u + DRIFT_MOST);
  if (deadline !== null) u = Math.max(u, urgentIn(deadline));
  if (timed) u = Math.max(u, 95);
  return Math.min(100, u + Math.min(carried, 10));
}

/** How hard it pulls, from 0 to about 1. The one number behind the order of every list. */
export function pullOf(p, { urgent = p.urgent, lastDay = false } = {}) {
  // An unsure guess counts for less, so that a wild one cannot jump to the front.
  let impact = TYPICAL + (p.impact - TYPICAL) * (0.6 + 0.004 * p.sure);
  if (lastDay) impact = Math.max(impact, LAST_DAY);
  const mass = (impact / 100) ** 1.25;
  const near = STEP / (STEP + daysLeft(urgent));
  // What matters keeps a quarter of its pull however far off it is. Otherwise the urgent would always win.
  const base = mass * (0.25 + 0.75 * near);
  // Something small that will not leave the mind alone is worth doing for the quiet it gives.
  const relief = 1 + 0.3 * (p.weight / 100) * (1 - p.focus / 100);
  return base * relief * (0.4 + 0.006 * p.act);
}

/**
 * The full point of a task. What was never placed is guessed from what the task says about itself, and what
 * the person has marked by hand since (its side, a thought or not, deep or not) goes before what was placed.
 */
export function pointOf(placed, { area, thought, deep, steps = false, reply = false, money = false, message = false }) {
  const guess = {
    urgent: reply ? 75 : money ? 65 : message ? 55 : 45,
    impact: reply || money ? 60 : TYPICAL,
    focus: deep ? 75 : reply || message ? 20 : 35,
    act: thought ? 20 : 85,
    work: area === 'work' ? 80 : 20,
    weight: 30,
    sure: 20,
  };
  const p = { ...guess, ...(cleanPoint(placed) || {}) };
  if ((p.work >= WORK_FROM) !== (area === 'work')) p.work = guess.work;
  if ((p.act < THOUGHT_BELOW) !== Boolean(thought)) p.act = thought ? 20 : 60;
  if (deep && p.focus < DEEP_FROM) p.focus = 70;
  else if (!deep && !steps && p.focus >= DEEP_FROM) p.focus = DEEP_FROM - 5;
  return p;
}

export const onBothSides = (p) => Math.abs(p.work - WORK_FROM) <= BOTH_WITHIN;
