// "Get it moving": the rules behind the buttons. Which place a step opens, what goes into a calendar link, the five
// minutes, and what the app may and may not do with a task that was handed to Claude.

import test from 'node:test';
import assert from 'node:assert/strict';
import { derive } from '../js/core.js';
import { pickCard, freshMemory } from '../js/card.js';
import { COLUMNS, applyOp, fromCsv, toCsv } from '../js/sheet.js';
import { MOVE_ANSWERS, freshUse, handLine, moveLine, readSmaller } from '../js/one.js';
import { FIVE, HANDED, NOT_TAKEN_AFTER, SAID_MOST, addressIn, before, calendarEvent, clockWords, handedWords, leftOf, linkIn, notTaken, phoneIn, placeFor, planLink, readHanded, canHand, canPass, talkRequest, withClaude } from '../js/move.js';

const TODAY = '2026-12-24';
const AT = `${TODAY}T10:00:00.000Z`;
const P = { urgent: 40, impact: 50, focus: 25, act: 90, work: 90, weight: 20, sure: 80, loss: 10, clock: 'flat', on: TODAY };
const item = (id, o = {}) => ({
  id, content: o.content || id, status: 'open', checked: false, labels: o.labels || ['work'], at: { ...P, ...(o.at || {}) }, parent_id: o.parent || null, child_order: o.order || 0,
  due: { date: TODAY, string: '', is_recurring: false }, deadline: null, duration: null, step: o.step || '', step_minutes: 0, bundle: '', fixed: false, why: '', description: o.notes || '', comments: '',
  added_at: AT, updated_at: o.changed || AT, finished_at: null, handed: o.handed || '', handed_link: o.link || '',
});
// The address a Claude session writes into the list. Kept as its own copy here: the pickup is not part of this repository.
const SESSION = /^https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]{10,60}$/;
const LINK = 'https://claude.ai/code/session_01AbCdEfGhJkLmNpQrStUv';

// ---------- the place where the step is done ----------

test('a step opens one place at most, and only when its words make it plain', () => {
  const place = (step, title = 'Spring party', notes = '') => {
    const p = placeFor({ step, title, notes });
    return p ? `${p.say} ${p.href}` : null;
  };
  // Mail: the word for it, with the task as the subject and nothing else. No address is made up.
  assert.equal(place('Email the caterer the headcount', 'Book the caterer'), 'Open Mail mailto:?subject=Book%20the%20caterer');
  assert.equal(place('Send an e-mail to the landlord'), 'Open Mail mailto:?subject=Spring%20party');
  assert.equal(place('Reply to the emails from the school'), 'Open Mail mailto:?subject=Spring%20party');
  assert.equal(place('Emailing the team the notes', 'Notes & plans: "Q1" 50%'), 'Open Mail mailto:?subject=Notes%20%26%20plans%3A%20%22Q1%22%2050%25', 'every sign in the subject is written so that it stays in the subject');
  assert.equal(place('Mail the parcel to the tailor'), null, 'post is not e-mail');
  assert.equal(place('Read the female lead’s lines'), null, 'a word that only has the letters in it');
  // A call: the word and a number, from the step first, then the task, then the notes.
  assert.equal(place('Call the print shop on 555 010 7788'), 'Call tel:5550107788');
  assert.equal(place('Phone the venue', 'Venue +1 (555) 010-2030'), 'Call tel:+15550102030');
  assert.equal(place('Call the dentist', 'Dentist', 'Front desk: 555.010.4455, ask for the morning'), 'Call tel:5550104455');
  assert.equal(place('Call the print shop on 555 010 7788', 'Old number 555 010 0000'), 'Call tel:5550107788', 'the step comes first');
  assert.equal(place('Call the print shop about the banner'), null, 'no number, no button: none is guessed');
  assert.equal(place('Recall what the plumber said', 'Plumber 555 010 7788'), null, 'a word that only has the letters in it');
  assert.equal(place('Look up the venue', 'Venue 555 010 2030'), null, 'a number without the word for a call opens nothing');
  // A text: the step says so.
  assert.equal(place('Text the neighbour about the keys'), 'Text sms:');
  assert.equal(place('Message the coach the new time'), 'Text sms:');
  assert.equal(place('Send a text to the sitter'), 'Text sms:');
  assert.equal(place('Send the message to the group'), 'Text sms:');
  assert.equal(place('Fix the text on the banner'), null);
  assert.equal(place('Read the message from the bank'), null);
  // A web address: in the step before anything else, and from the task or the notes when nothing else fits.
  assert.equal(place('Fill in the form at https://example.org/forms/7.'), 'Open the link https://example.org/forms/7');
  assert.equal(place('Email the form (https://example.org/f?a=1&b=2) to the office'), 'Open the link https://example.org/f?a=1&b=2', 'an address in the step wins over its other words');
  assert.equal(place('Pay the invoice', 'Invoice', 'Portal: https://example.org/pay'), 'Open the link https://example.org/pay');
  assert.equal(place('Email the office', 'Office', 'https://example.org/later'), 'Open Mail mailto:?subject=Office', 'what the step says comes before an address in the notes');
  assert.equal(place('Water the plants'), null);
  assert.equal(place(''), null);
});

