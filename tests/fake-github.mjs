// A small GitHub that holds one data repository in memory, for the tests. It answers the calls the app makes
// (who am I, the repository, reading and writing one file) and follows the rules that matter: a write needs the
// version it replaces, a read can say "nothing new", and the answer right after a write can still be the old one.

import { encodeBase64, decodeBase64 } from '../js/github.js';
import { fromCsv, toCsv } from '../js/sheet.js';

const SHEET = 'tasks.csv';

export function fakeGitHub({ isPrivate = true, login = 'someone', repo = 'lam-gi-data' } = {}) {
  let version = 0;
  let count = 0;
  const holds = [];
  const files = new Map(); // path -> { text, sha }
  const old = new Map(); // path -> the version before, for a slow copy
  const saves = []; // every version of every file, newest first
  const blobs = new Map(); // sha -> text
  const gh = {
    files, requests: [], token: 'github_pat_good', isPrivate, visible: true,
    offline: false, // no connection at all
    loseNextReply: false, // the next write arrives, but its answer does not
    fail: 0, // answer every read and write of a file with this status
    failMessage: 'Something broke',
    readOnly: false, // the token may read but not write
    slow: 0, // this many reads still answer with the version before
    cutNextAnswer: false,
    bigFrom: 1e6, // files of this size come without their text
  };
  gh.put = (path, text, message = 'by hand') => {
    if (files.has(path)) old.set(path, files.get(path));
    version += 1;
    files.set(path, { text, sha: `sha${version}` });
    saves.unshift({ path, message, sha: `commit${version}`, file: files.get(path) });
    blobs.set(`sha${version}`, text);
    return `sha${version}`;
  };
  gh.writes = (path = SHEET) => gh.requests.filter((r) => r.method === 'PUT' && r.path.endsWith(`/contents/${path}`));
  gh.reads = (path = SHEET) => gh.requests.filter((r) => r.method === 'GET' && r.path.endsWith(`/contents/${path}`));

  // ----- the task sheet, as the tests want to look at it -----
  gh.rows = (path = SHEET) => (files.has(path) ? fromCsv(files.get(path).text) : new Map());
  Object.defineProperty(gh, 'items', { get: () => [...gh.rows().values()].filter((t) => t.status !== 'learned') });
  gh.open = () => gh.items.filter((t) => !t.checked);
  gh.lessons = () => [...gh.rows().values()].filter((t) => t.status === 'learned').map((t) => t.content);
  gh.find = (content) => gh.items.find((t) => t.content === content);
  /** Another device, or the person on github.com, changes the sheet. */
  gh.edit = (change) => {
    const rows = gh.rows();
    change(rows);
    gh.put(SHEET, toCsv(rows));
  };
  gh.add = (content, o = {}) => {
    count += 1;
    const t = {
      id: o.id || `id${count}`, content, status: 'open', checked: false, labels: o.labels || [], at: o.at || null,
      due: o.day === undefined || o.day === null ? null : { date: o.time ? `${o.day}T${o.time}:00` : o.day, string: o.every || '', is_recurring: Boolean(o.every) },
      deadline: o.deadline ? { date: o.deadline } : null, duration: o.minutes ? { amount: o.minutes, unit: 'minute' } : null,
      why: o.why || '', step: o.step || '', step_minutes: o.stepMinutes || 0, bundle: o.bundle || '', fixed: Boolean(o.fixed), description: o.description || '', comments: '', parent_id: o.parent || null, child_order: o.order || 0,
      added_at: o.added_at || '2026-12-15T03:00:00.000Z', updated_at: o.updated_at || '2026-12-15T03:00:00.000Z', finished_at: null,
      handed: o.handed || '', handed_link: o.link || '', // handed to Claude, as a Claude session leaves it in the sheet
    };
    gh.edit((rows) => rows.set(t.id, t));
    return t;
  };
  gh.change = (id, changes) => gh.edit((rows) => rows.set(id, { ...rows.get(id), ...changes }));

  /** Hold the next matching request at the door until release() is called. `arrived` resolves when it gets there. */
  gh.hold = (match) => {
    let release;
    let seen;
    const gate = new Promise((r) => {
      release = r;
    });
    const arrived = new Promise((r) => {
      seen = r;
    });
    holds.push({ match, gate, seen });
    return { arrived, release };
  };

  /** One request. Returns { status, data, headers }, or null when the answer never arrives. */
  gh.handle = async ({ method, path, query, auth, etag, body, keepalive }) => {
    const i = holds.findIndex((h) => h.match({ method, path }));
    if (i >= 0) {
      const [h] = holds.splice(i, 1);
      h.seen();
      await h.gate;
    }
    if (gh.offline) return null;
    gh.requests.push({ method, path, auth, etag, body: body || null, keepalive: Boolean(keepalive) });
    const no = (status, message) => ({ status, data: { message }, headers: {} });
    if (auth !== `Bearer ${gh.token}`) return no(401, 'Bad credentials');
    if (path === '/user') return { status: 200, data: { login }, headers: {} };
    const home = `/repos/${login}/${repo}`;
    if (!gh.visible || !path.startsWith(home)) return no(404, 'Not Found');
    if (path === home) return { status: 200, data: { private: gh.isPrivate, default_branch: 'main' }, headers: {} };
    const q = new URLSearchParams(query || '');
    if (path === `${home}/commits`) {
      const list = saves.filter((c) => c.path === q.get('path')).map((c) => ({ sha: c.sha, commit: { message: c.message } }));
      const size = Number(q.get('per_page'));
      return { status: 200, data: list.slice((Number(q.get('page')) - 1) * size).slice(0, size), headers: {} };
    }
    if (path.startsWith(`${home}/git/blobs/`)) {
      const text = blobs.get(path.split('/').pop());
      return { status: 200, data: { content: encodeBase64(text), encoding: 'base64', size: text.length }, headers: {} };
    }
    const file = path.slice(`${home}/contents/`.length);
    if (gh.fail) return no(gh.fail, gh.failMessage);
    const at = saves.find((c) => c.sha === q.get('ref'));
    const now = at ? at.file : files.get(file);
    if (method === 'GET') {
      const inside = [...files].filter(([p]) => p.startsWith(`${file}/`));
      if (!now && inside.length) {
        // A folder: the names and versions of what is in it.
        const tag = `"${inside.map(([, f]) => f.sha).join()}"`;
        if (etag === tag) return { status: 304, data: null, headers: { etag: tag } };
        return { status: 200, data: inside.map(([p, f]) => ({ type: 'file', name: p.split('/').pop(), path: p, sha: f.sha })), headers: { etag: tag } };
      }
      if (!now) return no(404, 'Not Found');
      let give = now;
      if (gh.slow > 0 && old.has(file) && !at) {
        gh.slow -= 1;
        give = old.get(file);
      }
      const tag = `"${give.sha}"`;
      if (etag === tag) return { status: 304, data: null, headers: { etag: tag } };
      if (give.text.length > gh.bigFrom) return { status: 200, data: { content: '', encoding: 'none', size: give.text.length, sha: give.sha }, headers: { etag: tag } };
      return { status: 200, data: { content: encodeBase64(give.text), encoding: 'base64', size: give.text.length, sha: give.sha }, headers: { etag: tag } };
    }
    if (gh.readOnly) return no(403, 'Resource not accessible by personal access token');
    if (method === 'DELETE') {
      if (!now) return no(404, 'Not Found');
      if (now.sha !== body.sha) return no(409, `${file} does not match ${body.sha}`);
      files.delete(file);
      return { status: 200, data: { content: null }, headers: {} };
    }
    if (now && !body.sha) return no(422, 'Invalid request. "sha" wasn\'t supplied.');
    if ((now ? now.sha : undefined) !== body.sha) return no(409, `${file} does not match ${body.sha}`);
    const sha = gh.put(file, decodeBase64(body.content), body.message);
    if (gh.loseNextReply) {
      gh.loseNextReply = false;
      return null;
    }
    return { status: 200, data: { content: { sha } }, headers: {} };
  };

  /** The same as window.fetch, for tests without a browser. */
  gh.fetch = async (url, init = {}) => {
    await new Promise((r) => setTimeout(r, 1));
    const u = new URL(url);
    const answer = await gh.handle({ method: init.method || 'GET', path: u.pathname, query: u.search, auth: init.headers.Authorization, etag: init.headers['If-None-Match'], body: init.body ? JSON.parse(init.body) : null, keepalive: init.keepalive });
    if (init.signal && init.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!answer) throw new TypeError('Failed to fetch');
    const cut = gh.cutNextAnswer;
    gh.cutNextAnswer = false;
    return {
      status: answer.status, ok: answer.status >= 200 && answer.status < 300,
      headers: { get: (k) => answer.headers[k.toLowerCase()] || null },
      json: async () => {
        if (cut) throw new SyntaxError('Unexpected end of JSON input');
        return answer.data;
      },
    };
  };
  return gh;
}

