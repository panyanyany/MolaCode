const assert = require('node:assert/strict');
const { createAgentRuntime } = require('../lib/agent-runtime.js');

function createRuntime(overrides = {}) {
  const sessions = new Map();
  return createAgentRuntime({
    processEnv: {},
    CLAUDE_PATH: 'claude',
    CODEX_PATH: 'codex',
    MODEL_MAP: {},
    loadModelConfig: () => ({ activeTemplate: null, templates: [] }),
    applyCustomTemplateToSettings: (settings) => settings,
    getClaudeRuntimeFingerprint: () => null,
    loadCodexConfig: () => ({}),
    prepareCodexCustomRuntime: () => null,
    getCodexRuntimeFingerprint: () => null,
    wsSend: () => {},
    sanitizeToolInput: (name, input) => input,
    loadSession: (sessionId) => sessions.get(sessionId) || null,
    saveSession: (session) => sessions.set(session.id, session),
    getRuntimeSessionState: () => null,
    getFallbackRuntimeSessionState: () => null,
    setRuntimeSessionState: () => {},
    setRuntimeSessionId: () => {},
    getRuntimeSessionId: () => null,
    runtimeFingerprintsCompatible: () => true,
    ...overrides,
  });
}

function testWrappedCodexContextCompactedEvent() {
  const runtime = createRuntime();
  const entry = { agent: 'codex', fullText: '', toolCalls: [], segments: [] };

  runtime.processCodexEvent(entry, {
    type: 'event_msg',
    payload: { type: 'context_compacted' },
  }, 'session-a');

  assert.equal(entry.codexContextCompacted, true);
}

function testTopLevelCodexContextCompactedEvent() {
  const runtime = createRuntime();
  const entry = { agent: 'codex', fullText: '', toolCalls: [], segments: [] };

  runtime.processCodexEvent(entry, { type: 'context_compacted' }, 'session-b');

  assert.equal(entry.codexContextCompacted, true);
}

testWrappedCodexContextCompactedEvent();
testTopLevelCodexContextCompactedEvent();

console.log('agent runtime regression passed');
