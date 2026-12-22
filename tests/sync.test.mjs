// Rules for settings sync: what a sync does, and what is accepted from the settings file.

import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, cleanSettings, serializeSettings, parseSettings, encodeBase64, decodeBase64, createSync, TOKEN_URL } from '../js/sync.js';

const A = { workStart: '08:30', workEnd: '18:00', workDays: [1, 2, 3, 4, 5], personalWords: '', burstMinutes: 10, deepMinutes: 45 };
const B = { ...A, workStart: '09:15', personalWords: 'ngân hàng, gym' };

test('a sync uploads, takes or does nothing', () => {
  assert.equal(decide({ data: A, m: 0, dirty: false }, null), 'push', 'no file yet: upload');
  assert.equal(decide({ data: A, m: 5, dirty: false }, { data: A, m: 5 }), 'none', 'same on both sides');
  assert.equal(decide({ data: A, m: 5, dirty: false }, { data: B, m: 9 }), 'take', 'changed elsewhere');
  assert.equal(decide({ data: A, m: 5, dirty: false }, { data: B, m: 1 }), 'take', 'an unchanged device always takes the file');
  assert.equal(decide({ data: B, m: 9, dirty: true }, { data: A, m: 5 }), 'push', 'changed here');
  assert.equal(decide({ data: B, m: 9, dirty: true }, { data: A, m: 12 }), 'take', 'both changed: the later change wins');
  assert.equal(decide({ data: B, m: 12, dirty: true }, { data: A, m: 9 }), 'push', 'both changed: the later change wins');
});

test('only well-formed settings are accepted from the file', () => {
  const dirty = { workStart: '25:00', workEnd: '17:45', workDays: [1, 9], personalWords: 42, burstMinutes: 0, deepMinutes: 60, token: 'secret', extra: true };
  assert.deepEqual(cleanSettings(dirty), { workEnd: '17:45', deepMinutes: 60 });
  assert.deepEqual(cleanSettings(null), {});
  assert.deepEqual(cleanSettings([1, 2]), {});
  assert.deepEqual(cleanSettings({ workDays: [5, 1, 1, 3] }).workDays, [1, 3, 5]);
});

test('the settings file is plain JSON that survives a round trip, accents included', () => {
  const text = serializeSettings(B, 1234);
  assert.ok(text.startsWith('{\n "_m": 1234,'));
  assert.deepEqual(parseSettings(text), { data: B, m: 1234 });
  assert.equal(decodeBase64(encodeBase64(text)), text);
  assert.throws(() => parseSettings('[1]'));
});

test('the token link asks for one permission and carries no secret', () => {
  const url = new URL(TOKEN_URL);
  assert.equal(url.hostname, 'github.com');
  assert.equal(url.searchParams.get('contents'), 'write');
  assert.equal([...url.searchParams.keys()].sort().join(), 'contents,description,expires_in,name');
});

// A tiny GitHub for the engine itself, without a browser.
function fakeGitHub({ isPrivate = true } = {}) {
  const gh = { file: null, version: 0, requests: [], offline: false, conflictOnce: false };
  gh.fetch = async (url, init) => {
    if (gh.offline) throw new TypeError('offline');
    const path = new URL(url).pathname;
    gh.requests.push(`${init.method} ${path}`);
    const reply = (status, data) => ({ status, ok: status < 300, json: async () => data });
    if (init.headers.Authorization !== 'Bearer good') return reply(401, { message: 'Bad credentials' });
    if (path === '/user') return reply(200, { login: 'someone' });
    if (path === '/repos/someone/lam-gi-data') return reply(200, { private: isPrivate, default_branch: 'main' });
    if (path === '/repos/someone/lam-gi-data/contents/settings.json') {
      if (init.method === 'GET') return gh.file ? reply(200, { content: encodeBase64(gh.file.text), sha: gh.file.sha }) : reply(404, { message: 'Not Found' });
      const body = JSON.parse(init.body);
      if (gh.conflictOnce) {
        gh.conflictOnce = false;
        gh.put(serializeSettings({ ...A, deepMinutes: 90 }, 1));
        return reply(409, { message: 'is at a different sha' });
      }
      if ((gh.file ? gh.file.sha : undefined) !== body.sha) return reply(409, { message: 'sha does not match' });
      gh.put(decodeBase64(body.content));
      return reply(200, { content: { sha: gh.file.sha } });
    }
    return reply(404, { message: 'Not Found' });
  };
  gh.put = (text) => {
    gh.version += 1;
    gh.file = { text, sha: `sha${gh.version}` };
  };
  return gh;
}

