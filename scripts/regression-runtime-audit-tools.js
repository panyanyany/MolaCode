const assert = require('node:assert/strict');
const {
  maybeAppendCodexRuntimeAuditTool,
  sanitizeValue,
  shouldCaptureCodexRuntimeError,
} = require('../lib/runtime-audit-tools.js');

const flaggedMessage = 'Reconnecting... 2/5 (stream disconnected before completion: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.)';

function makeEntry(overrides = {}) {
  return {
    ws: { readyState: 1 },
    toolCalls: [],
    segments: [],
    firstResponseAt: null,
    lastAppendedAt: null,
    ...overrides,
  };
}

function testCaptureAndPersistShape() {
  const sent = [];
  const entry = makeEntry();
  const result = maybeAppendCodexRuntimeAuditTool(entry, {
    type: 'error',
    message: flaggedMessage,
    data: { authorization: 'Bearer secret-token', detail: 'x'.repeat(3000) },
  }, 'session-a', {
    now: () => new Date('2026-05-03T10:00:00.000Z'),
    wsSend: (ws, payload) => sent.push({ ws, payload }),
  });

  assert.equal(result.appended, true);
  assert.equal(entry.toolCalls.length, 1);
  assert.equal(entry.segments.length, 1);
  assert.equal(entry.segments[0].type, 'tool_call');
  assert.equal(entry.toolCalls[0].kind, 'runtime_error');
  assert.equal(entry.toolCalls[0].input.inputAvailability, 'not_emitted_by_runtime');
  assert.match(entry.toolCalls[0].id, /^runtime-error-1777802400000-/);
  assert.equal(entry.toolCalls[0].input.rawEventSanitized.data.authorization, '[REDACTED]');
  assert.match(entry.toolCalls[0].input.rawEventSanitized.data.detail, /truncated/);
  assert.equal(entry.toolCalls[0].result.message, flaggedMessage);
  assert.equal(entry.toolCalls[0].result.inputAvailability, 'not_emitted_by_runtime');
  assert.equal(entry.toolCalls[0].result.rawEventSanitized.data.authorization, '[REDACTED]');
  assert.equal(entry.firstResponseAt, '2026-05-03T10:00:00.000Z');
  assert.equal(entry.lastAppendedAt, '2026-05-03T10:00:00.000Z');
  assert.deepEqual(sent.map((item) => item.payload.type), ['tool_start', 'tool_end']);
}

function testDedupe() {
  const entry = makeEntry();
  const first = maybeAppendCodexRuntimeAuditTool(entry, { type: 'error', message: flaggedMessage }, 'session-b', {
    now: () => new Date('2026-05-03T10:00:00.000Z'),
  });
  const second = maybeAppendCodexRuntimeAuditTool(entry, { type: 'error', message: flaggedMessage }, 'session-b', {
    now: () => new Date('2026-05-03T10:00:01.000Z'),
  });

  assert.equal(first.appended, true);
  assert.equal(second.deduped, true);
  assert.equal(entry.toolCalls.length, 1);
}

function testDedupeIncludesActiveToolContext() {
  const entry = makeEntry({
    toolCalls: [{ id: 'call-1', name: 'CommandExecution', kind: 'command_execution', input: {}, done: false }],
  });
  const first = maybeAppendCodexRuntimeAuditTool(entry, { type: 'error', message: flaggedMessage }, 'session-context', {
    now: () => new Date('2026-05-03T10:00:00.000Z'),
  });
  entry.toolCalls[0].done = true;
  entry.toolCalls.push({ id: 'call-2', name: 'McpToolCall', kind: 'mcp_tool_call', input: {}, done: false });
  const second = maybeAppendCodexRuntimeAuditTool(entry, { type: 'error', message: flaggedMessage }, 'session-context', {
    now: () => new Date('2026-05-03T10:00:01.000Z'),
  });

  assert.equal(first.appended, true);
  assert.equal(second.appended, true);
  assert.equal(entry.toolCalls.filter((tool) => tool.kind === 'runtime_error').length, 2);
}

function testWsSendFailureStillPersists() {
  const entry = makeEntry();
  const result = maybeAppendCodexRuntimeAuditTool(entry, { type: 'error', message: flaggedMessage }, 'session-c', {
    wsSend: () => { throw new Error('send failed'); },
  });

  assert.equal(result.appended, true);
  assert.equal(entry.toolCalls.length, 1);
  assert.equal(entry.segments.length, 1);
}

function testActiveToolCallsSnapshot() {
  const entry = makeEntry({
    toolCalls: [{
      id: 'call-1',
      name: 'CommandExecution',
      kind: 'command_execution',
      input: { command: 'echo ok', token: 'secret' },
      meta: { subtitle: 'echo ok', status: 'running', authorization: 'Bearer secret' },
      done: false,
    }],
  });

  maybeAppendCodexRuntimeAuditTool(entry, { type: 'error', message: flaggedMessage }, 'session-d');
  const input = entry.toolCalls[1].input;
  assert.equal(input.inputAvailability, 'active_tool_calls_snapshot');
  assert.equal(input.activeToolCallsSnapshot.length, 1);
  assert.equal(input.activeToolCallsSnapshot[0].input.token, '[REDACTED]');
  assert.equal(input.activeToolCallsSnapshot[0].meta.subtitle, 'echo ok');
  assert.equal(input.activeToolCallsSnapshot[0].meta.authorization, undefined);
  assert.equal(entry.toolCalls[1].result.activeToolCallsSnapshot[0].input.token, '[REDACTED]');
}

function testPredicateAndSanitize() {
  assert.equal(shouldCaptureCodexRuntimeError({ type: 'error', message: 'Reconnecting... 1/5' }), true);
  assert.equal(shouldCaptureCodexRuntimeError({ type: 'error', message: 'plain failure' }), false);
  assert.equal(shouldCaptureCodexRuntimeError({ type: 'item.completed', message: flaggedMessage }), false);
  assert.equal(sanitizeValue({ nested: { OPENAI_API_KEY: 'secret' } }).nested.OPENAI_API_KEY, '[REDACTED]');
}

testCaptureAndPersistShape();
testDedupe();
testDedupeIncludesActiveToolContext();
testWsSendFailureStillPersists();
testActiveToolCallsSnapshot();
testPredicateAndSanitize();

console.log('runtime audit tool regression passed');
