// Service worker: makes the recorder load with no connection and installable
// as an app.
//
// Strategy: network first, cache as fallback. Online you always get the latest
// version (no stale page mixed with newer scripts); offline, the last good copy
// is served. The app shell is pre-cached on install so the very first offline
// visit works too.
//
// The cache is named after the app version (js/version.js), so a release
// replaces it cleanly. Every file the page loads must be listed in SHELL; a
// test checks this.
importScripts('js/version.js');
var VERSION = 'avr-' + (self.AVR_VERSION || 'dev');
var SHELL = [
  './',
  'index.html',
  'css/base.css',
  'css/stage.css',
  'css/panels.css',
  'style.css',
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
  'js/icons.js',
  'js/version.js',
  'js/diagnostics.js',
  'js/util.js',
  'js/settings.js',
  'js/store.js',
  'js/formats.js',
  'js/webm-duration.js',
  'js/wav.js',
  'js/voice-studio.js',
  'js/remux-webm.js',
  'js/remux-mp4.js',
  'js/audio-clean.js',
  'js/audio-engine.js',
  'js/compositor.js',
  'js/session.js',
  'js/sources.js',
  'js/teleprompter.js',
  'js/pip.js',
  'js/meter-view.js',
  'js/settings-panel.js',
  'js/review.js',
  'js/library.js',
  'js/app.js',
  'js/app-pipeline.js',
  'js/app-ui.js',
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(VERSION).then(function (cache) {
      // cache: 'reload' skips the HTTP cache so the shell is truly current.
      return cache.addAll(SHELL.map(function (url) { return new Request(url, { cache: 'reload' }); }));
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k.indexOf('avr-') === 0 && k !== VERSION; }).map(function (k) {
        return caches.delete(k);
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

var offlineUntil = 0;

function fetchWithTimeout(req, ms) {
  if (self.Date.now() < offlineUntil) return Promise.reject(new Error('offline'));
  return new Promise(function (resolve, reject) {
    var timer = self.setTimeout(function () {
      offlineUntil = self.Date.now() + 4000;
      reject(new Error('timeout'));
    }, ms);
    fetch(req).then(function (res) {
      self.clearTimeout(timer);
      offlineUntil = 0;
      resolve(res);
    }, function (err) {
      self.clearTimeout(timer);
      offlineUntil = self.Date.now() + 4000;
      reject(err);
    });
  });
}

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Media range requests (seeking in <video>) must go straight to the network.
  if (req.headers.has('range')) return;

  event.respondWith(
    fetchWithTimeout(req, 1500).then(function (res) {
      if (res && res.ok && res.type === 'basic') {
        var copy = res.clone();
        caches.open(VERSION).then(function (cache) { cache.put(req, copy); }).catch(function () {});
      }
      return res;
    }).catch(function () {
      return caches.match(req, { ignoreSearch: true }).then(function (hit) {
        if (hit) return hit;
        if (req.mode === 'navigate') return caches.match('index.html');
        return new Response('', { status: 504, statusText: 'Offline' });
      });
    })
  );
});