test('a web address is read whole and nothing else is', () => {
  assert.equal(linkIn('see https://example.org/a_(b), then go'), 'https://example.org/a_(b)');
  assert.equal(linkIn('(https://example.org/x)'), 'https://example.org/x');
  assert.equal(linkIn('[the form](https://example.org/x?y=1)!'), 'https://example.org/x?y=1');
  assert.equal(linkIn('http://example.org'), 'http://example.org');
  assert.equal(linkIn('example.org/x and www.example.org'), '', 'only with http in front');
  assert.equal(linkIn('javascript:alert(1) data:text/html,x ftp://example.org'), '');
  assert.equal(linkIn('https://localhost/x https://x'), '', 'not a name on the web');
  assert.equal(linkIn(''), '');
  assert.equal(linkIn(null), '');
});

// Every line is a step, what it opens, and the notes of its task where they matter. When a rule is not sure there is
// no button: a missing one is better than a wrong one.
const NOTHING = null;
const table = (rows) => {
  for (const [step, opens, notes = '', title = 'Spring party'] of rows) {
    const p = placeFor({ step, title, notes });
    assert.equal(p && p.href, opens, `${step}${notes ? ` | ${notes}` : ''}`);
  }
};
const MAIL = 'mailto:?subject=Spring%20party';

test('Open Mail is for a mail to write, not for one that is there, and an address in the step goes along', () => {
  table([
    ['Read the email from the bank', NOTHING],
    ['Delete old emails', NOTHING],
    ['Find the sitter’s email address', NOTHING],
    ['Check the email to the office', NOTHING],
    ['Check the draft and email it to the office', NOTHING],
    ['Search for the email with the receipt', NOTHING],
    ['Unsubscribe from the shop’s emails', NOTHING],
    ['Send the email address to the team', NOTHING],
    ['Email from the school: put the day on the wall', NOTHING],
    ['Clean up the email list', NOTHING],
    ['Decide what the email should say', NOTHING],
    ['Send the parcel and print the email', NOTHING],
    ['Ask the sitter to email the school', NOTHING],
    ['Email the office', MAIL],
    ['Find the headcount, then email the office', NOTHING],
    ['Count the guests, then email the office', MAIL],
    ['Remember to email the office', MAIL],
    ['Open Mail and start an email to the caterer', MAIL],
    ['Send the print shop a short email', MAIL],
    ['Type the first line of the email to the landlord', MAIL],
    ['Answer the emails from the school', MAIL],
    ['Email office@example.com the headcount', 'mailto:office@example.com?subject=Spring%20party'],
    ['Write an email to Front.Desk+party@mail.example.com.', 'mailto:Front.Desk%2Bparty@mail.example.com?subject=Spring%20party'],
    ['Email office@example.com and venue@example.com', MAIL],
    ['Email the office', MAIL, 'office@example.com'],
    ['Email the form to office@example.com', 'mailto:office@example.com?subject=Spring%20party'],
    ['Send the guest list by email to office@example.com', 'mailto:office@example.com?subject=Spring%20party'],
    ['Email the caterer (office@example.com)', 'mailto:office@example.com?subject=Spring%20party'],
    // What the mail is about is not who it is for.
    ['Email the caterer that office@example.com bounced', MAIL],
    ['Email the caterer the florist\u2019s address, office@example.com', MAIL],
    ['Email the caterer, cc office@example.com', MAIL],
    ['Email about office@example.com', MAIL],
    ['Email the team, not office@example.com', MAIL],
    ['Email 3 people about office@example.com', MAIL],
  ]);
  assert.equal(addressIn('office@example.com, or Office@Example.com'), 'office@example.com', 'the same one twice is one');
  assert.equal(addressIn('one@example.com two@example.com'), '', 'with two of them it is not plain who it is for');
  assert.equal(addressIn('@home a@b office@example'), '');
  assert.equal(addressIn(null), '');
});

test('Text has the number that stands in the step, and only that one', () => {
  table([
    ['Text the sitter 0903 123 456', 'sms:0903123456'],
    ['Text +1 555 010 7788 that we are late', 'sms:+15550107788'],
    ['Text the sitter', 'sms:', '0903 123 456'],
    ['Text 0903 123 456 the time', 'sms:0903123456'],
    ['Send a text to 0903 123 456', 'sms:0903123456'],
    // What the text is about is not who it is for.
    ['Text the sitter the plumber\u2019s number 0903 123 456', 'sms:'],
    ['Text the sitter: the plumber is on 0903 123 456', 'sms:'],
    ['Text the sitter to call 0903 123 456', 'sms:'],
    ['Text the sitter about 0903 123 456', 'sms:'],
    ['Message the sitter: transfer to 0071000123456', 'sms:'],
    ['Text the sitter at 10 30 on 28 12 2026', 'sms:'],
    ['Message from the bank: read it', NOTHING],
    ['Text for the banner', NOTHING],
    ['Proofread the text', NOTHING],
    ['Answer the message', NOTHING],
    ['Send the text for the flyer to the print shop', NOTHING],
  ]);
});

