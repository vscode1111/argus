// Shows a page-level web notification and never throws. Android Chrome grants the
// permission on a secure origin but forbids the `Notification` constructor (only a
// service worker may show one), so a bare `new Notification()` threw inside a React
// effect and unmounted the whole app, leaving a black page when a turn finished.
// When the constructor is refused, the service worker registered for Web Push (sw.js)
// shows it instead; the same `tag` lets a push for the same event replace it.
export function showWebNotification(title: string, body: string, onClick?: () => void, tag?: string): boolean {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false;
  try {
    const n = new Notification(title, { body, tag });
    if (onClick) n.onclick = () => { onClick(); n.close(); };
    return true;
  } catch {
    if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
      navigator.serviceWorker.ready
        .then(reg => reg.showNotification(title, { body, tag, data: { url: location.pathname + location.search } }))
        .catch(() => { /* nothing else can show it */ });
      return true;
    }
    return false;
  }
}
