// Settings follow you between devices through a private GitHub repository that you own.
//
// Layout of the data repository (plain JSON, readable and editable by hand):
//   settings.json   work hours, work days, extra personal words, burst and deep-work lengths
//
// The file carries `_m`, the time the settings last changed in the app (ms). A sync reads the file, and
// then either takes it, uploads this device's copy, or does nothing. When both sides changed, the later
// change wins. Tasks are not stored here: they stay in Todoist. No token is ever written to the repository.

const API = 'https://api.github.com';
const CFG_KEY = 'keel.gh.v1';
const STATE_KEY = 'keel.settings.sync';

export const DEFAULT_REPO = 'lam-gi-data';
export const SETTINGS_FILE = 'settings.json';

export const TOKEN_URL =
  'https://github.com/settings/personal-access-tokens/new?' +
  new URLSearchParams({
    // Plain letters only: GitHub's token form is not known to accept accented names.
    name: 'Lam Gi',
    description: `Lets the Lam Gi app read and write the private ${DEFAULT_REPO} repository.`,
    expires_in: '366',
    contents: 'write',
  });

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

export function encodeBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function decodeBase64(b64) {
  const bin = atob(String(b64).replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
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
  fetch: fetchFn = (...a) => globalThis.fetch(...a),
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
  let cfg = load(CFG_KEY, null);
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

  async function call(url, { method = 'GET', body, token = cfg && cfg.token } = {}) {
    let res;
    try {
      res = await fetchFn(url, {
        method,
        cache: 'no-store',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new ApiError(0, 'offline');
    }
    if (res.status === 204) return null;
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(res.status, (json && json.message) || `GitHub answered ${res.status}`);
    return json;
  }
  const fileUrl = () => `${API}/repos/${cfg.owner}/${cfg.repo}/contents/${SETTINGS_FILE}`;

  /** The settings file on GitHub, or null when the file (or the first commit) does not exist yet. */
  async function readRemote() {
    try {
      const f = await call(`${fileUrl()}?ref=${encodeURIComponent(cfg.branch)}`);
      return { text: decodeBase64(f.content), sha: f.sha };
    } catch (e) {
      if (e.status === 404 || e.status === 409) return null;
      throw e;
    }
  }

  async function writeRemote(text, sha) {
    const r = await call(fileUrl(), {
      method: 'PUT',
      body: { message: `app: update ${SETTINGS_FILE}`, content: encodeBase64(text), branch: cfg.branch, ...(sha ? { sha } : {}) },
    });
    return r.content.sha;
  }

  async function runOnce() {
    const file = await readRemote();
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
      const sha = await writeRemote(serializeSettings(read(), m), file ? file.sha : undefined);
      // A change made while the upload was on its way stays marked as unsent.
      state = { m: state.m === startedM ? m : state.m, dirty: state.m !== startedM, sha };
    } else {
      state = { ...state, sha: file.sha, m: remote.m || state.m };
    }
    saveState();
  }

  function describe(e) {
    if (e.status === 0) return { state: 'offline', message: 'No connection. Settings changes stay on this device and upload later.' };
    if (e.status === 401) return { state: 'auth', message: 'GitHub no longer accepts the access token. Create a new one and connect again.' };
    if (e.status === 403 || e.status === 429) return { state: 'error', message: `GitHub refused the request: ${e.message}` };
    if (e.status === 404) return { state: 'error', message: 'The data repository was not found with this token. Check its name and the token access.' };
    return { state: 'error', message: `Sync failed: ${e.message}` };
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
            if (e.status !== 409 && e.status !== 422) throw e;
            // The file changed on GitHub between the read and the write: read again and retry once.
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

  /** Check a token, find the data repository, remember both, and run the first sync. */
  async function connect(token, repoName = '') {
    token = String(token || '').trim();
    if (!token) throw new Error('Paste the access token first.');
    let owner;
    let repo;
    let next;
    try {
      if (repoName.includes('/')) [owner, repo] = repoName.trim().split('/');
      else {
        owner = (await call(`${API}/user`, { token })).login;
        repo = repoName.trim() || DEFAULT_REPO;
      }
      const info = await call(`${API}/repos/${owner}/${repo}`, { token });
      if (!info.private) throw new Error(`${owner}/${repo} is a public repository. Settings belong in a private one.`);
      next = { token, owner, repo, branch: info.default_branch || 'main' };
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.status === 0) throw new Error('No connection. Try again when you are online.');
      if (e.status === 401) throw new Error('GitHub did not accept that token. Copy it again, in full.');
      if (e.status === 404) throw new Error(`The token cannot see ${owner}/${repo}. Create the repository, or give the token access to it.`);
      throw new Error(`GitHub answered: ${e.message}`);
    }
    cfg = next;
    storage.setItem(CFG_KEY, JSON.stringify(cfg));
    // Connecting takes the settings already in the repository; this device's copy is uploaded only when
    // the repository has none. Older versions stay in the repository history either way.
    state = { ...state, sha: null, dirty: false };
    saveState();
    const s = await sync();
    if (s.state === 'error' || s.state === 'auth') {
      const message = s.message;
      disconnect();
      throw new Error(message);
    }
    return s;
  }

  /** Forget the token on this device. Settings already on the device stay. */
  function disconnect() {
    cfg = null;
    clearTimeout(timer);
    storage.removeItem(CFG_KEY);
    setStatus({ state: 'off', last: null, message: '' });
  }

  setStatus({});

  return {
    sync,
    changed,
    connect,
    disconnect,
    get status() {
      return status;
    },
    get connected() {
      return Boolean(cfg);
    },
  };
}
