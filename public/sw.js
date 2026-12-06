// オフライン対応用のシンプルな Service Worker
// - index.html はネットワーク優先（更新をすぐ反映）
// - JS/CSS/WASM 等はキャッシュ優先（ファイル名にハッシュが付くため）
// - 楽器の音源（smpldsnds / gleitz）もキャッシュしてオフライン再生できるようにする
const CACHE = 'fumenlive-v2';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/index.html', '/icon.svg', '/apple-touch-icon.png', '/icon-192.png', '/manifest.webmanifest'])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  const soundHost = /(^|\.)github\.io$/.test(url.hostname);
  if (!sameOrigin && !soundHost) return;
  // 構成プロファイルはいつもサーバーから
  if (sameOrigin && url.pathname.endsWith('.mobileconfig')) return;

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/index.html', copy));
          return res;
        })
        .catch(() => caches.match('/index.html')),
    );
    return;
  }

  e.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          if (res.ok && (sameOrigin || soundHost)) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        }),
    ),
  );
});

// 読み取り完了のお知らせをタップしたら、アプリを前に出す
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) if ('focus' in c) return c.focus();
      return self.clients.openWindow('/');
    }),
  );
});
