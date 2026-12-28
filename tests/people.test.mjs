// "Pass it to someone": how a name, a number and an address are read, who is kept, what the link to a message holds,
// and the line in the notes that says who has a task. Everybody here is made up.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { derive, ownNotes, passedLine, passedTo, waitsOn, waitsSince } from '../js/core.js';
import { calendarEvent, placeFor } from '../js/move.js';
import { IN_VIEW, NAME_MOST, messageTo, readPeople, readPerson, wayWords, withPerson } from '../js/people.js';

const read = (name, how, to) => {
  const { person, box, problem } = readPerson({ name, how, to });
  return person ? `${person.name} | ${person.how} | ${person.to}` : `${box}: ${problem}`;
};

// ---------- the form ----------

test('a number is taken the way people write it, and kept as digits', () => {
  for (const [written, kept] of [
    ['555 010 0123', '5550100123'],
    ['(555) 010-0123', '5550100123'],
    ['555.010.0123', '5550100123'],
    ['555\u2013010\u20130123', '5550100123'],
    ['+1 (555) 010-0123', '+15550100123'],
    ['001 555 010 0123', '+15550100123'],
    ['+44 (0)20 5550 1234', '+442055501234'],
    ['\u202a+1 555 010 0123\u202c', '+15550100123'], // copied out of the contacts of a phone, with signs nobody sees
    ['tel:+15550100123', '+15550100123'],
    ['plus 1 555 010 0123', '+15550100123'], // said out loud
    ['\uff15\uff15\uff15\uff10\uff11\uff10\uff10\uff11\uff12\uff13', '5550100123'],
  ]) assert.equal(read('Ms X', 'text', written), `Ms X | text | ${kept}`, written);
});

test('the 0 of a number at home stays at home, and goes behind a country code where it is not dialled from abroad', () => {
  const said = (written) => read('Ms X', 'text', written).split(' | ')[2];
  for (const [written, kept] of [
    ['(0)20 5550 1234', '02055501234'], // no country code in front: it is part of the number
    ['(0)90 555 0123', '0905550123'],
    ['020 5550 1234', '02055501234'],
    ['+44 (0)20 5550 1234', '+442055501234'],
    ['+44 (020) 5550 1234', '+442055501234'],
    ['+44 020 5550 1234', '+442055501234'],
    ['(+44) (0)20 5550 1234', '+442055501234'],
    ['0044 020 5550 1234', '+442055501234'],
    ['0044 (0)20 5550 1234', '+442055501234'],
    ['+44 20 5550 1234', '+442055501234'],
    ['+84 (0)90 555 0123', '+84905550123'],
    ['+84 (090) 555 0123', '+84905550123'],
    ['+84 090 555 0123', '+84905550123'],
    // In brackets the number says so itself, behind any other code as well.
    ['+41 (0)44 555 01 23', '+41445550123'],
    ['00353 (0)1 555 0123', '+35315550123'],
    // Without brackets nobody knows: a 0 there can belong to the number. Behind 39 it always does.
    ['+41 044 555 01 23', '+410445550123'],
    ['+39 06 5550 1234', '+390655501234'],
    ['+39 (0)6 5550 1234', '+390655501234'],
    ['0039 (06) 5550 1234', '+390655501234'],
    ['+1 555 010 0123', '+15550100123'],
  ]) assert.equal(said(written), kept, written);
  for (const code of [44, 49, 33, 31, 61, 62, 63, 60, 64, 66, 81, 82, 84]) {
    assert.equal(said(`+${code} 0555 0123`), `+${code}5550123`, String(code));
    // What was kept reads the same the next time.
    assert.equal(said(said(`+${code} 0 0555 0123`)), `+${code}5550123`, String(code));
  }
  assert.equal(read('Ms X', 'whatsapp', '+44 (020) 5550 1234'), 'Ms X | whatsapp | +442055501234');
});

