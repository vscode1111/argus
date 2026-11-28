// Subscribes this browser to Web Push so a turn that finishes while the tab is frozen in
// the background (Android does that to every app the user leaves) still reaches the
// device. The server side, including why the payload is encrypted, is
// src/backend/webPush.ts.
import { postMessage, isVsCode } from '../vscode';

export function webPushSupported(): boolean {
  return !isVsCode && typeof window !== 'undefined' && window.isSecureContext && 'serviceWorker' in navigator
    && 'PushManager' in window && typeof Notification !== 'undefined';
}

function serverKey(timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => { window.removeEventListener('message', onMessage); reject(new Error('no pushKey reply')); }, timeoutMs);
    function onMessage(event: MessageEvent) {
      const data = event.data as { type?: string; key?: string; error?: string } | undefined;
      if (data?.type !== 'pushKey') return;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      if (data.key) resolve(data.key); else reject(new Error(data.error || 'push is not configured'));
    }
    window.addEventListener('message', onMessage);
    postMessage({ type: 'getPushKey' });
  });
}

function keyBytes(key: string): ArrayBuffer {
  const raw = atob(key.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(key.length / 4) * 4, '='));
  return Uint8Array.from(raw, c => c.charCodeAt(0)).buffer as ArrayBuffer;
}

let inFlight: Promise<void> | null = null;

/**
 * Make sure this browser is subscribed and that the server knows it watches `sessionId`.
 * Quietly does nothing where push cannot work (VS Code webview, plain HTTP, permission
 * not granted, server not configured). Safe to call on every session change.
 */
export function ensurePushSubscription(sessionId: string | null): Promise<void> {
  if (!webPushSupported() || Notification.permission !== 'granted') return Promise.resolve();
  const run = async () => {
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(await serverKey()) });
    postMessage({ type: 'pushSubscribe', subscription: sub.toJSON(), sessionId });
  };
  const next = (inFlight ?? Promise.resolve()).then(run, run).catch(() => { /* push is best effort */ });
  inFlight = next;
  return next;
}

/** Stop push for this browser (the user turned "Notify on complete" off). */
export async function dropPushSubscription(): Promise<void> {
  if (!webPushSupported()) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration('/');
    const sub = await reg?.pushManager.getSubscription();
    if (!sub) return;
    postMessage({ type: 'pushUnsubscribe', endpoint: sub.endpoint });
    await sub.unsubscribe();
  } catch { /* best effort */ }
}