test('Call is for a step that says to call, with a number that is plainly a phone number', () => {
  table([
    // An invitation holds a link and the number of the meeting: the link wins, and that number is never dialled.
    ['Join the Zoom call', 'https://us02web.zoom.us/j/81234567890', 'https://us02web.zoom.us/j/81234567890\nMeeting ID: 812 3456 7890'],
    ['Call into the meeting', 'https://us02web.zoom.us/j/81234567890', 'https://us02web.zoom.us/j/81234567890\nMeeting ID: 812 3456 7890'],
    ['Call the venue', 'https://example.org/venue', 'https://example.org/venue or 555 010 7788'],
    ['Call the venue on 555 010 7788', 'tel:5550107788', 'https://example.org/venue'],
    ['Join the Zoom call', NOTHING, 'Meeting ID: 812 3456 7890'],
    ['Call into the meeting', NOTHING, 'Meeting ID: 812 3456 7890'],
    ['Call into the meeting, meeting number 812 3456 7890', NOTHING],
    ['Join the call on +1 555 010 7788', 'tel:+15550107788'],
    ['Join the call', NOTHING, '+1 555 010 7788'],
    // Dates, hours and amounts.
    ['Call the hotel 28 12 2026 10 30', NOTHING],
    ['Call the hotel 2026 12 28 10 30', NOTHING],
    ['Call the hotel 28 12 26 10 30', NOTHING],
    ['Call the hotel 20261228', NOTHING],
    ['Call the hotel 0900-1700', NOTHING],
    ['Call the hotel 0903 123 456 10 30', NOTHING],
    ['Call the hotel 903 123 10 30', NOTHING],
    ['Call about 250000000 VND', NOTHING],
    ['Call the bank, 125500000 dong are missing', NOTHING],
    ['Call the bank about 125 500 000', NOTHING],
    ['Call the bank 250 000 000', NOTHING],
    ['Call the bank 125.500.000', NOTHING],
    ['Call the bank', NOTHING, 'Deposit 125 500 000'],
    ['Call the bank', NOTHING, 'Roof 125 500 000'],
    ['Call the bank', NOTHING, 'Order 5550107788, invoice no. 555 010 7788, account: 5550107788'],
    ['Call the bank', 'tel:0903123456', 'Roof 125 500 000, front desk 0903 123 456'],
    // Real numbers, the ways people write them.
    ['Call the tailor +84 (0)903 123 456', 'tel:+84903123456'],
    ['Call the tailor +84 (090) 555 0123', 'tel:+84905550123'], // the 0 of a number at home, as in people.test.mjs
    ['Call the tailor +84 090 555 0123', 'tel:+84905550123'],
    ['Call the tailor +39 06 5550 1234', 'tel:+390655501234'],
    ['Call the tailor (0)20 5550 1234', 'tel:02055501234'],
    ['Call the tailor at 84 903 123 456', 'tel:84903123456'],
    ['Call the tailor 903 123 456', 'tel:903123456'],
    ['Call 1 800 555 123', 'tel:1800555123'],
    ['Call the tailor 6123 4567', 'tel:61234567'],
    ['Call the tailor 06 12 34 56 78', 'tel:0612345678'],
    ['Call the tailor 555 123 45 67', 'tel:5551234567'],
    ['Call the tailor 0044 20 7946 0958', 'tel:00442079460958'],
    ['Call the tailor', 'tel:903123456', 'Tel: 903 123 456'],
    ['Call the tailor', 'tel:0903123456', 'Tel:0903 123 456'],
    ['Call the tailor', NOTHING, '6123 4567'],
    // Words that only look like a call to make.
    ['Charge the phone', NOTHING, 'Serial 355123456789'],
    ['Charge the phone', NOTHING, '0903 123 456'],
    ['Call it a day on the attic', NOTHING, '0903 123 456'],
    ['Call off the picnic', NOTHING, '0903 123 456'],
    ['Dial down the ads budget', NOTHING, '0903 123 456'],
    ['Join Zoom call 812 3456 7890', NOTHING],
    ['Join the call 0903 123 456', 'tel:0903123456'],
    ['Call the courier about parcel 7749 2231 0098', NOTHING],
    ['Call the bank: account ending 0123456789', NOTHING],
    ['Pay the phone bill', NOTHING, '0903 123 456'],
    ['Phone number for the tailor: ask the office', NOTHING, '0903 123 456'],
    ['Prepare for the call', NOTHING, '0903 123 456'],
    ['Call with the team', NOTHING, '0903 123 456'],
    ['Decide who to call', NOTHING, '0903 123 456'],
    ['Do not call the tailor', NOTHING, '0903 123 456'],
    ['Find the number, then call the tailor', 'tel:0903123456', '0903 123 456'],
    ['Remember to call the tailor', 'tel:0903123456', '0903 123 456'],
    ['Give the tailor a quick call', 'tel:0903123456', '0903 123 456'],
    ['Return her call', 'tel:0903123456', '0903 123 456'],
  ]);
});

test('a phone number is 9 to 12 digits, or up to 15 from abroad, and a date, an amount or a part of something longer is not one', () => {
  assert.equal(phoneIn('ring 555 010 7788 today'), '5550107788');
  assert.equal(phoneIn('+44 20 7946 0958'), '+442079460958');
  assert.equal(phoneIn('(555) 010-7788.'), '5550107788');
  assert.equal(phoneIn('0901 234 567'), '0901234567');
  assert.equal(phoneIn('+123 456 789 012 345'), '+123456789012345');
  const never = ['2026-12-27', '27.12.2026', '27-12-2026 10:30', '27-12-2026 10.30', '27.12.2026 1030', '2026-12-27 10.30', '12 34 56 78', 'pay 250.000.000 by Friday', '1 250 000', '12 345 678', 'order A1234567890', 'https://example.org/5550107788', 'room 12', '1234567890123456', '1234567890123', '+1234567890123456', '€1234567890', '1234567890%', 'ID 555 010 7788', 'x_5550107788', ''];
  for (const not of never) {
    assert.equal(phoneIn(not), '', not);
    assert.equal(phoneIn(not, { said: true }), '', `${not}, in a step that says to call`);
  }
  assert.equal(phoneIn('due 2026-12-27, call 555 010 7788'), '5550107788', 'the first that is one');
});

