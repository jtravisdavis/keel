// Talking instead of typing, on the brain dump page. A pause to think does not end it: listening goes on until the
// person taps again or has said nothing for a while.
//
// Voice in web apps on an iPhone is not reliable. There are versions that have none, and versions where it starts and
// then never says another word, not even that it stopped (https://bugs.webkit.org/show_bug.cgi?id=321436). So nobody
// is left talking to a phone that does not listen: when nothing at all comes for a while, this ends by itself.

const PROBLEMS = {
  'not-allowed': 'The microphone is blocked here. Use the microphone on your keyboard.',
  'service-not-allowed': 'Voice does not work here. Use the microphone on your keyboard.',
  'audio-capture': 'No microphone was found. You can still type.',
  network: 'Voice needs a connection. You can still type.',
  'no-speech': 'Nothing was heard. Tap and try again.',
  deaf: 'Nothing came through. Use the microphone on your keyboard, or tap to try again.',
};

/**
 * Start listening. Call it from a tap.
 * @param {object} o
 * @param {Function} o.Speech the recogniser of the browser
 * @param {() => string} o.words what is in the box
 * @param {(words: string) => void} o.write put more there
 * @param {(problem: string, code: string) => void} o.end called once when it is over. Both are '' when there are words to save
 * @param {number} [o.deafMs] how long nothing at all may come from the recogniser
 * @param {number} [o.stopMs] how long it may take to finish after stop()
 * @returns {{ stop: () => void, drop: () => void }} stop: that was all of it. drop: forget about it, somebody is typing
 */
export function listen({ Speech, words, write, end, deafMs = 10000, stopMs = 2000, lang = globalThis.navigator && navigator.language }) {
  let rec = null;
  let base = words().trim();
  let done = false;
  let clock = null;

  const over = (code = '') => {
    clearTimeout(clock);
    const old = rec;
    rec = null;
    if (!old) return;
    try {
      old.abort();
    } catch {
      /* it had stopped already */
    }
    // What was said so far counts, whatever went wrong after it.
    if (words().trim()) end('', '');
    else end(PROBLEMS[code] || 'Voice did not work this time. You can still type.', code);
  };
  const wait = (ms, code) => {
    clearTimeout(clock);
    clock = setTimeout(() => over(code), ms);
  };

  function start() {
    const mine = new Speech();
    let heard = '';
    let code = '';
    rec = mine;
    mine.lang = lang || 'en-US';
    mine.interimResults = true;
    mine.continuous = false; // one stretch at a time: phones repeat words in the other mode
    const alive = () => rec === mine && !done && wait(deafMs, 'deaf');
    for (const sign of ['soundstart', 'speechstart', 'speechend']) mine[`on${sign}`] = alive;
    mine.onresult = (e) => {
      if (rec !== mine) return;
      heard = [...e.results].map((r) => r[0].transcript).join('').trim();
      write([base, heard].filter(Boolean).join(' '));
      alive();
    };
    mine.onerror = (e) => {
      code = e.error;
    };
    mine.onend = () => {
      if (rec !== mine) return;
      if (code && code !== 'no-speech' && code !== 'aborted') over(code);
      else if (done || code || !heard) over('no-speech');
      else {
        base = words().trim();
        try {
          start();
        } catch {
          over('service-not-allowed'); // some phones listen again only after a new tap
        }
      }
    };
    alive();
    mine.start();
  }

  try {
    start();
  } catch {
    over('service-not-allowed');
  }
  return {
    stop() {
      if (!rec || done) return;
      done = true;
      wait(stopMs, 'no-speech');
      rec.stop();
    },
    drop() {
      const old = rec;
      rec = null;
      clearTimeout(clock);
      if (old) old.abort();
    },
  };
}
