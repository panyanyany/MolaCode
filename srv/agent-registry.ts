export const SERVER_AGENT_IDS = ['claude', 'codex', 'opencode', 'genericagent', 'hermes', 'relay', 'agy'] as const;

export function normalizeServerAgent(agent: unknown): string {
  const normalized = String(agent || '').trim();
  return (SERVER_AGENT_IDS as readonly string[]).includes(normalized) ? normalized : 'claude';
}