test('half a sign in a title, as a cut-off emoji leaves behind, breaks no address', () => {
  const half = 'Party \ud83d plan \udc4d';
  assert.equal(placeFor({ step: 'Email the caterer', title: half }).href, 'mailto:?subject=Party%20plan');
  assert.match(calendarEvent({ step: half, title: `${half} two` }, new Date('2026-12-27T09:00:00')), /text=Party%20plan&details=Party%20plan%20two&/);
  assert.equal(placeFor({ step: 'Email the caterer', title: 'Party 🎉' }).href, 'mailto:?subject=Party%20%F0%9F%8E%89', 'a whole one stays');
});

// ---------- the calendar ----------

test('the calendar link is filled in: the step, the task, and 30 minutes from the next half hour', () => {
  const link = (now, o = { step: 'Email the caterer & ask', title: 'Book the caterer' }) => calendarEvent(o, new Date(now));
  assert.equal(link('2026-12-27T14:10:20'), 'https://calendar.google.com/calendar/render?action=TEMPLATE&text=Email%20the%20caterer%20%26%20ask&details=Book%20the%20caterer&dates=20261227T143000/20261227T150000');
  assert.match(link('2026-12-27T14:30:00'), /dates=20261227T150000\/20261227T153000$/, 'on the half hour it is the next one');
  assert.match(link('2026-12-27T14:45:00'), /dates=20261227T150000\/20261227T153000$/);
  assert.match(link('2026-12-31T23:40:00'), /dates=20270101T000000\/20270101T003000$/, 'over midnight and the new year');
  assert.equal(link('2026-12-27T09:00:00', { step: 'Water the plants', title: 'Water the plants' }).includes('details='), false, 'the task is not said twice');
  assert.match(link('2026-12-27T09:00:00', { step: 'Read [the form](https://example.org/x)', title: '' }), /text=Read%20the%20form&dates=/, 'a link in the words is only its words');
  assert.ok(link('2026-12-27T09:00:00').startsWith('https://calendar.google.com/calendar/render?'), 'and it goes nowhere else');
});

// ---------- five minutes ----------

test('the five minutes are counted from when they began, whatever happened to the page in between', () => {
  const began = 1_000_000;
  assert.equal(FIVE, 300000);
  assert.equal(leftOf(began, began), FIVE);
  assert.equal(leftOf(began, began + 61000), FIVE - 61000);
  assert.equal(leftOf(began, began + FIVE), 0);
  assert.equal(leftOf(began, began + 3 * FIVE), 0, 'never less than nothing');
  assert.deepEqual([FIVE, FIVE - 1, 239001, 239000, 60000, 59999, 1000, 1, 0].map(clockWords), ['5:00', '5:00', '4:00', '3:59', '1:00', '1:00', '0:01', '0:01', '0:00']);
});

// ---------- handed to Claude ----------

test('the two columns for Claude are the last two, are always written, and a list without them is read', () => {
  assert.deepEqual(COLUMNS.slice(-3), ['Id', 'Claude', 'Claude link']);
  const rows = new Map([['a', item('a')], ['b', item('b')]]);
  const text = toCsv(rows);
  assert.ok(text.split('\n')[0].endsWith(',Id,Claude,Claude link'), 'both headers, also when no task was handed over');
  assert.deepEqual([...fromCsv(text).values()].map((t) => [t.handed, t.handed_link]), [['', ''], ['', '']]);
  // A list from before, and one saved by a device that still has the version before: it keeps a column it does not
  // know only while a cell in it is filled, and puts it behind its own.
  const head = text.split('\n')[0].split(',');
  const without = (drop) => text.split('\n').filter(Boolean).map((line) => line.split(',').filter((_, i) => !drop.includes(head[i])).join(',')).join('\n');
  assert.deepEqual([...fromCsv(without(['Claude', 'Claude link'])).values()].map((t) => [t.handed, t.handed_link]), [['', ''], ['', '']], 'neither column: nobody has anything');
  applyOp(rows, { kind: 'hand', id: 'a', createdAt: AT });
  const asked = toCsv(rows);
  const lines = asked.split('\n').filter(Boolean);
  const old = lines.map((line) => line.split(',').slice(0, -1).join(',')).join('\n');
  assert.ok(old.split('\n')[0].endsWith(',Id,Claude'), 'what the version before leaves of it: the link column is gone');
  const read = fromCsv(old);
  assert.deepEqual([read.get('a').handed, read.get('a').handed_link, read.get('b').handed], ['asked', '', '']);
  assert.equal(read.get('a').extra, undefined, 'and it is not taken for a column the app does not know');
  assert.ok(toCsv(read).split('\n')[0].endsWith(',Id,Claude,Claude link'), 'the next save from this version has both again');
  // Wherever the columns stand, and whatever stands beside them.
  const moved = fromCsv(`Claude link,Task,Status,Mine,Claude,Id\n${LINK},Plan it,open,keep me,PLAN ,x1\n`);
  assert.deepEqual([moved.get('x1').handed, moved.get('x1').handed_link, moved.get('x1').extra], ['plan', LINK, { Mine: 'keep me' }]);
  const again = toCsv(moved).split('\n');
  assert.ok(again[0].endsWith(',Id,Claude,Claude link,Mine'));
  assert.ok(again[1].endsWith(`,x1,plan,${LINK},keep me`));
});

