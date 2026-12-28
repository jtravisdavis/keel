// "Pass it to someone": the people a task can be passed to, how a number or an address is read, and the link that
// opens the message to them. The app sends nothing: the phone opens the app, and they write and send there.
// These people are kept on this device only, under one key of its storage. A number or an address goes nowhere but into
// that link: not into the list, not into the settings that travel between devices, not to Claude. The name is written
// into the notes of a task that was passed, and goes where notes go: see passedLine() in core.js.
// No DOM, no storage and no network here, so every rule can be tested on its own.

import { plain, withoutHomeZero } from './move.js';

export const KEY = 'keel.people';
export const WAYS = [['text', 'Text'], ['whatsapp', 'WhatsApp'], ['email', 'Email']];
export const NAME_MOST = 40;
export const IN_VIEW = 4; // so many names at once, then "Someone else"

const wayName = (how) => (WAYS.find(([k]) => k === how) || ['', ''])[1];

// Signs that cannot be seen: control signs, half an emoji, and the ones that turn the direction of writing. A number
// copied from the contacts of a phone comes with those.
const UNSEEN = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu;
const clean = (words) => String(words ?? '').normalize('NFC').replace(/[\t\n\r]/g, ' ').replace(UNSEEN, '').replace(/\s+/g, ' ').trim();

const no = (box, problem) => ({ box, problem });

/** A name as it goes into the notes of a task, so a number or an address in it is turned down: that stays here. */
function readName(words) {
  const name = clean(words);
  if (!name) return no('name', 'Write a name first.');
  if ((name.match(/\p{Nd}/gu) || []).length > 4 || /@|:\/\/|\bwww\./i.test(name)) return no('name', 'Only the name goes here. The number or address goes below.');
  if ([...name].length > NAME_MOST) return no('name', 'That name is too long.');
  return { name };
}

// The ways people write a number: spaces, dots, dashes of any kind and brackets between the digits, and + or 00 in front
// of the country code. Said out loud it can begin with the word "plus". A slash stands between two numbers.
const BETWEEN = /[\s().\u002D\u2010-\u2015\u2212]/g;
function readNumber(words, how) {
  let s = clean(words).normalize('NFKC').replace(/^(?:tel|sms):/i, '').replace(/^plus\s*/i, '+').trim();
  if (!s) return no('to', 'The phone number is missing.');
  if (/\d\D*\/\D*\d/.test(s)) return no('to', 'Write one number only.');
  s = withoutHomeZero(s).replace(BETWEEN, '');
  if (!/^\+?[0-9]+$/.test(s)) return no('to', 'That is not a phone number.');
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  const abroad = s.startsWith('+');
  const digits = s.replace('+', '');
  if (digits.length < 7) return no('to', 'That number is too short.');
  if (digits.length > (abroad ? 15 : 12)) return no('to', 'That number is too long.'); // or two of them, one behind the other
  if (how === 'whatsapp' && !abroad) return no('to', 'WhatsApp needs the country code in front, like +1 or +44.');
  if (abroad && digits.startsWith('0')) return no('to', 'No country code begins with 0.');
  return { to: s };
}

const ADDRESS = /^[\p{L}\p{N}._%+'-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u;
function readAddress(words) {
  let s = clean(words).normalize('NFKC').replace(/^mailto:/i, '').trim();
  if (!s) return no('to', 'The email address is missing.');
  if (!s.includes('@')) s = s.replace(/\s+at\s+/i, '@'); // said out loud: "office at example dot com"
  s = s.replace(/\s+dot\s+/gi, '.').replace(/\s*([@.])\s*/g, '$1');
  return ADDRESS.test(s) && s.length <= 254 ? { to: s } : no('to', 'That is not an email address.');
}

/**
 * What stands in the form, as a person who can be reached, or what is wrong with it in plain words and in which box.
 * @returns {{person: {name: string, how: string, to: string}}|{box: 'name'|'how'|'to', problem: string}}
 */
export function readPerson({ name, how, to } = {}) {
  const who = readName(name);
  if (who.problem) return who;
  if (!wayName(how)) return no('how', 'Tap how you reach them.');
  const where = how === 'email' ? readAddress(to) : readNumber(to, how);
  return where.problem ? where : { person: { name: who.name, how, to: where.to } };
}

// ---------- the people on this device ----------

/** What the device has kept, the one used last first. Anything that is not a person who can be reached is left out. */
export function readPeople(saved) {
  const seen = new Set();
  return (Array.isArray(saved) ? saved : []).flatMap((p) => {
    const { person } = readPerson(p && typeof p === 'object' ? p : {});
    const id = p && typeof p.id === 'string' ? p.id : '';
    if (!person || !id || seen.has(id)) return [];
    seen.add(id);
    return [{ id, ...person, at: Number.isFinite(p.at) ? p.at : 0 }];
  }).sort((a, b) => b.at - a.at);
}

/**
 * The same people with this one kept. The same number or address, reached the same way, is the same person: then the
 * new name takes the place of the old one. id: the one being changed. at: when they were used, or null to leave that as it is.
 */
export function withPerson(people, person, { id = '', at = null, fresh = '' } = {}) {
  const same = people.find((p) => p.how === person.how && p.to === person.to);
  const was = people.find((p) => p.id === id) || same;
  const kept = { id: was ? was.id : id || fresh, ...person, at: at ?? (was ? was.at : 0) };
  return readPeople([kept, ...people.filter((p) => p.id !== kept.id && !(p.how === person.how && p.to === person.to))]);
}

/** Text, +1 555 0100 */
export const wayWords = (p) => `${wayName(p.how)}, ${p.to}`;
export { wayName };

// ---------- the message ----------

/**
 * The link that opens a message to them, with these words in it and nothing else: in a mail they are the subject. The
 * bigger task a step is part of is not named, because it can be the one thing this person should not read.
 */
export function messageTo(person, words) {
  const text = encodeURIComponent(plain(words));
  if (person.how === 'whatsapp') return `https://wa.me/${person.to.replace('+', '')}?text=${text}`;
  if (person.how === 'email') return `mailto:${encodeURIComponent(person.to).replace('%40', '@')}?subject=${text}`;
  // The form of this link that both kinds of phone read.
  return `sms:${person.to}?&body=${text}`;
}
