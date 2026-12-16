import { performance } from 'node:perf_hooks';
import { object, string, type JsonObject } from './rpc';

const directive = /^@argus-long-build\r?\n/;
const maxBudgetSeconds = 900;
const maxItems = 128;

export function readLongBuildRequest(text: string | undefined) {
  const configured = process.env.ARGUS_CODEX_LONG_BUILD_SECONDS ?? '';
  const seconds = Number(configured);
  if (!/^\d{1,3}$/.test(configured) || seconds <= 0 || seconds > maxBudgetSeconds || !text || !directive.test(text)) return;
  const prompt = text.replace(directive, '');
  if (prompt.trim()) return { prompt, allowance: new LongBuildAllowance(seconds * 1000) };
}

class LongBuildAllowance {
  private deadline = 0;
  private turnId = '';
  private items = new Map<string, boolean>();
  private exhausted = false;

  constructor(private readonly budgetMs: number) {}

  begin(): void { this.deadline = performance.now() + this.budgetMs; }

  prove(result: JsonObject): void { this.turnId = string(object(result.turn).id); }

  proves(turnId: unknown): boolean { return !!this.turnId && turnId === this.turnId; }

  observe(method: string, params: JsonObject): void {
    if (this.exhausted || !this.proves(params.turnId) ||
      (method !== 'item/started' && method !== 'item/completed')) return;
    const item = object(params.item), id = string(item.id);
    if (item.type !== 'commandExecution' || !id || id.length > 256) return;
    if (method === 'item/started' && (item.status !== 'inProgress' || this.items.has(id))) return;
    // Keep completed IDs too, so a repeated start cannot resurrect a command.
    if (!this.items.has(id) && this.items.size >= maxItems) {
      this.exhausted = true;
      this.items.clear();
      return;
    }
    this.items.set(id, method === 'item/started');
  }

  remaining(): number {
    const remaining = Math.ceil(this.deadline - performance.now());
    if (remaining > 0 && [...this.items.values()].includes(true)) return remaining;
    return 0;
  }
}