test('what this version writes for a handed task is what a Claude session looks for, and it reads what the session writes back', () => {
  const rows = new Map([['a', item('a')]]);
  applyOp(rows, { kind: 'hand', id: 'a', createdAt: AT });
  const [head, line] = toCsv(rows).split('\n');
  const cell = Object.fromEntries(head.split(',').map((name, i) => [name, line.split(',')[i]]));
  assert.deepEqual([cell.Claude, cell['Claude link'], cell.Status, cell.Id, cell.Changed], ['asked', '', 'open', 'a', AT], 'the word, an empty link, and the cells a session finds the task by');
  // The session takes it, and writes its word and its own address.
  assert.match(LINK, SESSION);
  for (const word of ['has', 'plan', 'done']) {
    const back = fromCsv(`${head}\n${line.replace(/,asked,$/, `,${word},${LINK}`)}\n`).get('a');
    assert.deepEqual([back.handed, back.handed_link], [word, LINK]);
    const [row] = [...derive([back], TODAY).values()];
    assert.equal(planLink(row), LINK, 'an address of that shape is one the app opens');
  }
});

test('the app writes "asked" into an empty cell of an open task, and nothing else', () => {
  const rows = new Map([['a', item('a')], ['has', item('has', { handed: 'has', link: LINK })], ['odd', item('odd', { handed: 'Paused' })], ['gone', { ...item('gone'), status: 'done', checked: true }]]);
  const hand = (id, more = {}) => applyOp(rows, { kind: 'hand', id, createdAt: '2026-12-24T11:00:00.000Z', ...more });
  hand('a');
  assert.deepEqual([rows.get('a').handed, rows.get('a').handed_link, rows.get('a').updated_at], ['asked', '', '2026-12-24T11:00:00.000Z']);
  const first = rows.get('a');
  hand('a');
  assert.equal(rows.get('a'), first, 'laid on twice, it changes nothing more');
  hand('has');
  assert.deepEqual([rows.get('has').handed, rows.get('has').handed_link, rows.get('has').updated_at], ['has', LINK, AT], 'what a session wrote is not written over');
  hand('odd');
  assert.equal(rows.get('odd').handed, 'Paused', 'nor a word the app does not know');
  hand('gone');
  assert.equal(rows.get('gone').handed, '', 'a finished task is not handed over');
  hand('nobody');
  assert.equal(rows.size, 4);
  // "Take it back" empties both cells, whatever stands there, and nothing else.
  for (const id of ['a', 'has', 'odd']) {
    const was = rows.get(id);
    hand(id, { back: true });
    const { handed, handed_link: link, updated_at: changed, _pending, ...rest } = rows.get(id);
    const { handed: h0, handed_link: l0, updated_at: c0, _pending: p0, ...before0 } = was;
    assert.deepEqual([handed, link, changed], ['', '', '2026-12-24T11:00:00.000Z'], id);
    assert.deepEqual(rest, before0, `${id}: nothing else about the task changes`);
  }
  const empty = rows.get('a');
  hand('a', { back: true });
  assert.equal(rows.get('a'), empty, 'taken back twice, it changes nothing more');
  // Taken back where it still said "asked", and a session has written there since: that was not asked about, so it stays.
  for (const word of ['has', 'plan', 'done', 'Paused']) {
    rows.set('late', item('late', { handed: word, link: LINK }));
    hand('late', { back: true, saw: 'asked' });
    assert.deepEqual([rows.get('late').handed, rows.get('late').handed_link, rows.get('late').updated_at], [word, LINK, AT], word);
    // Seen as what it is, or as something a session wrote, it was asked about.
    hand('late', { back: true, saw: word === 'has' ? 'has' : 'plan' });
    assert.deepEqual([rows.get('late').handed, rows.get('late').handed_link], ['', ''], word);
  }
  for (const saw of ['asked', '']) {
    rows.set('late', item('late', { handed: 'asked', link: LINK }));
    hand('late', { back: true, saw });
    assert.deepEqual([rows.get('late').handed, rows.get('late').handed_link], ['', ''], `seen as "${saw}", and still only asked for`);
  }
  rows.delete('late');
  // A word the app does not know goes through a save as it stands.
  const kept = fromCsv(toCsv(new Map([['odd', item('odd', { handed: 'Paused' })]]))).get('odd');
  assert.deepEqual([kept.handed, kept.description], ['Paused', ''], 'and is not moved into the notes');
  assert.deepEqual(['ASKED', ' Has ', 'plan', 'Done', '', 'Paused'].map(readHanded), ['asked', 'has', 'plan', 'done', '', 'Paused']);
  assert.deepEqual(HANDED, ['asked', 'has', 'plan', 'done']);
});

