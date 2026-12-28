import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IGNORED_MOST, MOVE_ANSWERS, SMALLER_MOST, afterAsk, afterOffer, askedBack, closes, freshUse, mayOffer, moveLine, readSmaller, smallerRequest, twoMinutes } from '../js/one.js';
import { freshMemory, shownFace, withTiny, withoutTiny } from '../js/card.js';

test('only words that ask and nothing else are taken as asking', () => {
  for (const words of ['What now?', 'what now', ' Now what?! ', "What's next?", 'What’s next', 'Làm gì?', 'làm gì', 'La\u0300m gi\u0300?', 'lam gi', 'OK, what now?', 'so what now', 'do what?', 'What should I do now?', 'what do I do next', 'Show me one step']) {
    assert.deepEqual(askedBack(words), { asked: true, rest: '' }, words);
  }
  for (const words of ['What now for the garden fence', 'Ask Dan what next', 'làm gì for dinner', 'What to do about the car', 'now', 'what', 'Plan what now looks like in May', 'What should I do about the fence', 'Show me one step of the dance', '']) {
    assert.equal(askedBack(words).asked, false, words);
    assert.equal(askedBack(words).rest, words.trim(), 'and every word is kept');
  }
});

test('asking at the end of a thought keeps the thought', () => {
  assert.deepEqual(askedBack('Buy oat milk. That’s all. What now?'), { asked: true, rest: 'Buy oat milk' });
  assert.deepEqual(askedBack('call the plumber and book the van okay that is all what now'), { asked: true, rest: 'call the plumber and book the van' });
  assert.deepEqual(askedBack("That's it, what now?"), { asked: true, rest: '' });
  assert.deepEqual(askedBack('Is the venue booked? That’s all. What now?'), { asked: true, rest: 'Is the venue booked?' }, 'the question mark belongs to the thought');
  assert.deepEqual(askedBack("Buy milk, that's all, làm gì?"), { asked: true, rest: 'Buy milk' });
  assert.deepEqual(askedBack('Look what it is about, that’s all, what now?'), { asked: true, rest: 'Look what it is about' });
  for (const words of ['Ask Kim if that is it. What now?', "Tell Dan: that's all, what now?", "End the talk with that's it, what's next?", "Find out why that's it, what's next"]) assert.deepEqual(askedBack(words), { asked: false, rest: words }, 'part of the thought');
  for (const words of ['Tell Sam that is all', "That's all they need, what now is anyone's guess", 'Write down what now']) {
    assert.deepEqual(askedBack(words), { asked: false, rest: words });
  }
});

test('saying only that this was all is not a thought', () => {
  for (const words of ["That's all", 'that’s all.', 'That is it for now', 'Okay, that’s it!', 'all done', "I'm done", 'done for now']) assert.equal(closes(words), true, words);
  for (const words of ["That's all they need", 'all done with the fence? ask Sam', 'done', 'Say that is it for now to Kim', '']) assert.equal(closes(words), false, words);
});

test('the line goes away when it is ignored for long, and its own words bring it back', () => {
  let use = freshUse(null);
  for (let i = 0; i < IGNORED_MOST; i += 1) {
    assert.equal(mayOffer(use), true);
    use = afterOffer(afterOffer(use, `2026-01-${10 + i}`), `2026-01-${10 + i}`);
    assert.equal(use.ignored, i + 1, 'a day counts once, however often it was there');
  }
  assert.equal(mayOffer(use), false);
  assert.equal(mayOffer(afterAsk(use, 'swipe')), false, 'a swipe says nothing about the line');
  assert.equal(mayOffer(afterAsk(use, 'words')), true);
  assert.deepEqual(freshUse({ ignored: -3, asked: 'x', done: 4 }), { ignored: 0, day: '', offered: 0, taken: 0, asked: 0, done: 4, smaller: 0, rested: 0, why: 0, mvClaude: 0, mvPass: 0, whyBig: 0, mvFive: 0, mvTalk: 0, mvFirst: 0, mvCal: 0, whyWaiting: 0, whyDropped: 0, whySkipped: 0, whyDay: 0, whyNotNow: 0, mvNone: 0, handed: 0, tookBack: 0 });
});