/** The Todoist account the tasks are copied from. It fails a test that tries to change anything in it. */
export function fakeTodoist({ token = 'todoist-key' } = {}) {
  let n = 0;
  const td = { token, items: [], notes: [], requests: [], offline: false };
  td.add = (content, o = {}) => {
    n += 1;
    const t = {
      id: o.id || `td${n}`, content, description: o.description || '', labels: o.labels || [], priority: o.priority || 1,
      due: o.day ? { date: o.time ? `${o.day}T${o.time}:00` : o.day, string: o.every || '', is_recurring: Boolean(o.every), lang: 'en' } : null,
      deadline: o.deadline ? { date: o.deadline, lang: 'en' } : null, duration: o.minutes ? { amount: o.minutes, unit: 'minute' } : null,
      parent_id: o.parent || null, child_order: o.order || 0, checked: false, is_deleted: false,
      added_at: o.added_at || '2026-12-15T03:00:00.000000Z', updated_at: '2026-12-16T03:00:00.000000Z', _v: n,
    };
    td.items.push(t);
    if (o.comment) td.notes.push({ id: `n${n}`, item_id: t.id, content: o.comment, posted_at: '2026-12-17T03:00:00Z', is_deleted: false });
    return t;
  };
  /** Somebody ticks it off in Todoist itself. */
  td.finish = (t, at) => {
    n += 1;
    Object.assign(t, { checked: true, completed_at: at, _v: n });
  };
  td.handle = ({ path, auth, body }) => {
    if (td.offline) return null;
    td.requests.push({ path, auth, body });
    if (path !== '/api/v1/sync' || (body && body.commands)) throw new Error(`The app tried to change Todoist: ${path}`);
    if (auth !== `Bearer ${td.token}`) return { status: 401, data: { error: 'bad token' } };
    const since = body.sync_token === '*' ? 0 : Number(body.sync_token.slice(1));
    return { status: 200, data: { full_sync: !since, sync_token: `v${n}`, items: td.items.filter((t) => t._v > since).map(({ _v, ...t }) => t), notes: since ? [] : td.notes } };
  };
  td.fetch = async (url, init = {}) => {
    const answer = td.handle({ path: new URL(url).pathname, auth: init.headers.Authorization, body: JSON.parse(init.body) });
    if (!answer) throw new TypeError('Failed to fetch');
    return { status: answer.status, ok: answer.status < 300, json: async () => answer.data };
  };
  return td;
}