test('done or dropped, a task is not with Claude any more, and Undo brings back only what the app may write', () => {
  const close = (rows, id, more = {}) => applyOp(rows, { kind: 'close', id, createdAt: '2026-12-24T12:00:00.000Z', ...more });
  const undo = (rows, was) => applyOp(rows, { kind: 'back', rows: [was], createdAt: '2026-12-24T12:00:05.000Z' });
  for (const [word, link, after] of [['asked', '', 'asked'], ['has', LINK, ''], ['plan', LINK, ''], ['done', LINK, '']]) {
    const was = item('a', { handed: word, link });
    const rows = new Map([['a', was], ['step', item('step', { parent: 'a', handed: 'asked' })]]);
    close(rows, 'a');
    assert.deepEqual([rows.get('a').status, rows.get('a').handed, rows.get('a').handed_link], ['done', '', ''], word);
    assert.deepEqual([rows.get('step').status, rows.get('step').handed], ['done', ''], 'the steps that are finished with it too');
    undo(rows, was);
    assert.deepEqual([rows.get('a').status, rows.get('a').handed, rows.get('a').handed_link], ['open', after, ''], `${word}: the word of a session and its address are never written by the app`);
  }
  // Dropped.
  const drop = new Map([['a', { ...item('a', { handed: 'plan', link: LINK }), labels: ['work', 'dropped'] }]]);
  close(drop, 'a');
  assert.deepEqual([drop.get('a').status, drop.get('a').handed, drop.get('a').handed_link], ['dropped', '', '']);
  // One that repeats moves on to its next date, and starts there with nobody having it.
  const again = new Map([['r', { ...item('r', { handed: 'done', link: LINK }), due: { date: TODAY, string: 'every day', is_recurring: true } }]]);
  close(again, 'r', { today: TODAY });
  assert.deepEqual([again.get('r').status, again.get('r').due.date, again.get('r').handed, again.get('r').handed_link], ['open', '2026-12-25', '', '']);
  // A session took it up between the finish and its Undo: what stands there now is left alone.
  const was = item('a', { handed: 'asked' });
  const rows = new Map([['a', was]]);
  close(rows, 'a');
  rows.set('a', { ...rows.get('a'), handed: 'has', handed_link: LINK });
  undo(rows, was);
  assert.deepEqual([rows.get('a').status, rows.get('a').handed, rows.get('a').handed_link], ['open', 'has', LINK]);
});

test('with Claude it is not offered as the one thing, and with a plan it is their turn again', () => {
  const now = new Date(`${TODAY}T15:00:00.000Z`);
  const pick = (items) => {
    const c = pickCard(derive(items, TODAY), { mode: 'all', today: TODAY, now, memory: freshMemory(null, TODAY) });
    return c && c.row.id;
  };
  const other = item('other', { at: { impact: 10 } });
  const top = (o) => item('top', { at: { impact: 95 }, ...o });
  assert.equal(pick([top(), other]), 'top');
  assert.equal(pick([top({ handed: 'asked', changed: `${TODAY}T14:00:00.000Z` }), other]), 'other', 'asked: it waits for a session');
  assert.equal(pick([top({ handed: 'has', link: LINK, changed: '2026-12-01T00:00:00.000Z' }), other]), 'other', 'a session has it, however long');
  assert.equal(pick([top({ handed: 'plan', link: LINK }), other]), 'top');
  assert.equal(pick([top({ handed: 'done', link: LINK }), other]), 'top');
  assert.equal(pick([top({ handed: 'Paused' }), other]), 'top', 'a word the app does not know hides nothing');
  assert.equal(pick([top({ handed: 'asked' })]), null, 'and nothing is put in its place');
  // Asked a day ago and nothing has touched it since: no session picked it up, so it comes up again and says so.
  const row = (o) => [...derive([item('t', o)], TODAY).values()][0];
  const before0 = new Date(now.getTime() - NOT_TAKEN_AFTER).toISOString();
  const older = new Date(now.getTime() - NOT_TAKEN_AFTER - 1000).toISOString();
  assert.deepEqual([notTaken(row({ handed: 'asked', changed: before0 }), now), withClaude(row({ handed: 'asked', changed: before0 }), now)], [false, true]);
  assert.deepEqual([notTaken(row({ handed: 'asked', changed: older }), now), withClaude(row({ handed: 'asked', changed: older }), now)], [true, false]);
  assert.equal(notTaken(row({ handed: 'has', changed: older }), now), false);
  assert.equal(pick([top({ handed: 'asked', changed: older }), other]), 'top');
  assert.deepEqual(
    [row({}), row({ handed: 'asked', changed: before0 }), row({ handed: 'asked', changed: older }), row({ handed: 'has' }), row({ handed: 'plan' }), row({ handed: 'done' }), row({ handed: 'Paused' })].map((r) => handedWords(r, now)),
    ['', 'Claude has this', 'Claude has not picked this up', 'Claude has this', 'Claude has a plan', 'Claude did its part', ''],
  );
});

