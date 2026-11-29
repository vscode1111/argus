import type { HubObligationCard } from '../../../src/shared/workdayObligations';

const STORAGE_KEY = 'argus.obligationLayout';

function readLayout(): Record<string, string[]> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) return Object.fromEntries(
      Object.entries(stored).filter(([, ids]) => Array.isArray(ids) && ids.every(id => typeof id === 'string')),
    );
  } catch { /* Layout is best-effort when storage is unavailable. */ }
  return {};
}

export function readObligationOrder(group: string): string[] {
  return readLayout()[group] ?? [];
}

export function saveObligationOrder(group: string, ids: string[]): void {
  try {
    // Only card identities and order are view state. Card content always comes from the hub.
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readLayout(), [group]: ids }));
  } catch { /* Keep the current layout in memory. */ }
}

export function orderObligationCards(cards: HubObligationCard[], order: string[]): HubObligationCard[] {
  const position = new Map(order.map((id, index) => [id, index]));
  return [...cards].sort((a, b) => (position.get(a.id) ?? order.length) - (position.get(b.id) ?? order.length));
}
