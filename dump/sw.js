// Keeps the brain dump page on the phone, so that it opens at once and without a connection. All its files are
// fetched together and used together: a page made of two versions never happens. Thoughts never pass through here.
//
// VERSION carries a mark of what is in the files. When one of them changes, a test says what to write here
// (tests/inbox.test.mjs). Phones fetch the new files the next time the page is opened, and use them the time after.
const VERSION = 'lam-gi-dump-629bc599';
const FILES = [
  './', 'dump.js', 'listen.js', 'dump.css', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png',
  '../css/app.css', '../js/inbox.js', '../js/github.js',
  '../fonts/jetbrains-mono-latin.woff2', '../fonts/jetbrains-mono-latin-ext.woff2', '../fonts/jetbrains-mono-vietnamese.woff2', '../fonts/atkinson-latin.woff2',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      // Only older versions of this page: the app itself keeps its files under another name.
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('lam-gi-dump-') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== self.location.origin) return;
  const wanted = e.request.mode === 'navigate' ? './' : e.request;
  e.respondWith(caches.open(VERSION).then((c) => c.match(wanted, { ignoreSearch: true })).then((hit) => hit || fetch(e.request)));
});
