/* Farming Game service worker — offline shell + stale-proof updates.
 * Network-first for pages so a reload gets the latest build immediately;
 * cache-first for versioned static assets (instant loads, works offline);
 * network-first for CDN libs (they change rarely, but we never pin stale).
 * Versioned cache name MUST match GAME_VERSION in scripts.js — a new
 * version installs fresh, activates immediately, and deletes old caches,
 * so updates can never strand a client on a half-old shell.
 */
const SW_VERSION = '3.0';
const CACHE = `farming-game-v${SW_VERSION}`;
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './scripts.js',
  './backend.js',
  './game-time.js',
  './pricing.js',
  './manifest.json',
  './icon-192.svg',
  './icon-512.svg',
  './vendor/qrcode.js'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  // Same-origin API (PostgREST lives on this origin in prod). Never cache
  // these: the game polls them for live board/trade updates, and a cached
  // response would serve stale JSON and shadow polls. Let the network handle it.
  if (url.origin === self.location.origin &&
      (url.pathname.startsWith('/leaderboard') ||
       url.pathname.startsWith('/rooms') ||
       url.pathname.startsWith('/trades'))) {
    return;
  }
  // HTML entry / navigation: network-first so a reload always picks up the
  // current index (and its new ?v= asset URLs), falling back to cache offline.
  if (e.request.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    e.respondWith(
      fetch(e.request).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      }).catch(async () =>
        (await caches.match(e.request)) || (await caches.match('./index.html')) || caches.match('./')
      )
    );
    return;
  }
  // Same-origin app shell assets: cache-first (their ?v= tokens change on
  // every deploy, so a fresh index never requests a stale cached version).
  if (url.origin === self.location.origin) {
    e.respondWith(
      caches.match(e.request).then((hit) => {
        const net = fetch(e.request).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(e.request, copy));
          }
          return res;
        }).catch(() => hit);
        return hit || net;
      })
    );
    return;
  }
  // CDN libs: network-first with cache fallback (offline still works
  // once anything has loaded once).
  if (url.hostname.includes('jsdelivr.net')) {
    e.respondWith(
      fetch(e.request).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      }).catch(() => caches.match(e.request))
    );
  }
});
