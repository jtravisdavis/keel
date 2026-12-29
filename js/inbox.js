// The inbox: a folder in the private data repository where the brain dump page (dump/) leaves what was put down.
// Every thought is one small file. The page only ever adds files there. It does not read the task sheet, and it does
// not read the inbox either. The app takes the thoughts in (takeIn in data.js) and sorts them like any other.
//
// Why files and not rows in the sheet: a row means reading the whole list and writing it back, which is slow on a
// phone, brings the list onto it, and is too big to finish sending once the phone is put away. One small file is not.

import { checkToken, createFiles } from './github.js';

export const INBOX = 'inbox';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const localDay = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);

// ---------- one thought as a file ----------

/** The text of the file. `day` is the day it was on that phone, so that "tomorrow" still means the right day later on. */
export const thoughtText = ({ said, at, day, via }) => `${JSON.stringify({ said, at, day, via }, null, 1)}\n`;

/** What a file says. Anything that is not in the form above counts as the words themselves, so nothing is thrown away. */
export function readThought(text, now = new Date()) {
  let from = null;
  try {
    from = JSON.parse(text);
  } catch {
    /* plain words */
  }
  if (!from || typeof from.said !== 'string') from = { said: String(text) };
  const at = new Date(from.at || NaN);
  const known = at <= now ? at : now; // not known, or a clock that runs ahead
  const here = localDay(known);
  // On the other side of the world it can be the day before or after.
  const near = DAY.test(from.day) && Math.abs(Date.parse(from.day) - Date.parse(here)) <= 86400000;
  return { said: from.said.trim(), at: known.toISOString(), day: near ? from.day : here, via: from.via === 'voice' ? 'voice' : 'typed' };
}

/**
 * The id of the task a file becomes, or '' for a file that is no thought. It comes from the name and the version of the
 * file alone, so every device gives it the same one, and the same file taken in twice is still one task.
 */
export function inboxId({ name, sha }) {
  if (/^\.|^readme/i.test(name)) return '';
  return `t-${name.replace(/\.\w+$/, '').replace(/[^\w-]+/g, '-')}-${String(sha).slice(0, 7)}`;
}

// ---------- the phone ----------

const K = { key: 'lamgi.dump.key', out: 'lamgi.dump.out' };

/**
 * What the brain dump page keeps on the phone: the key, and the thoughts that are not sent yet. A thought is kept here
 * first and leaves only when GitHub has it.
 * @param {object} o
 * @param {(status: object) => void} [o.onChange]
 * @param {number[]} [o.retryDelays] how long to wait before each new try. The last one repeats
 */
export function createOutbox({ storage = globalThis.localStorage, fetch, now = () => new Date(), timeoutMs = 25000, retryDelays = [3000, 10000, 30000, 60000], onChange = () => {} } = {}) {
  const read = (key, fallback) => {
    try {
      return JSON.parse(storage.getItem(key)) || fallback;
    } catch {
      return fallback;
    }
  };
  const write = (key, value) => {
    try {
      storage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  };
  const cfg = () => read(K.key, null);
  const sent = new Set(); // the names of what has arrived, also when the phone could not save that it has
  const waiting = () => read(K.out, []).filter((t) => !sent.has(t.name));

  let state = 'idle'; // idle, sending, offline (tried again by itself), auth (needs a new key), error (tried again too)
  let message = '';
  let running = null;
  let timer = null;
  let step = 0;
  const say = (next, words = '') => {
    state = next;
    message = words;
    onChange();
  };

  async function put(files, thought) {
    for (let tries = 0; ; tries += 1) {
      try {
        await files.write(`${INBOX}/${thought.name}`, thoughtText(thought), null, { message: 'dump: 1 thought', keepalive: true });
        return;
      } catch (err) {
        // A file of this name is there already. Only this thought has that name: it arrived, and the answer got lost.
        if (err.status === 422 && err.kind === 'conflict') return;
        // Something else was saved in the repository at that very moment.
        if (err.kind !== 'conflict' || tries >= 3) throw err;
        await new Promise((done) => {
          setTimeout(done, 300 * (tries + 1));
        });
      }
    }
  }

  /** Send what is waiting. Safe to call at any time. */
  function send() {
    if (running) return running; // it looks for more after each one, so what was put down since goes along
    clearTimeout(timer);
    if (!cfg() || !waiting().length) return Promise.resolve();
    running = (async () => {
      say('sending');
      try {
        for (let next = waiting()[0]; next; [next] = waiting()) {
          await put(createFiles(cfg(), { fetch, timeoutMs }), next);
          sent.add(next.name);
          write(K.out, waiting());
        }
        step = 0;
        running = null;
        say('idle');
      } catch (err) {
        running = null;
        // Not found, for a file that is only being added, means that the key does not reach the repository any more.
        const locked = err.kind === 'auth' || err.kind === 'missing';
        if (!locked) {
          timer = setTimeout(send, retryDelays[Math.min(step, retryDelays.length - 1)]);
          if (timer.unref) timer.unref();
          step += 1;
        }
        say(locked ? 'auth' : err.passing ? 'offline' : 'error', err.message);
      }
    })();
    return running;
  }

  return {
    get connected() {
      return Boolean(cfg());
    },
    get status() {
      return { state, message, waiting: waiting().length };
    },
    send,

    /** Keep a thought on the phone and send it. False when the phone has no room to keep it: then the words must stay where they are. */
    keep(words, via = 'typed') {
      const said = String(words || '').trim();
      if (!said) return false;
      const d = now();
      const mark = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, '0')).join('');
      const name = `${d.toISOString().slice(0, 19).replace(/[T:]/g, '-')}-${mark}.json`;
      if (!write(K.out, [...waiting(), { name, said, at: d.toISOString(), day: localDay(d), via }])) return false;
      send();
      return true;
    },

    /** Use this key from now on. A new key for a phone that had one must open the same repository, and what was waiting goes with it. */
    async connect(token) {
      const was = cfg();
      try {
        const next = await checkToken(token, was ? `${was.owner}/${was.repo}` : '', { fetch, timeoutMs });
        if (!write(K.key, next)) return { ok: false, message: 'This phone has no room to keep the key.' };
      } catch (err) {
        return { ok: false, message: err.message };
      }
      step = 0;
      state = 'idle';
      send();
      return { ok: true };
    },
  };
}