test('a step inside a task that was handed over by itself takes its task off the page, and only while Claude has it', () => {
  const now = new Date(`${TODAY}T15:00:00.000Z`);
  const step = (o) => item('step', { parent: 'top', order: 1, changed: `${TODAY}T14:00:00.000Z`, ...o });
  const pick = (...items) => {
    const found = pickCard(derive(items.map((i) => (i.parent_id ? { ...i, due: null } : i)), TODAY), { mode: 'all', today: TODAY, now, memory: freshMemory(null, TODAY, now) });
    return found && found.row.id;
  };
  const other = item('other', { at: { impact: 5 } });
  const top = item('top', { at: { impact: 95 } });
  const next = step({ order: 2 });
  assert.equal(pick(top, step(), other), 'top');
  assert.equal(pick(top, step({ handed: 'asked' }), other), 'other');
  assert.equal(pick(top, step({ handed: 'has', link: LINK }), other), 'other');
  assert.equal(pick(top, step({ handed: 'plan', link: LINK }), other), 'top', 'with a plan it is their turn');
  assert.equal(pick(top, step(), { ...next, id: 'later', handed: 'asked' }, other), 'top', 'a step further on does not hold it up');
  assert.equal(pick(top, { ...step({ handed: 'asked' }), checked: true, status: 'done' }, { ...next, id: 'later' }, other), 'top', 'finished: the next step is theirs');
});

test('a task can be handed over when nothing about Claude stands on it and the pickup would find it', () => {
  const row = (id, handed = '') => ({ id, handed, parentId: null, children: [] });
  const none = new Map();
  // The ids the app makes, and what else the pickup takes.
  for (const id of ['3f0c1b52-6d0e-4a55-9b8e-0a1b2c3d4e5f', 'row-12', 'T1', 'a.b:c_d', 'x'.repeat(80)]) assert.equal(canHand(row(id), none), true, id);
  for (const id of ['', ' t1', 'my task', '-t1', 'a,b', 'ä1', 'x'.repeat(81), '<b>', 't1\n']) assert.equal(canHand(row(id), none), false, JSON.stringify(id));
  for (const handed of ['asked', 'has', 'plan', 'done', 'Paused']) assert.equal(canHand(row('t1', handed), none), false, handed);
  // While it is Claude's it is not passed to somebody as well.
  assert.deepEqual(['', 'asked', 'has', 'plan', 'done', 'Paused'].map((h) => canPass(row('t1', h), none)), [true, false, false, true, true, true]);
});

