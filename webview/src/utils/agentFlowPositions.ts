// Only explicit drags are stored. The graph store and workspace identify the
// visual scope; creation and containment metadata protect against ID reuse.
type Agent = { id: string; providerId: string; workspace: string; company: string; goal: string; role: string; createdAt: number };
type Point = { x: number; y: number };
type Saved = { identity: string; parent: string; x: number; y: number };
type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const limit = 300;
export function positionKey(graph: string, workspace: string): string {
  const scope = /^[a-zA-Z]:[\\/]|^\\\\/.test(workspace) ? workspace.replace(/\//g, '\\').replace(/[\\/]+$/, '').toLowerCase() : workspace;
  return graph && workspace && graph.length <= 512 && workspace.length <= 4096 ? JSON.stringify(['argus.agent-flow.positions', 1, graph, scope]) : '';
}
export function identity(agent: Agent): string {
  if (!/^(?:claude|codex):[^\s:]{1,200}$/.test(agent.id) || !Number.isSafeInteger(agent.createdAt)) return '';
  return JSON.stringify([agent.id, agent.providerId, agent.workspace, agent.company, agent.goal, agent.role, agent.createdAt]);
}
export function goalIdentity(company: string, goal: string): string { return JSON.stringify(['goal', company, goal]); }
function valid(value: unknown): value is Saved {
  const v = value as Saved;
  return !!v && typeof v.identity === 'string' && v.identity.length <= 10000 && typeof v.parent === 'string' && v.parent.length <= 10000 && Number.isFinite(v.x) && Number.isFinite(v.y) && v.x >= 0 && v.y >= 0 && v.x <= 100000 && v.y <= 100000;
}
export function readPositions(storage: StorageLike, key: string): Saved[] {
  if (!key) return [];
  try { const text = storage.getItem(key); if (!text || text.length > 4000000) return []; const value: unknown = JSON.parse(text); return Array.isArray(value) && value.length <= limit && value.every(valid) ? value : []; } catch { return []; }
}
export function writePosition(storage: StorageLike, key: string, agent: Agent, parent: string, point: Point): void {
  writeRecord(storage, key, identity(agent), parent, point);
}
export function writeGoalPosition(storage: StorageLike, key: string, company: string, goal: string, parent: string, point: Point): void {
  writeRecord(storage, key, goalIdentity(company, goal), parent, point);
}
function writeRecord(storage: StorageLike, key: string, value: string, parent: string, point: Point): void {
  const record = { identity: value, parent, ...point };
  if (!key || !record.identity || !valid(record)) return;
  try { const records = readPositions(storage, key).filter(entry => entry.identity !== record.identity); records.push(record); storage.setItem(key, JSON.stringify(records.slice(-limit))); } catch { /* Storage can be disabled or full. */ }
}
export function clearPositions(storage: StorageLike, key: string): void { if (key) try { storage.removeItem(key); } catch { /* Storage can be disabled. */ } }
