import type { SessionState } from './sessionState';

// Only entry-owned execution may identify an agent. Metadata helpers have no owner.
export function agentEnvironment(state?: Pick<SessionState, 'agentToken' | 'agentScopeToken' | 'daemonPort'>): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^ARGUS_(AGENT_TOKEN|AGENT_SCOPE_TOKEN|DAEMON_PORT)$/i.test(key)) delete env[key];
  }
  if (state) {
    env.ARGUS_AGENT_TOKEN = state.agentToken;
    env.ARGUS_AGENT_SCOPE_TOKEN = state.agentScopeToken;
    if (state.daemonPort !== undefined) env.ARGUS_DAEMON_PORT = String(state.daemonPort);
  }
  return env;
}
