// Argus service worker: shows Web Push notifications (src/backend/webPush.ts) when the
// page itself cannot, above all on Android, where a backgrounded tab is frozen and its
// socket closed, and where the page-level Notification constructor is forbidden.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) { data = {}; }
  event.waitUntil((async () => {
    // Someone is looking at Argus right now: the page raises its own notification.
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (windows.some((c) => c.visibilityState === 'visible' && c.focused)) return;
    await self.registration.showNotification(data.title || 'Argus', {
      body: data.body || '',
      tag: data.tag || 'argus',
      data: { url: data.url || '/' },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const same = windows.find((c) => c.url === url) || windows[0];
    if (same) {
      await same.focus();
      if (same.url !== url && 'navigate' in same) await same.navigate(url);
      return;
    }
    await self.clients.openWindow(url);
  })());
});