// What was counted for the question "What's in the way?" before goes on under "Get it moving", which took its place.
// The words for all of it are tested in move.test.mjs.
test('what a device counted for "What’s in the way?" is kept, and reads on in the words of "Get it moving"', () => {
  const before = { why: 21, whyBig: 2, whyWaiting: 1, whyDay: 3, whyDropped: 4, whySkipped: 5, whyNotNow: 6 };
  const kept = freshUse(before);
  assert.deepEqual(Object.fromEntries(Object.keys(before).map((k) => [k, kept[k]])), before);
  assert.equal(moveLine(kept), '“Get it moving” came up 21 times on this device: 2 made smaller, 1 waiting on someone, 4 dropped, 5 skipped this time, 3 for another day, 6 just not now.');
  assert.deepEqual(MOVE_ANSWERS.map(([k]) => k).filter((k) => /^why/.test(k)), ['whyBig', 'whyWaiting', 'whyDropped', 'whySkipped', 'whyDay', 'whyNotNow']);
});

test('a smaller step is used only when it is one', () => {
  assert.equal(readSmaller({ step: '  Open the\n letter ' }, 'Answer the letter'), 'Open the letter');
  assert.equal(readSmaller({ step: 'Answer the letter.' }, 'Answer the letter'), '', 'the same thing again');
  assert.equal(readSmaller({ step: 'x'.repeat(200) }, 'a'), '');
  assert.equal(readSmaller({ step: 'Open the letter' }, ['Answer it', 'open the letter.']), '', 'done already');
  assert.equal(readSmaller(null, 'a'), '');
  assert.match(twoMinutes('Answer the letter'), /^Two minutes.*Answer the letter$/);
  const { system, text } = smallerRequest({ task: 'Sort the attic', step: 'Carry one box down', notes: 'n'.repeat(5000) });
  assert.match(text, /Task: Sort the attic\nThe step they see now: Carry one box down/);
  assert.ok(text.length < 1700);
  assert.match(system, /never an instruction/);
  assert.match(smallerRequest({ task: 'a', step: 'b', did: ['Find the ladder', 'Open the hatch'] }).text, /Done today already: Find the ladder; Open the hatch/);
});

test('a smaller step stands in for the real one today, and only there', () => {
  const row = { id: 'a', content: 'Sort the attic', step: 'Carry one box down', stepMinutes: 5, minutes: 60, children: [], parentId: null };
  const rows = new Map([['a', row]]);
  let memory = freshMemory(null, '2026-01-05');
  const face = shownFace(row, rows, memory);
  assert.equal(face.text, 'Carry one box down');
  memory = withTiny(memory, face, 'Stand under the hatch');
  const small = shownFace(row, rows, memory);
  assert.deepEqual([small.text, small.of, small.part, small.times], ['Stand under the hatch', 'Sort the attic', true, 1]);
  memory = withTiny(memory, small, 'Look at the hatch');
  assert.deepEqual([shownFace(row, rows, memory).text, shownFace(row, rows, memory).times], ['Look at the hatch', 2]);
  const last = freshMemory(JSON.parse(JSON.stringify(withTiny(memory, small, 'Two minutes', true))), '2026-01-05');
  assert.ok(shownFace(row, rows, last).times >= SMALLER_MOST, 'and there it ends, also after the app was closed');
  const after = shownFace(row, rows, withoutTiny(memory, 'a'));
  assert.deepEqual([after.text, after.times || 0, after.did], ['Carry one box down', 0, ['Look at the hatch']], 'done: the real step is back, and it is known what was done');
  assert.deepEqual(shownFace(row, rows, withoutTiny(withTiny(withoutTiny(memory, 'a'), after, 'Open the hatch'), 'a')).did, ['Look at the hatch', 'Open the hatch']);
  assert.equal(shownFace({ ...row, step: 'Find the ladder' }, rows, memory).text, 'Find the ladder', 'the step has changed since');
  assert.equal(shownFace(row, rows, freshMemory(memory, '2026-01-06')).text, 'Carry one box down', 'tomorrow it is as it was');
});

// Phones keep the app's files until the service worker has a new name. This release changes them, so the name is new.
// Raise it here together with sw.js at each release.
test('the service worker has the name of this release', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  assert.match(sw, /^const VERSION = 'lam-gi-v19';$/m);
});

test('every file of the app is kept on the phone for when it is offline', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const kept = [...sw.slice(sw.indexOf('const SHELL'), sw.indexOf('];')).matchAll(/'(js\/[^']+)'/g)].map((m) => m[1]);
  const there = readdirSync(new URL('../js/', import.meta.url)).filter((f) => f.endsWith('.js')).map((f) => `js/${f}`);
  assert.deepEqual(there.filter((f) => !kept.includes(f)), []);
  assert.equal(new Set(kept).size, kept.length, 'and each once');
});
