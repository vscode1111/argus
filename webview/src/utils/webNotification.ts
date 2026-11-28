// Shows a page-level web notification and never throws. Android Chrome grants the
// permission on a secure origin but forbids the `Notification` constructor (only a
// service worker may show one), so a bare `new Notification()` threw inside a React
// effect and unmounted the whole app, leaving a black page when a turn finished.
export function showWebNotification(title: string, body: string, onClick?: () => void): boolean {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false;
  try {
    const n = new Notification(title, { body });
    if (onClick) n.onclick = () => { onClick(); n.close(); };
    return true;
  } catch {
    return false;
  }
}
