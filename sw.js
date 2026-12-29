// Keeps the app itself available offline. Task data and settings never pass through here:
// requests to GitHub, Anthropic and Todoist always go straight to the network.
const VERSION = 'lam-gi-v23';
const SHELL = [
  './', 'index.html', 'css/app.css', 'js/app.js', 'js/core.js', 'js/data.js', 'js/demo.js', 'js/sync.js',
  'js/github.js', 'js/space.js', 'js/card.js', 'js/one.js', 'js/move.js', 'js/people.js', 'js/sheet.js', 'js/repeat.js', 'js/inbox.js', 'js/todoist.js', 'js/assistant.js', 'js/triage.js', 'js/vendor/anthropic-sdk.js',
  'check.html', 'js/check.js', 'js/check-run.js', 'js/check-cases.js',
  'fonts/jetbrains-mono-latin.woff2', 'fonts/jetbrains-mono-latin-ext.woff2', 'fonts/jetbrains-mono-vietnamese.woff2', 'fonts/atkinson-latin.woff2', 'fonts/atkinson-latin-ext.woff2',
  'icons/icon.svg', 'icons/icon-192.png', 'manifest.webmanifest',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      // Only older versions of this app. The brain dump page (dump/) keeps its own files under another name.
      .then((keys) => Promise.all(keys.filter((k) => /^lam-gi-v\d+$/.test(k) && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // Fresh copy first so updates arrive; the saved copy covers being offline.
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(VERSION).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || caches.match('index.html'))),
  );
});
