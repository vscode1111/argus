import { Agent, get } from 'node:http';
import type { HubCompanySummary, HubObligationCard, HubObligationGroups } from '../shared/workdayObligations';
import type { StoredGraph } from './agentGraph';

const DEFAULT_HUB_ORIGIN = 'http://127.0.0.1';
const DEFAULT_HTTP_PORT = 80;
const REQUEST_TIMEOUT_MS = 1500;
const MAX_SUMMARY_BYTES = 8 * 1024 * 1024;
const MAX_CONCURRENT_READS = 4;
const ACCESS_REFUSED = Symbol('hub access refused');
// The loopback request must go directly to the hub, even with an environment proxy.
const directAgent = new Agent({ keepAlive: false });

function hubEndpoint(baseURL: string, company: string): URL | undefined {
  const base = URL.parse(baseURL);
  if (!base || base.protocol !== 'http:' || base.hostname !== '127.0.0.1' ||
    base.username || base.password || base.pathname !== '/' || base.search || base.hash) return;
  const endpoint = new URL('/api/obligations', base);
  endpoint.searchParams.set('company', company);
  return endpoint;
}

function readSummary(endpoint: URL, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const host = `${endpoint.hostname}:${endpoint.port || DEFAULT_HTTP_PORT}`;
    const request = get(endpoint, { signal, agent: directAgent, headers: { Host: host } }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        resolve(response.statusCode === 401 || response.statusCode === 403 ? ACCESS_REFUSED : undefined);
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_SUMMARY_BYTES) {
          resolve(undefined);
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.once('error', reject);
      response.once('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { resolve(undefined); }
      });
    });
    request.once('error', reject);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function card(value: unknown, company: string): HubObligationCard | undefined {
  if (!isRecord(value)) return;
  const { id, company: owner, text, kind, state, goalKeys, taskRef } = value;
  if (owner !== company || typeof id !== 'string' || !id || typeof text !== 'string' ||
    typeof kind !== 'string' || typeof state !== 'string' ||
    !Array.isArray(goalKeys) || !goalKeys.every((key): key is string => typeof key === 'string')) return;
  const result: HubObligationCard = { id, company, text, kind, state, goalKeys };
  if (isRecord(taskRef) && typeof taskRef.id === 'string') {
    const url = typeof taskRef.url === 'string' ? URL.parse(taskRef.url) : null;
    result.taskRef = { id: taskRef.id };
    if (url && (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) {
      result.taskRef.url = url.href;
    }
  }
  return result;
}

function groups(value: unknown, company: string): HubObligationGroups | undefined {
  if (!isRecord(value) || !Array.isArray(value.inProgress) || !Array.isArray(value.upcoming) ||
    typeof value.truncated !== 'boolean') return;
  const inProgress = value.inProgress.map(item => card(item, company));
  const upcoming = value.upcoming.map(item => card(item, company));
  if (!inProgress.every(item => item !== undefined) || !upcoming.every(item => item !== undefined)) return;
  const ids = new Set([...inProgress, ...upcoming].map(item => item.id));
  if (ids.size !== inProgress.length + upcoming.length) return;
  return { inProgress, upcoming, truncated: value.truncated };
}

export async function fetchWorkdayObligations(
  company: string,
  baseURL = process.env.ARGUS_WORKDAY_HUB_URL ?? DEFAULT_HUB_ORIGIN,
  signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS),
): Promise<HubCompanySummary> {
  const endpoint = hubEndpoint(baseURL, company);
  if (!endpoint) return { company, status: 'unavailable' };
  if (signal.aborted) return { company, status: 'offline' };
  try {
    const payload = await readSummary(endpoint, signal);
    if (payload === ACCESS_REFUSED) return { company, status: 'unavailable' };
    const summary = groups(payload, company);
    return summary ? { company, status: 'ready', groups: summary } : { company, status: 'offline' };
  } catch {
    return { company, status: 'offline' };
  }
}

async function fetchCompanySummaries(companies: string[]): Promise<HubCompanySummary[]> {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const queue = companies.entries();
  const summaries: HubCompanySummary[] = [];
  // Bound simultaneous reads and give the whole refresh one deadline.
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_READS, companies.length) }, async () => {
    for (const [index, company] of queue) summaries[index] = await fetchWorkdayObligations(company, undefined, signal);
  }));
  return summaries;
}

let pending: Promise<HubCompanySummary[]> | undefined;
export function readWorkdaySummaries(graph: Pick<StoredGraph, 'nodes' | 'scopes'>): Promise<HubCompanySummary[]> {
  if (pending) return pending;
  const configured = process.env.ARGUS_WORKDAY_HUB_COMPANIES?.split(',').map(name => name.trim()).filter(Boolean);
  const companies = configured?.length ? configured : [...graph.scopes, ...graph.nodes].map(item => item.company);
  pending = fetchCompanySummaries([...new Set(companies)].sort()).finally(() => { pending = undefined; });
  return pending;
}