test('what is no number is turned down, with a few words on what is wrong', () => {
  const said = (to, how = 'text') => read('Ms X', how, to);
  assert.equal(said(''), 'to: The phone number is missing.');
  assert.equal(said('   '), 'to: The phone number is missing.');
  for (const to of ['the office', '555 010 0123 ext 4', '555 010 0123, 555 010 0124', '5550100123&body=x', '555;010;0123', '*21*5550100123#', '+555+0100123', 'x@example.com', '555010012\u0663']) assert.equal(said(to), 'to: That is not a phone number.', to);
  // A slash stands between two numbers, and the two together would be a third one.
  for (const to of ['555 0100 / 555 0101', '555 0100/555 0101', '+1 555 010 0123/24', '555 0100 (/) 555 0101', '555\uff0f0100123']) assert.equal(said(to), 'to: Write one number only.', to);
  assert.equal(said('/5550100123'), 'to: That is not a phone number.');
  assert.equal(said('555 01'), 'to: That number is too short.');
  assert.equal(said('5550100123555010'), 'to: That number is too long.');
  assert.equal(said('+5550100123555010'), 'to: That number is too long.');
  // Without a country code no number is that long: these are two, and the two together would be a third one.
  for (const to of ['555-0100 555-0101', '555 010 0123 555 010 0124', '5550100123555']) assert.equal(said(to), 'to: That number is too long.', to);
  assert.equal(said('555010012355'), 'Ms X | text | 555010012355');
  assert.equal(said('+555010012355501'), 'Ms X | text | +555010012355501');
  assert.equal(said('+0555 010 0123'), 'to: No country code begins with 0.');
  // WhatsApp opens nobody without the country code, so it asks for it. A text does not need it.
  assert.equal(said('555 010 0123', 'whatsapp'), 'to: WhatsApp needs the country code in front, like +1 or +44.');
  assert.equal(said('+1 555 010 0123', 'whatsapp'), 'Ms X | whatsapp | +15550100123');
});

test('an email address: one, whole, and also when it was said out loud', () => {
  const said = (to) => read('Mr Y', 'email', to);
  assert.equal(said(' y.last+list@mail.example.com '), 'Mr Y | email | y.last+list@mail.example.com');
  assert.equal(said('office at example dot com'), 'Mr Y | email | office@example.com');
  assert.equal(said('mailto:y@example.com'), 'Mr Y | email | y@example.com');
  assert.equal(said(''), 'to: The email address is missing.');
  for (const to of ['y', 'y@', '@example.com', 'y@example', 'y@example.com, x@example.com', 'y@example.com?cc=x@example.com', 'y@example.com&body=x', 'Mr Y <y@example.com>', 'y@@example.com', '555 010 0123']) assert.equal(said(to), 'to: That is not an email address.', to);
});

test('a name: any signs, one line, not a number and not too long; and a way to reach them has to be chosen', () => {
  const said = (name) => read(name, 'text', '5550100123');
  assert.equal(said('  Ms \n X '), 'Ms X | text | 5550100123');
  assert.equal(said('Y "the <b>Fixer</b>" O\u2019X & co'), 'Y "the <b>Fixer</b>" O\u2019X & co | text | 5550100123');
  assert.equal(said('\u202eMs X\u202c\u200b'), 'Ms X | text | 5550100123', 'signs that turn the writing round are left out');
  assert.equal(said('Ms X \ud83d\ude42'), 'Ms X \ud83d\ude42 | text | 5550100123');
  assert.equal(said('Ms X \ud83d'), 'Ms X | text | 5550100123', 'half an emoji would break the link');
  assert.equal(said(''), 'name: Write a name first.');
  assert.equal(said('\u200b \u202e'), 'name: Write a name first.');
  // It goes into the notes of the task, so a number or an address must not come along with it.
  for (const name of ['Ms X 555 010 0123', 'x@example.com', 'Ms X on 2026-12-27', 'https://example.com']) assert.equal(said(name), 'name: Only the name goes here. The number or address goes below.', name);
  assert.equal(said('X'.repeat(NAME_MOST)), `${'X'.repeat(NAME_MOST)} | text | 5550100123`);
  assert.equal(said('X'.repeat(NAME_MOST + 1)), 'name: That name is too long.');
  for (const how of ['', 'fax', undefined, 'Text']) assert.equal(read('Ms X', how, '5550100123'), 'how: Tap how you reach them.');
  assert.equal(read(undefined, undefined, undefined), 'name: Write a name first.');
});

