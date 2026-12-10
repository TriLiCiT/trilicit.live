// Service worker: shows push alerts from the site and opens the right page when one is tapped.
// It stores nothing and does not touch normal page loads.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = { body: event.data ? event.data.text() : '' }; }
  const url = typeof d.url === 'string' && d.url.startsWith('/') && !d.url.startsWith('//') ? d.url : '/';
  const options = {
    body: String(d.body || '').slice(0, 240),
    icon: '/static/img/icon-192.png',
    badge: '/static/img/badge-96.png',
    timestamp: Number(d.ts) || Date.now(),
    data: { url },
  };
  if (d.tag) { options.tag = String(d.tag).slice(0, 64); options.renotify = true; }
  event.waitUntil((async () => {
    // Every push must show something (browsers require it), so this always does.
    await self.registration.showNotification(String(d.title || 'New alert').slice(0, 120), options);
    try { if (d.count && self.navigator && self.navigator.setAppBadge) await self.navigator.setAppBadge(Number(d.count)); } catch { /* no badge support */ }
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of open) {
      if (new URL(c.url).origin !== self.location.origin) continue;
      try { await c.focus(); if ('navigate' in c) await c.navigate(target); } catch { /* fall through to a new window */ }
      return;
    }
    await self.clients.openWindow(target);
  })());
});
