// Rules for settings sync: what a sync does, and what is accepted from the settings file.

import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, cleanSettings, serializeSettings, parseSettings, createSync } from '../js/sync.js';
import { encodeBase64, decodeBase64, checkToken, config, TOKEN_URL } from '../js/github.js';
import { fakeGitHub } from './fake-github.mjs';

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

const FILE = 'settings.json';
const saved = (gh) => parseSettings(gh.files.get(FILE).text);

function device(gh, start = A) {
  const map = new Map();
  const storage = { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
  const d = { settings: { ...start }, clock: 1000, storage, map };
  d.make = () => {
    d.sync = createSync({ read: () => d.settings, apply: (r) => Object.assign(d.settings, r), fetch: gh.fetch, storage, now: () => (d.clock += 1), debounceMs: 1 });
    return d.sync;
  };
  // What signing in does: the token is checked, remembered, and handed to settings sync.
  d.join = async () => {
    const cfg = await checkToken(gh.token, '', { fetch: gh.fetch });
    config.save(cfg, storage);
    return d.sync.connect(cfg);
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
  await phone.join();
  assert.ok(gh.files.has(FILE), 'the first device creates the file');
  await laptop.join();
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
  assert.ok(!gh.files.get(FILE).text.includes(gh.token), 'the token is never written to the repository');
});

test('a new device takes the settings already in the repository', async () => {
  const gh = fakeGitHub();
  const phone = device(gh, B);
  await phone.join();
  const laptop = device(gh);
  laptop.clock = 9000;
  laptop.change({ personalWords: 'typed before connecting' });
  await laptop.join();
  assert.deepEqual(laptop.settings, B);
  assert.deepEqual(saved(gh).data, B);
});

test('a change made offline is kept and uploads later, also after a restart', async () => {
  const gh = fakeGitHub();
  const phone = device(gh);
  await phone.join();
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
  assert.equal(saved(gh).data.burstMinutes, 25);
});

test('a file that changed during the upload is read again, and the later change wins', async () => {
  const gh = fakeGitHub();
  const phone = device(gh);
  await phone.join();
  phone.change({ workStart: '06:00' });
  const hold = gh.hold(({ method }) => method === 'PUT');
  const syncing = phone.sync.sync();
  await hold.arrived;
  gh.put(FILE, serializeSettings({ ...A, deepMinutes: 90 }, 1));
  hold.release();
  const st = await syncing;
  assert.equal(st.state, 'idle');
  assert.equal(saved(gh).data.workStart, '06:00');
});

test('a token that stopped working is said so, and a new one sends what was waiting', async () => {
  const gh = fakeGitHub();
  const phone = device(gh);
  await phone.join();
  gh.token = 'github_pat_new';
  phone.change({ deepMinutes: 75 });
  let st = await phone.sync.sync();
  assert.equal(st.state, 'auth');
  assert.match(st.message, /no longer accepts/);
  st = await phone.sync.rekey(await checkToken('github_pat_new', '', { fetch: gh.fetch }));
  assert.equal(st.state, 'idle');
  assert.equal(saved(gh).data.deepMinutes, 75);
});

test('a settings file that cannot be read is replaced, and a hand edit is taken', async () => {
  const gh = fakeGitHub();
  const phone = device(gh);
  await phone.join();
  gh.put(FILE, 'not json');
  phone.change({ deepMinutes: 60 });
  await phone.sync.sync();
  assert.equal(saved(gh).data.deepMinutes, 60);
  gh.put(FILE, '{ "workStart": "10:00", "junk": 1 }');
  await phone.sync.sync();
  assert.equal(phone.settings.workStart, '10:00');
  assert.equal(phone.settings.deepMinutes, 60);
});
