import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { hubWorkStates, type HubGoalMatch, type HubGoalObservation, type HubGoalScopeIdentity, type HubWorkState } from '../shared/workdayObligations';
import type { StoredGraph } from './agentGraph';
import { HubTransportError, rpcObject, WorkdayHubStdio } from './workdayHubStdio';

const goalPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/;
const companyPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const matchId = /^(?:[a-f0-9]{24}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const batchSize = 32;
const maxMatches = 8;
const maxCompanyGoals = 256;
const refreshMs = 1500;
const warmMs = 1000;
const staleMs = 60_000;
type Snapshot = () => Pick<StoredGraph, 'storeId' | 'storeRevision' | 'scopes'>;
type Launch = { node: string; launcher: string; cwd: string; identity: string };
type Result = Exclude<HubGoalObservation, { freshness: 'unavailable' }>;

function localPath(value: unknown, directory = false) {
  if (typeof value !== 'string' || !isAbsolute(value) || /^[\\/]{2}/.test(value)) throw Error('Invalid Hub path');
  const path = realpathSync(value);
  if (/^[\\/]{2}/.test(path)) throw Error('Invalid Hub path');
  const stat = statSync(path);
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw Error('Invalid Hub path');
  return { path, identity: [path, stat.dev, stat.ino, ...(directory ? [] : [stat.size, stat.mtimeMs, stat.ctimeMs])] };
}

function configuration(file: string | undefined) {
  const launches = new Map<string, Launch>();
  if (file === undefined) return launches;
  try {
    const path = localPath(file);
    if (statSync(path.path).size > 16 * 1024) return launches;
    const raw = readFileSync(path.path, 'utf8');
    if (Buffer.byteLength(raw) > 16 * 1024) return launches;
    const config = rpcObject(JSON.parse(raw));
    const node = localPath(config.node);
    const launcher = localPath(config.launcher);
    const companies = Object.entries(rpcObject(config.companies));
    if (companies.length > 4 || companies.some(([company]) => !companyPattern.test(company))) return launches;
    for (const [company, value] of companies) {
      const cwd = localPath(value, true);
      launches.set(company, { node: node.path, launcher: launcher.path, cwd: cwd.path,
        identity: JSON.stringify([path.identity, raw, node.identity, launcher.identity, cwd.identity]) });
    }
    return launches;
  } catch { return new Map<string, Launch>(); }
}

function goalsFor(graph: ReturnType<Snapshot>, company: string) {
  const scopes = graph.scopes.filter(scope => scope.owned === true && scope.company === company && goalPattern.test(scope.goal))
    .sort((left, right) => left.goal < right.goal ? -1 : Number(left.goal > right.goal));
  const goals = [...new Set(scopes.map(scope => scope.goal))].slice(0, maxCompanyGoals);
  const selected = new Set(goals);
  const bindings = new Map<string, HubGoalScopeIdentity>(scopes.filter(scope => selected.has(scope.goal))
    .map(({ goal, revision, receipt }) => [goal, { storeId: graph.storeId, storeRevision: graph.storeRevision, revision, receipt }]));
  return { goals, bindings, identity: JSON.stringify([graph.storeId, graph.storeRevision, [...bindings]]) };
}

function utc(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function workState(value: unknown): value is HubWorkState {
  return hubWorkStates.some(state => state === value);
}

function decodeMatch(value: unknown): HubGoalMatch {
  const { id, state, userOverride, tracker } = rpcObject(value);
  if (typeof id !== 'string' || !matchId.test(id) || !workState(state) || typeof userOverride !== 'boolean') throw Error('Invalid Hub match');
  if (tracker === null) return { id, state, userOverride, tracker };
  const { freshness, lastAttempt, lastSuccess, trackerState, divergence } = rpcObject(tracker);
  if ((freshness !== 'checked' && freshness !== 'not checked since') || (lastAttempt !== null && !utc(lastAttempt))
    || (lastSuccess !== null && !utc(lastSuccess)) || (trackerState !== null && !workState(trackerState))
    || (freshness === 'checked') !== (lastAttempt !== null && lastAttempt === lastSuccess)) throw Error('Invalid Hub tracker');
  let conflict = null;
  if (userOverride && trackerState !== null && state !== trackerState) {
    const pair = rpcObject(divergence);
    if (pair.localState !== state || pair.trackerState !== trackerState) {
      throw Error('Invalid Hub divergence');
    }
    conflict = { localState: state, trackerState };
  } else if (divergence !== null) throw Error('Invalid Hub divergence');
  return { id, state, userOverride, tracker: { freshness, lastAttempt, lastSuccess, trackerState, divergence: conflict } };
}

function decodeResults(raw: unknown, company: string, goals: string[], bindings: Map<string, HubGoalScopeIdentity>): Result[] {
  const reply = rpcObject(raw);
  if ((reply.isError !== undefined && reply.isError !== false) || !Array.isArray(reply.content) || reply.content.length !== 1) throw Error('Hub read refused');
  const content = rpcObject(reply.content[0]);
  if (content.type !== 'text' || typeof content.text !== 'string') throw Error('Invalid Hub content');
  const { version, company: owner, coverage, observedAt, results } = rpcObject(JSON.parse(content.text));
  if (version !== 1 || owner !== company || coverage !== 'all-states' || !utc(observedAt)
    || !Array.isArray(results) || results.length !== goals.length) throw Error('Invalid Hub coverage');
  return goals.map((goal, index) => {
    const result = rpcObject(results[index]);
    const { status, complete, matches: values } = result;
    if (result.goal !== goal || typeof complete !== 'boolean' || !Array.isArray(values) || values.length > maxMatches
      || !(status === 'unique' && complete && values.length === 1 || status === 'missing' && complete && values.length === 0
        || status === 'ambiguous' && values.length >= 2 && (complete || values.length === maxMatches))) throw Error('Invalid Hub goal result');
    const matches = values.map(decodeMatch);
    if (matches.some((match, i) => i > 0 && matches[i - 1].id >= match.id)) throw Error('Invalid Hub match order');
    return { company, goal, scope: bindings.get(goal)!, freshness: 'fresh', observedAt, status, complete, matches };
  });
}

type Connection = { client: WorkdayHubStdio; identity: string };
type Flight = { identity: string; admissions: Set<() => boolean>; result: Promise<HubGoalObservation[]> };

export class WorkdayHubGoals {
  private readonly connections = new Map<string, Connection>();
  private readonly cache = new Map<string, { identity: string; receivedAt: number; results: Result[] }>();
  private readonly flights = new Map<string, Flight>();
  private closed = false;

  constructor(private readonly file: string | undefined, private readonly now = () => performance.now()) {}

  close() {
    this.closed = true;
    for (const connection of this.connections.values()) connection.client.close();
    this.cache.clear();
  }

  async read(snapshot: Snapshot, authorized: () => boolean): Promise<HubGoalObservation[] | undefined> {
    const allowed = () => !this.closed && authorized();
    if (!allowed() || !this.file) return;
    const launches = configuration(this.file);
    const graph = snapshot();
    const previousCompanies = new Set([...this.connections.keys(), ...this.cache.keys()]);
    for (const company of previousCompanies) {
      const launch = launches.get(company);
      const scope = goalsFor(graph, company);
      const connection = this.connections.get(company);
      const cached = this.cache.get(company);
      if (cached && (!launch || !scope.goals.length || this.now() - cached.receivedAt > staleMs ||
        cached.identity !== JSON.stringify([launch.identity, scope.identity]))) this.cache.delete(company);
      if (connection && (!launch || !scope.goals.length || launch.identity !== connection.identity)) connection.client.close();
    }
    const signal = AbortSignal.timeout(refreshMs);
    const results = await Promise.all([...launches].map(async ([company, launch]) => {
      const scope = goalsFor(graph, company);
      const identity = JSON.stringify([launch.identity, scope.identity]);
      const valid = () => {
        if (!allowed()) return false;
        return configuration(this.file).get(company)?.identity === launch.identity &&
          goalsFor(snapshot(), company).identity === scope.identity;
      };
      if (!scope.goals.length) return { valid, rows: [] };
      if (!valid()) return { valid, rows: [] };
      const cached = this.cache.get(company);
      if (cached?.identity === identity && this.now() - cached.receivedAt < warmMs) return { valid, rows: cached.results };
      const fallback = (stale: boolean): HubGoalObservation[] => {
        const cached = stale ? this.cache.get(company) : undefined;
        return cached?.identity === identity && this.now() - cached.receivedAt <= staleMs
          ? cached.results.map(row => ({ ...row, freshness: 'stale' }))
          : scope.goals.map(goal => ({ company, goal, scope: scope.bindings.get(goal)!, freshness: 'unavailable' }));
      };
      const current = this.flights.get(company);
      if (current) return current.identity === identity
        ? { valid, rows: await this.join(current, valid) }
        : { valid, rows: fallback(false) };
      let connection = this.connections.get(company);
      if (connection?.client.isClosed) return { valid, rows: fallback(connection.identity === launch.identity) };
      const opening = !connection;
      if (!connection) {
        if (this.connections.size >= 4) return { valid, rows: fallback(false) };
        const client = new WorkdayHubStdio(() => {
          if (this.connections.get(company)?.client === client) this.connections.delete(company);
        });
        connection = { client, identity: launch.identity };
        this.connections.set(company, connection);
      }
      const { client } = connection;
      const admissions = new Set([valid]);
      const anyAllowed = () => [...admissions].some(admit => {
        try { return admit(); } catch { return false; }
      });
      const flight: Flight = { identity, admissions, result: (async () => {
        if (opening) await client.open(launch.node, launch.launcher, launch.cwd, signal);
        const rows: Result[] = [];
        for (let offset = 0; offset < scope.goals.length; offset += batchSize) {
          if (!anyAllowed()) { client.close(); return []; }
          const goals = scope.goals.slice(offset, offset + batchSize);
          rows.push(...decodeResults(await client.read(company, goals, signal), company, goals, scope.bindings));
        }
        if (!anyAllowed()) { client.close(); return []; }
        this.cache.set(company, { identity, receivedAt: this.now(), results: rows });
        return rows;
      })().catch(error => {
        client.close();
        if (!(error instanceof HubTransportError)) this.cache.delete(company);
        return fallback(error instanceof HubTransportError);
      }).finally(() => { this.flights.delete(company); }) };
      this.flights.set(company, flight);
      return { valid, rows: await this.join(flight, valid) };
    }));
    if (!allowed()) return;
    return results.flatMap(result => result.valid() ? result.rows : []);
  }

  private async join(flight: Flight, valid: () => boolean) {
    flight.admissions.add(valid);
    try { return await flight.result; }
    finally { flight.admissions.delete(valid); }
  }
}
