// The private GitHub repository that holds everything this app saves: the task sheet and the settings.
// This file only reads and writes whole files there. What is in them is decided elsewhere.

const API = 'https://api.github.com';
const CFG_KEY = 'keel.gh.v1';

export const DEFAULT_REPO = 'lam-gi-data';
/** GitHub's form for a new token, filled in. Plain letters only: it is not known to accept accented names. */
export const tokenUrl = (name, description) =>
  `https://github.com/settings/personal-access-tokens/new?${new URLSearchParams({ name, description, expires_in: '366', contents: 'write' })}`;
export const TOKEN_URL = tokenUrl('Lam Gi', `Lets the Lam Gi app read and write the private ${DEFAULT_REPO} repository.`);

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

/**
 * kind says what to do about it: 'offline' and 'busy' pass by themselves, 'auth' needs a new token,
 * 'conflict' means the file changed since it was read, 'missing' that there is no such file, 'refused' the rest.
 */
export class GitHubError extends Error {
  constructor(kind, message, status = 0) {
    super(message);
    this.kind = kind;
    this.status = status;
  }

  get passing() {
    return this.kind === 'offline' || this.kind === 'busy';
  }
}

// A token is sent in a request header, which takes plain visible characters only. Anything else
// (a stray space inside, a curly quote, an invisible character from a paste) can never be sent.
const sendable = (token) => /^[!-~]+$/.test(token);

function reasonFor(status, message) {
  if (status === 401) return new GitHubError('auth', 'GitHub no longer accepts the access token', status);
  if (status === 404) return new GitHubError('missing', 'Not found', status);
  if (status === 409 || (status === 422 && /sha/i.test(message))) return new GitHubError('conflict', message, status);
  if (status === 429 || status >= 500 || (status === 403 && /rate limit|abuse|too many/i.test(message))) return new GitHubError('busy', `GitHub is busy (${status})`, status);
  // A token that may read but not write, or that has lost this repository.
  if (status === 403) return new GitHubError('auth', 'The access token may not change this repository', status);
  return new GitHubError('refused', `GitHub answered with an error (${status}) ${message}`.trim(), status);
}

