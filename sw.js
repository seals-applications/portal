/*
 * Service Worker（PWA 用）
 * - 画面ファイルは「ネット優先・失敗時キャッシュ」：更新がすぐ反映され、圏外でも画面は開ける
 * - GAS への API 通信（別オリジン）には一切関与しない
 * - 画面を更新したら CACHE_VERSION を上げると古いキャッシュが消える
 */
const CACHE_VERSION = 'portal-v2';
const APP_SHELL = ['./', './index.html', './style.css', './app.js', './manifest.json', './icons/icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_VERSION).then((c) => c.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('./index.html')))
  );
});
