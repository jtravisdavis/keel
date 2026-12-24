// Settings follow you between devices through settings.json, next to the task sheet in the private data
// repository (see github.js). Plain JSON, readable and editable by hand: work hours, work days, extra
// personal words, burst and deep-work lengths.
//
// The file carries `_m`, the time the settings last changed in the app (ms). A sync reads the file, and
// then either takes it, uploads this device's copy, or does nothing. When both sides changed, the later
// change wins.

import { config, createFiles } from './github.js';

const STATE_KEY = 'keel.settings.sync';

export const SETTINGS_FILE = 'settings.json';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const whole = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/** Keep only well-formed settings from a file that may have been edited by hand. */
export function cleanSettings(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  if (TIME.test(raw.workStart)) out.workStart = raw.workStart;
  if (TIME.test(raw.workEnd)) out.workEnd = raw.workEnd;
  if (Array.isArray(raw.workDays) && raw.workDays.every((d) => whole(d, 0, 6))) {
    out.workDays = [...new Set(raw.workDays)].sort((a, b) => a - b);
  }
  if (typeof raw.personalWords === 'string') out.personalWords = raw.personalWords.slice(0, 600);
  if (whole(raw.burstMinutes, 1, 180)) out.burstMinutes = raw.burstMinutes;
  if (whole(raw.deepMinutes, 10, 600)) out.deepMinutes = raw.deepMinutes;
  return out;
}

/** Stable, diff-friendly JSON for the settings file. */
export function serializeSettings(settings, m) {
  const clean = cleanSettings(settings);
  const obj = { _m: m };
  for (const key of Object.keys(clean).sort()) obj[key] = clean[key];
  return `${JSON.stringify(obj, null, 1)}\n`;
}

export function parseSettings(text) {
  const obj = JSON.parse(text);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('settings.json is not a JSON object');
  return { data: cleanSettings(obj), m: Number(obj._m) || 0 };
}

const same = (a, b) => JSON.stringify(cleanSettings(a)) === JSON.stringify(cleanSettings(b));

/**
 * Decide what one sync does.
 * @param {{data:object, m:number, dirty:boolean}} local this device's settings; dirty = changed here, not yet uploaded
 * @param {{data:object, m:number}|null} remote the file on GitHub, or null when it does not exist yet
 * @returns {'push'|'take'|'none'}
 */
export function decide(local, remote) {
  if (!remote) return 'push';
  if (same({ ...local.data, ...remote.data }, local.data)) return local.dirty ? 'push' : 'none';
  if (!local.dirty) return 'take';
  return remote.m > local.m ? 'take' : 'push';
}

/**
 * @param {object} o
 * @param {() => object} o.read current settings on this device
 * @param {(data: object) => void} o.apply store settings that arrived from another device
 * @param {(status: object) => void} [o.onStatus]
 */
export function createSync({
  read,
  apply,
  onStatus = () => {},
  fetch,
  storage = globalThis.localStorage,
  now = () => Date.now(),
  debounceMs = 1500,
} = {}) {
  const load = (key, fallback) => {
    try {
      const v = JSON.parse(storage.getItem(key) || 'null');
      return v === null ? fallback : v;
    } catch {
      return fallback;
    }
  };
  let cfg = config.load(storage);
  const filesFor = (c) => (c ? createFiles(c, { fetch }) : null);
  let files = filesFor(cfg);
  // m: when the settings last changed here. dirty: changed here and not uploaded. sha: the file version last seen.
  let state = { m: 0, dirty: false, sha: null, ...load(STATE_KEY, {}) };
  let status = { state: cfg ? 'idle' : 'off', last: null, message: '', repo: '', pending: false };
  let running = null;
  let again = false;
  let timer = null;

  const saveState = () => storage.setItem(STATE_KEY, JSON.stringify(state));
  function setStatus(patch) {
    status = { ...status, ...patch, pending: Boolean(cfg && state.dirty), repo: cfg ? `${cfg.owner}/${cfg.repo}` : '' };
    onStatus(status);
  }

  async function runOnce() {
    const file = await files.read(SETTINGS_FILE);
    let remote = null;
    if (file) {
      try {
        remote = parseSettings(file.text);
      } catch {
        // A file that cannot be read is replaced by this device's copy; the old text stays in the repository history.
        remote = null;
      }
    }
    const startedM = state.m;
    const action = decide({ data: read(), m: state.m, dirty: state.dirty }, remote);
    if (action === 'take') {
      apply(remote.data);
      state = { m: remote.m, dirty: false, sha: file.sha };
    } else if (action === 'push') {
      const m = state.m || now();
      const sha = await files.write(SETTINGS_FILE, serializeSettings(read(), m), file ? file.sha : null);
      // A change made while the upload was on its way stays marked as unsent.
      state = { m: state.m === startedM ? m : state.m, dirty: state.m !== startedM, sha };
    } else {
      state = { ...state, sha: file.sha, m: remote.m || state.m };
    }
    saveState();
  }

  function describe(e) {
    if (e.kind === 'offline') return { state: 'offline', message: 'No connection. Settings changes stay on this device and upload later.' };
    if (e.kind === 'auth') return { state: 'auth', message: `${e.message}. Settings stay on this device until it has a new one.` };
    return { state: 'error', message: `Settings did not sync: ${e.message}` };
  }

  /** Read then write. Safe to call at any time; calls made while one is running are folded into one more run. */
  function sync() {
    if (!cfg) return Promise.resolve(status);
    if (running) {
      again = true;
      return running;
    }
    clearTimeout(timer);
    setStatus({ state: 'syncing', message: '' });
    running = (async () => {
      try {
        do {
          again = false;
          try {
            await runOnce();
          } catch (e) {
            if (e.kind !== 'conflict') throw e;
            // The file changed on GitHub between the read and the write, or the task sheet was being written at
            // that very moment: read again and retry once.
            await new Promise((resolve) => {
              setTimeout(resolve, 300);
            });
            await runOnce();
          }
        } while (again || (state.dirty && cfg));
        setStatus({ state: 'idle', last: now(), message: '' });
      } catch (e) {
        setStatus(describe(e));
      } finally {
        running = null;
      }
      return status;
    })();
    return running;
  }

  /** Call after the settings changed on this device. */
  function changed() {
    state = { ...state, m: now(), dirty: true };
    saveState();
    setStatus({});
    if (!cfg) return;
    clearTimeout(timer);
    timer = setTimeout(sync, debounceMs);
  }

  /**
   * Start syncing with the repository this device has just been connected to. That takes the settings already
   * there; this device's copy is uploaded only when there are none. Older versions stay in the repository history.
   */
  function connect(next) {
    cfg = next;
    files = filesFor(cfg);
    state = { ...state, sha: null, dirty: false };
    saveState();
    return sync();
  }

  /** The token was replaced: same repository, and changes made here still have to go up. */
  function rekey(next) {
    cfg = next;
    files = filesFor(cfg);
    return sync();
  }

  /** The device was disconnected. Settings already on it stay. */
  function disconnect() {
    cfg = null;
    files = null;
    clearTimeout(timer);
    setStatus({ state: 'off', last: null, message: '' });
  }

  setStatus({});

  return {
    sync,
    changed,
    connect,
    rekey,
    disconnect,
    get status() {
      return status;
    },
    get connected() {
      return Boolean(cfg);
    },
  };
}