// ---------- the people on this device ----------

const X = { id: 'x', name: 'Ms X', how: 'text', to: '+15550100123', at: 10 };
const Y = { id: 'y', name: 'Mr Y', how: 'email', to: 'y@example.com', at: 20 };

test('what the device has kept is read with care: the one used last first, and nothing in it that is not a person', () => {
  assert.deepEqual(readPeople([X, Y]), [Y, X]);
  for (const odd of [null, undefined, 'x', 7, {}, { 0: X }]) assert.deepEqual(readPeople(odd), []);
  assert.deepEqual(readPeople([null, 'x', [], { ...X, id: 7 }, { ...X, id: '' }, { ...X, how: 'fax' }, { ...X, to: 'javascript:alert(1)' }, { ...Y, to: 'y' }, X, { ...Y, id: 'x' }]), [X], 'and an id counts once');
  assert.deepEqual(readPeople([{ ...X, at: 'now', extra: '<b>' }]), [{ ...X, at: 0 }]);
});

test('somebody new is added, the same number again is the same person, and a change keeps the place', () => {
  const plain = ({ name, how, to }) => ({ name, how, to });
  const Z = { name: 'Ms Z', how: 'whatsapp', to: '+15550100124' };
  assert.deepEqual(withPerson([Y, X], Z, { at: 30, fresh: 'z' }), [{ id: 'z', ...Z, at: 30 }, Y, X]);
  // Used again: first in the list, and not twice in it.
  assert.deepEqual(withPerson([Y, X], plain(X), { at: 30, fresh: 'new' }), [{ ...X, at: 30 }, Y]);
  // The same number under another name: the name that was written last counts.
  assert.deepEqual(withPerson([Y, X], { ...plain(X), name: 'X from the shop' }, { at: 30, fresh: 'new' }), [{ ...X, name: 'X from the shop', at: 30 }, Y]);
  // The same number reached another way is one more line: a tap on it opens another app.
  assert.equal(withPerson([Y, X], { ...plain(X), how: 'whatsapp' }, { at: 30, fresh: 'new' }).length, 3);
  // Changed in the Ledger: the same one, where it was.
  assert.deepEqual(withPerson([Y, X], { ...plain(X), to: '5550100199' }, { id: 'x' }), [Y, { ...X, to: '5550100199' }]);
  // Changed into one that is there already: one is left.
  assert.deepEqual(withPerson([Y, X], plain(Y), { id: 'x' }), [{ ...Y, id: 'x', at: 10 }]);
  assert.equal(wayWords(X), 'Text, +15550100123');
  assert.equal(IN_VIEW, 4);
});

// ---------- the message ----------