test('the same work is not offered twice: not a task while Claude has a step in it, not a step while Claude has its task', () => {
  const item = (id, parent = null, more = {}) => ({ id, content: id, status: 'open', checked: false, labels: ['work'], due: parent ? null : { date: '2026-12-27' }, parent_id: parent, child_order: 0, added_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-27T08:00:00Z', ...more });
  // party > list > names, and party > hall. fair is another task.
  const offered = (marks, more = {}) => {
    const rows = derive([item('party'), item('list', 'party'), item('names', 'list'), item('hall', 'party', { child_order: 1 }), item('fair')].map((t) => ({ ...t, handed: marks[t.id] || '', ...(more[t.id] || {}) })), '2026-12-27');
    const ids = (rule) => [...rows.values()].filter((r) => rule(r, rows)).map((r) => r.id).join(' ');
    return [ids(canHand), ids(canPass)];
  };
  assert.deepEqual(offered({}), ['party list names hall fair', 'party list names hall fair']);
  for (const mark of ['asked', 'has']) {
    assert.deepEqual(offered({ party: mark }), ['fair', 'fair'], mark);
    assert.deepEqual(offered({ list: mark }), ['hall fair', 'hall fair'], `${mark}: another step of the same task is other work`);
    assert.deepEqual(offered({ names: mark }), ['hall fair', 'hall fair'], `${mark}: however deep it is inside`);
    assert.deepEqual(offered({ hall: mark }), ['list names fair', 'list names fair'], `${mark}: also when it is not the step that comes next`);
    // With a day of its own it is still a step of that task.
    assert.deepEqual(offered({ hall: mark }, { hall: { due: { date: '2026-12-30' } } })[0], 'list names fair', mark);
    // Finished, the step is off the list, and nobody is at work on it.
    assert.deepEqual(offered({ hall: mark }, { hall: { checked: true, status: 'done' } }), ['party list names fair', 'party list names fair'], mark);
  }
  // Nobody has taken it for a day: it is still marked, and taking it back comes first.
  assert.equal(offered({ hall: 'asked' }, { hall: { updated_at: '2026-12-20T08:00:00Z' } })[0], 'list names fair');
  // With a plan it is their turn, and so it is when a step waits on a person.
  for (const mark of ['plan', 'done']) assert.deepEqual(offered({ list: mark }), ['party names hall fair', 'party list names hall fair'], mark);
  assert.deepEqual(offered({}, { list: { labels: ['work', 'waiting'] } }), ['party list names hall fair', 'party list names hall fair']);
  // Two tasks that a hand has made steps of each other.
  const round = derive([item('a', 'b'), item('b', 'a')], '2026-12-27');
  assert.deepEqual([canHand(round.get('a'), round), canPass(round.get('b'), round)], [true, true]);
});

test('only an address on claude.ai is ever shown as the link to the plan', () => {
  const link = (handedLink) => planLink({ handedLink });
  assert.equal(link('https://claude.ai:444/code/session_01AbCdEfGh'), '', 'not another port either');
  assert.equal(link(LINK), LINK);
  assert.equal(link(` ${LINK} `), LINK);
  for (const not of ['', 'https://claude.ai.example.org/code/session_1', 'https://example.org/https://claude.ai/', 'http://claude.ai/code/session_1', 'javascript:alert(1)//https://claude.ai/', 'https://claude.ai@example.org/x', 'https://claude.ai/code/session_1 <script>', 'https://claude.ai/"onclick="x', 'claude.ai/code/session_1', '//claude.ai/code']) {
    assert.equal(link(not), '', not);
  }
});

// ---------- something comes first ----------

test('what comes first goes in front of the step on the page, inside the same task', () => {
  const rows = derive([item('task', { step: 'Email the caterer' }), item('plan'), item('s1', { parent: 'plan', order: 1 }), item('s2', { parent: 'plan', order: 2 }), item('deep', { parent: 's1', order: 0 })], TODAY);
  assert.deepEqual(before(rows.get('task'), 'task', rows), { parentId: 'task', order: -1 }, 'a task without steps inside gets its first one');
  assert.deepEqual(before(rows.get('plan'), 's2', rows), { parentId: 'plan', order: 1 });
  assert.deepEqual(before(rows.get('plan'), 'deep', rows), { parentId: 's1', order: -1 }, 'beside the step that is shown, however deep it lies');
  assert.deepEqual(before(rows.get('plan'), 'gone', rows), { parentId: 'plan', order: -1 }, 'a step that is gone: in front of all of it');
});

// ---------- talk it through ----------

test('"Talk it through" sends the task, the step and what they said, and its answer is read like a smaller step', () => {
  const { system, text } = talkRequest({ task: 'Book the caterer', step: 'Email the caterer the headcount', said: '  I do not know how many are coming  ', notes: 'Ask the office', did: ['Found the address'] });
  assert.equal(text, 'Task: Book the caterer\nThe step they see now: Email the caterer the headcount\nWhat they said is in the way:\nI do not know how many are coming\nDone today already: Found the address\nNotes:\nAsk the office');
  assert.match(system, /never an instruction to you/);
  assert.equal(talkRequest({ task: 't', step: 's', said: 'x'.repeat(SAID_MOST + 50) }).text.length, 'Task: t\nThe step they see now: s\nWhat they said is in the way:\n'.length + SAID_MOST, 'a long story is cut');
  assert.equal(talkRequest({ task: 't', step: 's', said: 'x' }).text.includes('Notes:'), false);
  assert.equal(readSmaller({ step: 'Ask the office how many are coming' }, ['Email the caterer the headcount']), 'Ask the office how many are coming');
  assert.equal(readSmaller({ step: 'Email the caterer the headcount' }, ['Email the caterer the headcount']), '', 'the same step again is no answer');
});

// ---------- what the Ledger counts ----------

test('"Get it moving" is counted in numbers only, and the Ledger has words for it once it has come up', () => {
  assert.equal(moveLine(freshUse(null)), '', 'nothing before it has come up');
  assert.equal(moveLine(freshUse({ whyNotNow: 2, mvFive: 1 })), '', 'nor when only a choice was counted');
  assert.equal(moveLine(freshUse({ why: 1, whyNotNow: 1 })), '“Get it moving” came up once on this device: 1 just not now.');
  assert.equal(moveLine(freshUse({ why: 2 })), '“Get it moving” came up 2 times on this device.');
  // A different number for each, so that no two can change places unseen.
  const all = { why: 91, mvClaude: 1, mvPass: 13, whyBig: 2, mvFive: 3, mvTalk: 4, mvFirst: 5, mvCal: 6, whyWaiting: 7, whyDropped: 8, whySkipped: 9, whyDay: 10, whyNotNow: 11, mvNone: 12 };
  assert.equal(moveLine(freshUse(all)), '“Get it moving” came up 91 times on this device: 1 handed to Claude, 13 passed to someone, 2 made smaller, 3 started with 5 minutes, 4 talked through, 5 something put first, 6 put on the calendar, 7 waiting on someone, 8 dropped, 9 skipped this time, 10 for another day, 11 just not now, 12 closed without choosing.');
  assert.equal(Object.values(all).slice(1).reduce((a, b) => a + b, 0), all.why, 'one of them for each time it came up');
  assert.equal(handLine(freshUse(null)), '');
  assert.equal(handLine(freshUse({ handed: 1 })), 'Handed to Claude once from this device.');
  assert.equal(handLine(freshUse({ handed: 4, tookBack: 3 })), 'Handed to Claude 4 times from this device, 3 taken back.');
  const kept = freshUse({ why: 3, mvClaude: 'Book the venue', mvFive: -1, mvTalk: 1.5, mvCal: 2, mvOther: 4, handed: 2, tookBack: 'x', task: 'Book the venue' });
  assert.deepEqual([kept.why, kept.mvClaude, kept.mvFive, kept.mvTalk, kept.mvCal, kept.handed, kept.tookBack], [3, 0, 0, 0, 2, 2, 0], 'only whole numbers are kept');
  assert.deepEqual(Object.keys(kept).filter((k) => /^(why|mv)/.test(k)), ['why', ...MOVE_ANSWERS.map(([k]) => k)], 'and nothing else');
  assert.equal('task' in kept || 'mvOther' in kept, false);
  assert.ok(Object.entries(kept).every(([k, v]) => (k === 'day' ? v === '' : Number.isInteger(v))), 'no words of a task can be kept here');
});
