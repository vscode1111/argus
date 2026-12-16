import { expect, type Page } from '@playwright/test';
import { waitForApp } from '../helpers';
export const node = (id: string, title: string, role = 'work') => ({ id, title, role, providerId: 'claude', workspace: 'D:/inventory', company: 'inventory', goal: 'stock', createdAt: 1, updatedAt: 1,
  live: true, status: 'idle', pendingInteraction: null, selected: null, activeSelection: null, lastEventAt: 1, lastEventSummary: 'Turn finished' });
export const snapshot = () => ({ storeId: 'inventory', storeRevision: 1, revision: { epoch: 'inventory', seq: 1 },
  nodes: [node('parent', 'Inventory coordinator', 'orchestrator'), node('second', 'Quality coordinator', 'orchestrator'), { ...node('child', 'Stock worker'), status: 'needs-input', pendingInteraction: { title: 'Choose section' } }],
  edges: [{ id: 'a', from: 'parent', to: 'child', kind: 'delegates' }, { id: 'b', from: 'second', to: 'child', kind: 'reviews' }, { id: 'c', from: 'parent', to: 'child', kind: 'reviews' }],
  scopes: [{ company: 'inventory', goal: 'stock', owned: true, revision: 1, data: { version: 1, goal: { title: 'Inventory delivery', status: 'active', profile: 'important' }, workers: { work: { sessionId: 'child', title: 'Stock worker', workspace: 'D:/inventory', role: 'work' } } } }] });
// Specs that abort every cross-origin request leave the bridge polling the backend's /nonce
// with a synchronous XHR. Parked on a Node route handler, that XHR blocks the renderer as
// soon as context.close() starts: Playwright stops serving routes once closing begins, but
// it still takes the failure screenshot first, which then waits for the blocked page until
// the fixture teardown times out. Failing those requests inside the page keeps the same
// "backend unreachable" path without a Node round trip. Returns the cross-origin XHRs that
// still reached the network, so a spec can assert that none did.
export async function failBackendXhrInPage(page: Page) {
  const reached: string[] = [];
  page.on('request', request => {
    if (request.resourceType() === 'xhr' && page.url() !== 'about:blank' && new URL(request.url()).origin !== new URL(page.url()).origin) reached.push(request.url().replace(/auth=[^&]+/, 'auth=*'));
  });
  await page.addInitScript(() => {
    const open = XMLHttpRequest.prototype.open as (this: XMLHttpRequest, ...args: any[]) => void;
    XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...args: any[]) {
      if (new URL(String(args[1]), location.href).origin !== location.origin) throw new DOMException('The backend is unreachable in this test', 'NetworkError');
      return open.apply(this, args);
    } as typeof XMLHttpRequest.prototype.open;
  });
  return reached;
}
export async function emit(page: Page, data: object) { await page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })), data); }
export async function requests(page: Page) { return page.evaluate(() => (window as any).graphRequests as any[]); }
export async function completeResume(page: Page, id: string) {
  const request = (await requests(page)).filter(m => m.type === 'resumeSession' && m.id === id).at(-1);
  expect(request?.selectionRequestId).toBeTruthy();
  await emit(page, { type: 'sessionLoaded', id, selectionRequestId: request.selectionRequestId, messages: [] });
}
export async function setup(page: Page, { mockConnection = false } = {}) {
  if (mockConnection) await page.routeWebSocket('**/agent-graph-fixture', () => {});
  await page.addInitScript(mockConnection => {
    (window as any).graphRequests = [];
    let bridgeFactory: (options: any) => any;
    Object.defineProperty(window, 'createArgusBridge', { configurable: true, get: () => bridgeFactory, set: factory => {
      bridgeFactory = options => factory({ ...options,
        ...(mockConnection && { nextUrl: () => new URL('/agent-graph-fixture', location.href).href.replace(/^http/, 'ws') }),
        acceptMessage: (message: any) => message.type !== 'workspaceInfo' && (!options.acceptMessage || options.acceptMessage(message)) });
    } });
    let acquire: () => any;
    Object.defineProperty(window, 'acquireVsCodeApi', { configurable: true, get: () => acquire, set: factory => {
      acquire = () => { const api = factory(); return { ...api, postMessage(message: any) {
        if (['getAgentGraph', 'getOrchestratorGoals', 'getWorkdayObligations', 'resumeSession'].includes(message.type)) { (window as any).graphRequests.push(message); return; }
        api.postMessage(message);
      } }; };
    } });
  }, mockConnection);
  await waitForApp(page);
  await expect.poll(async () => (await requests(page)).filter(m => m.type === 'getAgentGraph').length).toBeGreaterThan(0);
  await emit(page, { type: 'workspaceInfo', path: 'D:/inventory' });
}
// The sub-session panel starts collapsed whenever a session is opened from outside it.
export async function expandAgents(page: Page) {
  const toggle = page.getByRole('button', { name: /^Agents, \d+ of \d+ running$/ });
  await expect(toggle).toBeVisible();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
}
export async function sync(page: Page, value = snapshot()) {
  const query = (await requests(page)).filter(m => m.type === 'getAgentGraph').at(-1);
  await emit(page, { type: 'agentGraph', requestId: query.requestId, ok: true, snapshot: value });
}
