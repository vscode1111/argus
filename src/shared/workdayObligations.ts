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

export type HubObligationsReply = {
  type: 'workdayObligations';
  requestId: string;
} & ({ ok: true; summaries: HubCompanySummary[] } | { ok: false });