async function call(url, { token, method = 'GET', body, etag, keepalive = false, fetch: fetchFn, timeoutMs = 25000 }) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const send = async () => {
    let res;
    try {
      res = await fetchFn(url, {
        method,
        cache: 'no-store',
        keepalive,
        signal: ctl ? ctl.signal : undefined,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(etag ? { 'If-None-Match': etag } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new GitHubError('offline', 'No connection to GitHub');
    }
    if (res.status === 304) return { same: true };
    let data = null;
    try {
      data = await res.json();
    } catch {
      // An answer that was cut off is not an answer: treat it as a lost connection, never as an empty file.
      if (res.ok) throw new GitHubError('offline', 'The answer from GitHub was cut off');
    }
    if (!res.ok) throw reasonFor(res.status, (data && data.message) || '');
    return { data, etag: res.headers && res.headers.get ? res.headers.get('etag') : null };
  };
  // A request on a bad connection can hang for minutes and hold up every change behind it, so it is given up on.
  let clock;
  const tooLate = new Promise((resolve, reject) => {
    clock = setTimeout(() => {
      reject(new GitHubError('offline', 'GitHub took too long to answer'));
      if (ctl) ctl.abort();
    }, timeoutMs);
    if (clock && typeof clock.unref === 'function') clock.unref();
  });
  try {
    return await Promise.race([send(), tooLate]);
  } finally {
    clearTimeout(clock);
  }
}

const globalFetch = (...a) => globalThis.fetch(...a);

/** Check a token and find the data repository. Returns what to remember, or throws an Error in plain words. */
export async function checkToken(token, repoName = '', { fetch = globalFetch, timeoutMs } = {}) {
  const key = String(token || '').trim();
  if (!key) throw new Error('Paste the access token first.');
  if (!sendable(key)) throw new Error('That does not look like a GitHub access token. Copy it again, in full.');
  const get = async (url) => (await call(url, { token: key, fetch, timeoutMs })).data;
  let owner = '';
  let repo = String(repoName || '').trim() || DEFAULT_REPO;
  try {
    if (repo.includes('/')) [owner, repo] = repo.split('/');
    else owner = (await get(`${API}/user`)).login;
    const info = await get(`${API}/repos/${owner}/${repo}`);
    if (!info.private) throw new Error(`${owner}/${repo} is a public repository. Your tasks belong in a private one.`);
    return { token: key, owner, repo, branch: info.default_branch || 'main' };
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    if (e.kind === 'offline') throw new Error('No connection to GitHub. Try again when you are online.');
    if (e.kind === 'auth') throw new Error('GitHub did not accept that token. Copy it again, in full.');
    if (e.kind === 'missing') throw new Error(`The token cannot see ${owner}/${repo}. Create the repository, or give the token access to it.`);
    throw new Error(`${e.message.replace(/\.$/, '')}. Try again in a moment.`);
  }
}

export const config = {
  key: CFG_KEY,
  load(storage = globalThis.localStorage) {
    try {
      const c = JSON.parse(storage.getItem(CFG_KEY) || 'null');
      return c && c.token && c.owner && c.repo ? { branch: 'main', ...c } : null;
    } catch {
      return null;
    }
  },
  save(cfg, storage = globalThis.localStorage) {
    storage.setItem(CFG_KEY, JSON.stringify(cfg));
  },
  clear(storage = globalThis.localStorage) {
    storage.removeItem(CFG_KEY);
  },
};

/** Whole files in one repository. */
export function createFiles(cfg, { fetch = globalFetch, timeoutMs } = {}) {
  const base = `${API}/repos/${cfg.owner}/${cfg.repo}`;
  const at = (path) => `${base}/contents/${path}`;
  const opts = { token: cfg.token, fetch, timeoutMs };
  return {
    /** The file as { text, sha, etag }, { same: true } when it has not changed since `etag`, or null when there is none. */
    async read(path, { etag, ref = cfg.branch } = {}) {
      let answer;
      try {
        answer = await call(`${at(path)}?ref=${encodeURIComponent(ref)}`, { ...opts, etag });
      } catch (e) {
        // A repository without a first commit answers 409 to a read.
        if (e.kind !== 'missing' && !(e.kind === 'conflict' && e.status === 409)) throw e;
        // GitHub also says "not found" when the token has lost the repository. That must never look like an empty file.
        try {
          await call(base, opts);
        } catch (e2) {
          throw e2.kind === 'missing' ? new GitHubError('auth', `The access token can no longer see ${cfg.owner}/${cfg.repo}`, 404) : e2;
        }
        return null;
      }
      if (answer.same) return { same: true };
      let f = answer.data;
      // GitHub leaves the text out of files over 1 MB and hands it over separately. That is not an empty file.
      if (f && f.sha && !f.content && f.size > 0) f = { ...(await call(`${base}/git/blobs/${f.sha}`, opts)).data, sha: f.sha };
      if (!f || typeof f.content !== 'string' || (f.encoding && f.encoding !== 'base64') || (!f.content && f.size > 0)) {
        throw new GitHubError('refused', `GitHub did not send the text of ${path}`);
      }
      return { text: decodeBase64(f.content), sha: f.sha, etag: answer.etag };
    },

    /** The files in one folder as { files: [{ name, path, sha }], etag }, or { same: true } when nothing changed since `etag`. No folder is an empty one. */
    async list(path, { etag } = {}) {
      let answer;
      try {
        answer = await call(`${at(path)}?ref=${encodeURIComponent(cfg.branch)}`, { ...opts, etag });
      } catch (e) {
        // Git keeps no empty folders, so the folder goes when its last file does. A repository without a first commit answers 409.
        if (e.kind === 'missing' || (e.kind === 'conflict' && e.status === 409)) return { files: [], etag: null };
        throw e;
      }
      if (answer.same) return { same: true };
      if (!Array.isArray(answer.data)) throw new GitHubError('refused', `GitHub did not send the list of ${path}`);
      return { files: answer.data.filter((f) => f.type === 'file').map(({ name, path: where, sha }) => ({ name, path: where, sha })), etag: answer.etag };
    },

    /** Take a file away, but only when it still is the version `sha`. True when this call did it, false when it was gone already. */
    async remove(path, sha, { message } = {}) {
      try {
        await call(at(path), { ...opts, method: 'DELETE', body: { message: message || `app: remove ${path}`, sha, branch: cfg.branch } });
        return true;
      } catch (e) {
        if (e.kind === 'missing') return false;
        throw e;
      }
    },

    /**
     * Which of these marks are in the notes of the saves of a file since then, and which save is the newest.
     * This is how a save whose answer never came back is found again.
     */
    async saves(path, marks, since) {
      const found = new Set();
      let newest = null;
      for (let page = 1; page <= 5; page += 1) {
        const q = new URLSearchParams({ path, sha: cfg.branch, since, per_page: '100', page: String(page) });
        let list;
        try {
          list = (await call(`${base}/commits?${q}`, opts)).data;
        } catch (e) {
          // No saves yet, or GitHub will not say. Then nobody knows, which is what an empty answer means.
          if (['missing', 'conflict', 'refused'].includes(e.kind)) break;
          throw e;
        }
        if (!Array.isArray(list)) break;
        if (list.length && !newest) newest = list[0].sha;
        for (const c of list) for (const m of marks) if (c.commit.message.includes(m)) found.add(m);
        if (list.length < 100 || found.size === marks.length) break;
      }
      return { found, newest };
    },

    /** Replace the file, but only when it still is the version `sha`. Returns the new version. */
    async write(path, text, sha, { message, keepalive = false } = {}) {
      const body = { message: message || `app: update ${path}`, content: encodeBase64(text), branch: cfg.branch, ...(sha ? { sha } : {}) };
      // A browser lets a request outlive the page only when it is small.
      const small = body.content.length < 60000;
      try {
        const { data } = await call(at(path), { ...opts, method: 'PUT', body, keepalive: keepalive && small });
        return data.content.sha;
      } catch (e) {
        throw e.kind === 'missing' ? new GitHubError('auth', `The access token can no longer see ${cfg.owner}/${cfg.repo}`, 404) : e;
      }
    },
  };
}
