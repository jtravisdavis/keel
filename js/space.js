// Where a thought sits. Not in a box: at a point, on six scales from 0 to 100, so that fifty thoughts lie
// scattered like stars and no two need to be alike. Claude places a new thought by comparing it with what is
// already there. The app then works out how hard each one pulls today, and only that decides the order.
//
// The order is called Tideline. What a thing is worth and what waiting would cost pull it in; how hard it is
// to start holds it back, and there only the first step counts. As the days pass everything with a date
// drifts closer without anybody touching it.
// No DOM and no network here, so every rule can be tested on its own.

export const AXES = ['urgent', 'impact', 'focus', 'act', 'work', 'weight'];
// How waiting eats at it. cliff: nothing happens until a moment, and then it is lost. slope: a little worse
// each day. grows: it gains by waiting. flat: waiting changes nothing. "loss" says how much is lost, 0 to 100.
export const CLOCKS = ['cliff', 'slope', 'grows', 'flat'];

// The few places where the app has to say yes or no read it off the point.
export const THOUGHT_BELOW = 35; // on "act": less than this is a thought to keep, not something to do
export const DEEP_FROM = 65; // on "focus": from here on it needs a block of time to itself
export const WORK_FROM = 50; // on "work"
const BOTH_WITHIN = 10; // this close to the middle of "work" it belongs to both sides, and shows on both
export const BY_HAND = 95; // on "sure": the person moved it there themselves

const DRIFT_MOST = 25; // how far time alone may carry a thing that has no hard deadline
const TYPICAL = 45; // where impact is taken to be when nothing is known
const LAST_DAY = 60; // the least that is lost when a hard deadline passes
const STEP = 7; // days: the distance at which the pull of time is half as strong
const CHANCE = 2; // days until the next good chance to do it
export const AT_RISK = 0.4; // from here on something is about to be lost, and it is never tucked away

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
  for (const k of [...AXES, 'sure', 'loss']) if (isScore(p[k])) out[k] = clamp(p[k]);
  if (CLOCKS.includes(p.clock)) out.clock = p.clock;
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

/**
 * What stands between seeing it and starting it: 0 is nothing, 1 a cliff. A first step written next to it
 * takes most of the unclearness away, and what then counts is the size of that step, not of the whole job.
 */
export function wallOf(p, { minutes = 0, step = false, stepMinutes = 0 } = {}) {
  const clear = step ? Math.max(p.act, 70 + 0.2 * p.act) : p.act;
  const whole = minutes || (p.focus >= DEEP_FROM ? 90 : 30);
  const first = Math.min(step ? stepMinutes || 5 : whole, whole);
  return Math.max(0.03, 0.45 * (1 - clear / 100) + 0.35 * (p.focus / 100) + 0.05 * Math.min(4, Math.log2(1 + first / 15)));
}

/** How much of it is lost by leaving it until the next good chance, two days on. From 0 to 1. */
export function riskOf(p, { urgent = p.urgent, minutes = 0 } = {}) {
  const loss = p.loss / 100;
  const left = daysLeft(urgent);
  if (p.clock === 'cliff') return loss * Math.min(1, Math.max(0, (CHANCE + (1.5 * (minutes || 30)) / 240 + 1 - left) / 2));
  if (p.clock === 'slope') return loss * Math.min(0.5, CHANCE / (2 * Math.max(1, left)));
  return p.clock === 'grows' ? 0 : loss * 0.02;
}

/**
 * Tideline, the one order behind every list: what it is worth and what waiting would cost, as long as the
 * first step is easy to take.
 * @returns {{score: number, worth: number, risk: number}}
 */
export function tideOf(p, { urgent = p.urgent, minutes = 0, step = false, stepMinutes = 0, lastDay = false } = {}) {
  // An unsure guess counts for less, so that a wild one cannot jump to the front.
  const impact = Math.max(0, TYPICAL + (p.impact - TYPICAL) * (0.6 + 0.004 * p.sure));
  const near = STEP / (STEP + daysLeft(urgent));
  const worth = (impact / 100) ** 2 * (0.6 + 0.4 * near);
  const risk = riskOf(lastDay ? { ...p, clock: 'cliff', loss: Math.max(p.loss, LAST_DAY) } : p, { urgent, minutes });
  const wall = wallOf(p, { minutes, step, stepMinutes });
  // Whether today is a strong day or a weak one is not known, so both count half.
  const start = (Math.exp(-wall / 0.75) + Math.exp(-wall / 0.22)) / 2;
  // Something small that will not leave the mind alone is worth doing for the quiet it gives.
  const relief = 1 + 0.3 * (p.weight / 100) * (1 - p.focus / 100);
  return { score: (worth + 3 * risk) * start * relief, worth, risk };
}

/** What waiting costs when nobody has said: a hard deadline is a cliff, what presses slides, the rest can wait. */
function clockOf(p, deadline) {
  const clock = deadline ? 'cliff' : p.urgent >= 60 ? 'slope' : 'flat';
  return { clock, loss: deadline ? Math.max(50, p.impact) : clock === 'slope' ? Math.round(p.impact * 0.7) : 10 };
}
/** The person has moved "how soon" by hand: what waiting costs follows, or their move would hardly show. */
export function reclock(p) {
  if (p.clock === 'cliff') return p;
  const by = clockOf(p, false);
  return { ...p, clock: by.clock, loss: by.clock === 'slope' ? Math.max(p.loss || 0, by.loss) : Math.min(p.loss === undefined ? 100 : p.loss, by.loss) };
}

/**
 * The full point of a task. What was never placed is guessed from what the task says about itself, and what
 * the person has marked by hand since (its side, a thought or not, deep or not) goes before what was placed.
 */
export function pointOf(placed, { area, thought, deep, steps = false, reply = false, money = false, message = false, deadline = false }) {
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
  const by = clockOf(p, deadline);
  if (deadline || !p.clock) p.clock = by.clock;
  if (p.loss === undefined) p.loss = by.loss;
  return p;
}

export const onBothSides = (p) => Math.abs(p.work - WORK_FROM) <= BOTH_WITHIN;
