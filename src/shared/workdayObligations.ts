// Display fields from the hub summary, carried in a transient dashboard reply.
export interface HubObligationCard {
  id: string;
  company: string;
  text: string;
  kind: string;
  state: string;
  goalKeys: string[];
  taskRef?: { id: string; url?: string };
}

export interface HubObligationGroups {
  inProgress: HubObligationCard[];
  upcoming: HubObligationCard[];
  truncated: boolean;
}

export type HubCompanySummary = { company: string } & (
  | { status: 'ready'; groups: HubObligationGroups }
  | { status: 'offline' | 'unavailable' }
);

export const hubWorkStates = ['proposed', 'open', 'in-progress', 'blocked', 'waiting', 'done', 'dropped'] as const;
export type HubWorkState = typeof hubWorkStates[number];

export interface HubGoalMatch {
  id: string;
  state: HubWorkState;
  userOverride: boolean;
  tracker: {
    freshness: 'checked' | 'not checked since';
    lastAttempt: string | null;
    lastSuccess: string | null;
    trackerState: HubWorkState | null;
    divergence: { localState: HubWorkState; trackerState: HubWorkState } | null;
  } | null;
}

export interface HubGoalScopeIdentity {
  storeId: string;
  storeRevision: number;
  revision: number;
  receipt: string | null;
}

export type HubGoalObservation = { company: string; goal: string; scope: HubGoalScopeIdentity } & (
  | { freshness: 'unavailable' }
  | { freshness: 'fresh' | 'stale'; observedAt: string; status: 'unique' | 'missing' | 'ambiguous'; complete: boolean; matches: HubGoalMatch[] }
);

export type HubObligationsReply = {
  type: 'workdayObligations';
  requestId: string;
} & ({ ok: true; summaries: HubCompanySummary[]; goalObservations?: HubGoalObservation[] } | { ok: false });