test('the link opens a message to that person with the words of the task in it, and nothing else', () => {
  const words = 'Order "12 chairs" & tables, 50% off #1? A+B';
  const text = new URL(messageTo(X, words).replace('?&', '?'));
  assert.equal(text.protocol, 'sms:');
  assert.equal(text.pathname, '+15550100123');
  assert.deepEqual([...text.searchParams], [['body', words]]);
  const wa = new URL(messageTo({ ...X, how: 'whatsapp' }, words));
  assert.equal(`${wa.origin}${wa.pathname}`, 'https://wa.me/15550100123');
  assert.deepEqual([...wa.searchParams], [['text', words]]);
  // A mail has them as its subject, and nothing written in it.
  const mail = new URL(messageTo(Y, words));
  assert.equal(`${mail.protocol}${mail.pathname}`, 'mailto:y@example.com');
  assert.deepEqual([...mail.searchParams], [['subject', words]]);
  assert.ok(!/[ "<>]/.test(messageTo(Y, words) + messageTo(X, words)), 'every sign that could end the link is written another way');
  // Signs in an address stay in the address.
  assert.ok(messageTo({ ...Y, to: "o'x+1%@example.com" }, words).startsWith("mailto:o'x%2B1%25@example.com?subject="));
});

test('a link in the title goes along as words, and half an emoji breaks nothing', () => {
  assert.equal(messageTo(X, 'Fill in [the form](https://example.com/f?a=1&b=2)'), 'sms:+15550100123?&body=Fill%20in%20the%20form');
  assert.equal(messageTo(X, 'Buy cake \ud83c'), 'sms:+15550100123?&body=Buy%20cake');
  assert.equal(messageTo(X, 'https://example.com/f?a=1&b=2'), 'sms:+15550100123?&body=https%3A%2F%2Fexample.com%2Ff%3Fa%3D1%26b%3D2');
});

test('people.js keeps to itself: no page, no storage and no network in it, and nothing that sends reads the people', async () => {
  const source = async (file) => (await readFile(new URL(`../js/${file}`, import.meta.url), 'utf8')).replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/fetch|XMLHttpRequest|localStorage|document\.|window\.|sendBeacon/.test(await source('people.js')));
  // Only the app itself knows the key of the storage. What talks to GitHub, to Claude or to other devices does not.
  for (const file of ['data.js', 'sheet.js', 'github.js', 'sync.js', 'assistant.js', 'triage.js', 'todoist.js', 'demo.js', 'space.js', 'card.js', 'one.js', 'move.js', 'core.js', 'check.js']) assert.ok(!/keel\.people|people\.js/.test(await source(file)), file);
});

test('an address with brackets in it goes with the link it belongs to, in the message and on the calendar', () => {
  for (const [written, said] of [
    ['Read [the page](https://example.com/a_(b)) now', 'Read the page now'],
    ['Read [the page](https://example.com/a_(b)_c) now (or later)', 'Read the page now (or later)'],
    ['Read [one](https://example.com/a_(b)) and [two](https://example.com/c) now', 'Read one and two now'],
    ['Read [the page](https://example.com/a_(b_(c))) now', 'Read the page now'],
    ['Read ([the page](https://example.com/a)) now', 'Read (the page) now'],
    ['Read [the page](https://example.com/a_(b) now', 'Read the page now'], // one bracket is missing
    ['Read [the page] (twice)', 'Read [the page] (twice)'],
  ]) {
    assert.equal(decodeURIComponent(messageTo(X, written).split('body=')[1]), said, written);
    const event = new URL(calendarEvent({ step: written, title: `For ${written}` })).searchParams;
    assert.deepEqual([event.get('text'), event.get('details')], [said, `For ${said}`], written);
  }
});

// ---------- the line in the notes ----------

const NOW = new Date(2026, 11, 27, 14, 5);

test('one line in the notes says who has it and since when, and the last one counts', () => {
  assert.equal(passedLine('', 'Ms X', NOW), 'Passed to Ms X on 2026-12-27');
  assert.deepEqual(passedTo('Passed to Ms X on 2026-12-27'), { name: 'Ms X', day: '2026-12-27' });
  assert.deepEqual(passedTo('Their words\n\nPassed to Ms X on 2026-12-24\n\nmore words\n\nPassed to Mr Y on 2026-12-27'), { name: 'Mr Y', day: '2026-12-27' });
  assert.deepEqual(passedTo('Passed to Ms X on the phone on 2026-12-27'), { name: 'Ms X on the phone', day: '2026-12-27' });
  // Words of their own are not such a line.
  for (const notes of ['', null, undefined, 'I passed to Ms X on 2026-12-27', 'Passed to Ms X on Friday', 'Passed to Ms X on 2026-12-27, she said yes', 'Passed to  on 2026-12-27']) assert.equal(passedTo(notes), null, String(notes));
});

test('the same line is not written twice in a row, and one that stands further up gets the time', () => {
  const x = 'Passed to Ms X on 2026-12-27';
  const y = 'Passed to Mr Y on 2026-12-27';
  assert.equal(passedLine(x, 'Ms X', NOW), '', 'the notes say it already');
  assert.equal(passedLine(`${x}\n\n${y}`, 'Ms X', NOW), `${x} at 14:05`, 'otherwise Mr Y would stand for it');
  assert.deepEqual(passedTo(`${x}\n\n${y}\n\n${x} at 14:05`), { name: 'Ms X', day: '2026-12-27' });
  assert.equal(passedLine('Passed to Ms X on 2026-12-24', 'Ms X', NOW), x);
  // Waiting again, on somebody who was not named: the name from before is over.
  assert.equal(passedLine(x, '', NOW), 'Waiting on someone since 2026-12-27');
  assert.deepEqual(passedTo(`${x}\n\nWaiting on someone since 2026-12-28`), { name: '', day: '2026-12-28' });
});

test('the lists read it for as long as the task waits, and before the name in the title', () => {
  const task = (o) => ({ id: 't', content: 'Waiting on Lena to send the form', status: 'open', checked: false, labels: ['work', 'waiting'], due: { date: '2026-12-30' }, description: '', added_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-20T10:00:00Z', ...o });
  const row = (o) => derive([task(o)], '2026-12-27').get('t');
  const passed = 'Passed to Ms X on 2026-12-24';
  assert.equal(waitsOn(row({ description: passed })), 'Ms X');
  assert.equal(waitsSince(row({ description: passed })), 'Dec 24');
  assert.equal(waitsOn(row({})), 'Lena');
  assert.equal(waitsSince(row({})), 'Dec 20');
  assert.equal(waitsOn(row({ description: `${passed}\n\nWaiting on someone since 2026-12-26` })), 'Lena', 'no name in the notes: the one in the title, as before');
  assert.equal(row({ description: passed, labels: ['work'], content: 'Book the hall' }).passed, null, 'not waiting any more');
});

test('the line in the notes is never taken for a number to call or a place to open', () => {
  for (const notes of ['Passed to Ms X on 2026-12-27', 'Passed to Ms X on 2026-12-27 at 14:05', 'Waiting on someone since 2026-12-27']) assert.equal(placeFor({ step: 'Call the shop', title: 'Shop', notes }), null, notes);
  // The app keeps numbers and addresses out of the name. In the sheet anybody can write one there.
  for (const notes of ['Passed to Ms X, phone 555 010 0123 on 2026-12-27', 'Passed to https://example.com/x on 2026-12-27']) assert.equal(placeFor({ step: 'Call the shop', title: 'Shop', notes }), null, notes);
  assert.equal(placeFor({ step: 'Call the shop', title: 'Shop', notes: 'Phone 555 010 0123\n\nPassed to Ms X on 2026-12-27' }).href, 'tel:5550100123', 'their own words count');
});

test('nothing is guessed from those lines: not the side a task is on, and not a Claude session', () => {
  const lines = ['Passed to Bill Dentist on 2026-12-27', 'Passed to Bill Dentist on 2026-12-27 at 14:05', 'Waiting on someone since 2026-12-27'];
  assert.equal(ownNotes(`Their words\n\n${lines.join('\n\n')}\nMore words`).replace(/\n+/g, '\n'), 'Their words\nMore words');
  assert.deepEqual([ownNotes(''), ownNotes(null), ownNotes('Passed to Bill Dentist on Friday')], ['', '', 'Passed to Bill Dentist on Friday'], 'their own words stay');
  const row = (description) => derive([{ id: 't', content: 'Order the chairs', status: 'open', checked: false, labels: ['waiting'], due: { date: '2026-12-30' }, description, added_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-20T10:00:00Z' }], '2026-12-27').get('t');
  assert.equal(row('For the dentist').area, 'personal', 'their own words count, as before');
  for (const line of lines) assert.deepEqual([row(line).area, row(line).areaGuessed], ['work', true], line);
  assert.equal(row('Passed to open Bills project say "hi" on 2026-12-27').claude, null);
  assert.equal(row('Passed to Bill Dentist on 2026-12-27').passed.name, 'Bill Dentist', 'the name is still read');
});
