// Service Worker Snapmatic: показывает уведомления в браузере (в т.ч. Android Chrome)
// и открывает нужную публикацию по клику. Работает без сервера.
self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });

// Fetch-обработчик нужен браузерам для установки сайта как приложения (PWA).
// Пропускаем запросы к сети без агрессивного кэша, чтобы обновления сайта
// подхватывались сразу, а свежие данные релеев и Blossom не устаревали.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  event.respondWith(fetch(req));
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : '' }; }
  const title = String(data.title || 'Snapmatic').slice(0, 120);
  const body = String(data.body || '').slice(0, 300);
  const postId = /^[0-9a-f]{64}$/i.test(String(data.postId || '')) ? String(data.postId).toLowerCase() : '';
  event.waitUntil(self.registration.showNotification(title, {
    body,
    tag: String(data.tag || 'snapmatic').slice(0, 80),
    icon: './icon-192.png',
    badge: './icon-192.png',
    data: { postId },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const postId = event.notification?.data?.postId || '';
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of all) {
      try {
        await client.focus();
        client.postMessage({ type: 'snapmatic-notification-click', postId });
        return;
      } catch { /* пробуем следующее окно */ }
    }
    if (self.clients.openWindow) await self.clients.openWindow('./');
  })());
});
