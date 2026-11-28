// @ts-nocheck

export const RUNTIME_CONTEXT_AGENTS = ['claude', 'codex', 'opencode', 'genericagent', 'hermes', 'relay', 'agy'];

export function createEmptyRuntimeContexts() {
  return Object.fromEntries(RUNTIME_CONTEXT_AGENTS.map((agent) => [agent, {}]));
}

export function ensureRuntimeContextStores(session) {
  const store = session?.runtimeContexts && typeof session.runtimeContexts === 'object' && !Array.isArray(session.runtimeContexts)
    ? session.runtimeContexts
    : createEmptyRuntimeContexts();
  for (const agent of RUNTIME_CONTEXT_AGENTS) {
    if (!store[agent] || typeof store[agent] !== 'object' || Array.isArray(store[agent])) store[agent] = {};
  }
  if (session && typeof session === 'object') session.runtimeContexts = store;
  return store;
}