function device(gh, start = A) {
  const map = new Map();
  const storage = { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
  const d = { settings: { ...start }, clock: 1000, storage, map };
  d.make = () => {
    d.sync = createSync({ read: () => d.settings, apply: (r) => Object.assign(d.settings, r), fetch: gh.fetch, storage, now: () => (d.clock += 1), debounceMs: 1 });
    return d.sync;
  };
  d.make();
  d.change = (patch) => {
    Object.assign(d.settings, patch);
    d.sync.changed();
  };
  return d;
}

test('two devices: a change on one arrives on the other', async () => {
  const gh = fakeGitHub();
  const phone = device(gh);
  const laptop = device(gh);
  await phone.sync.connect('good');
  assert.ok(gh.file, 'the first device creates the file');
  await laptop.sync.connect('good');
  phone.change({ workStart: '07:00', personalWords: 'bà ngoại' });
  await phone.sync.sync();
  await laptop.sync.sync();
  assert.equal(laptop.settings.workStart, '07:00');
  assert.equal(laptop.settings.personalWords, 'bà ngoại');
  laptop.clock = 5000;
  laptop.change({ workEnd: '16:30' });
  await laptop.sync.sync();
  await phone.sync.sync();
  assert.equal(phone.settings.workEnd, '16:30');
  assert.equal(phone.settings.workStart, '07:00');
  assert.ok(!gh.file.text.includes('good'), 'the token is never written to the repository');
});

test('a new device takes the settings already in the repository', async () => {
  const gh = fakeGitHub();
  const phone = device(gh, B);
  await phone.sync.connect('good');
  const laptop = device(gh);
  laptop.clock = 9000;
  laptop.change({ personalWords: 'typed before connecting' });
  await laptop.sync.connect('good');
  assert.deepEqual(laptop.settings, B);
  assert.deepEqual(parseSettings(gh.file.text).data, B);
});

test('a change made offline is kept and uploads later, also after a restart', async () => {
  const gh = fakeGitHub();
  const phone = device(gh);
  await phone.sync.connect('good');
  gh.offline = true;
  phone.change({ burstMinutes: 25 });
  let st = await phone.sync.sync();
  assert.equal(st.state, 'offline');
  assert.equal(st.pending, true);
  phone.make(); // the app is closed and opened again
  assert.equal(phone.sync.status.pending, true);
  gh.offline = false;
  st = await phone.sync.sync();
  assert.equal(st.state, 'idle');
  assert.equal(st.pending, false);
  assert.equal(parseSettings(gh.file.text).data.burstMinutes, 25);
});

test('a file that changed during the upload is read again, and the later change wins', async () => {
  const gh = fakeGitHub();
  const phone = device(gh);
  await phone.sync.connect('good');
  phone.change({ workStart: '06:00' });
  gh.conflictOnce = true;
  const st = await phone.sync.sync();
  assert.equal(st.state, 'idle');
  assert.equal(parseSettings(gh.file.text).data.workStart, '06:00');
});

test('a public repository, a wrong token and a missing repository are refused with a reason', async () => {
  await assert.rejects(device(fakeGitHub({ isPrivate: false })).sync.connect('good'), /public repository/);
  await assert.rejects(device(fakeGitHub()).sync.connect('wrong'), /did not accept that token/);
  await assert.rejects(device(fakeGitHub()).sync.connect('good', 'other-name'), /cannot see someone\/other-name/);
  await assert.rejects(device(fakeGitHub()).sync.connect(''), /Paste the access token/);
  const d = device(fakeGitHub({ isPrivate: false }));
  await d.sync.connect('good').catch(() => {});
  assert.equal(d.sync.connected, false);
});

test('a settings file that cannot be read is replaced, and a hand edit is taken', async () => {
  const gh = fakeGitHub();
  const phone = device(gh);
  await phone.sync.connect('good');
  gh.put('not json');
  phone.change({ deepMinutes: 60 });
  await phone.sync.sync();
  assert.equal(parseSettings(gh.file.text).data.deepMinutes, 60);
  gh.put('{ "workStart": "10:00", "junk": 1 }');
  await phone.sync.sync();
  assert.equal(phone.settings.workStart, '10:00');
  assert.equal(phone.settings.deepMinutes, 60);
});
