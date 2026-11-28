import assert from 'node:assert/strict';
import test from 'node:test';

import { createAgentRuntime } from '../../lib/agent-runtime.js';
import { truncateObj } from '../../lib/runtime-truncate.js';

test('Codex userMessage 输入项不进入 assistant 工具调用', () => {
  const messages: any[] = [];
  const runtime = createAgentRuntime({
    wsSend: (_ws, message) => messages.push(message),
  });
  const entry: any = { agent: 'codex', codexTurnCount: 1, ws: {}, segments: [], toolCalls: [] };
  const hugeText = 'x'.repeat(100_000);
  const userMessageItem = {
    id: 'user-item-1',
    type: 'userMessage',
    clientId: 'msg-test-1',
    content: [{ type: 'text', text: hugeText }],
  };

  runtime.processCodexEvent(entry, {
    type: 'item.started',
    turn_id: 'turn-1',
    item: userMessageItem,
  }, 'session-1');
  runtime.processCodexEvent(entry, {
    type: 'item.completed',
    turn_id: 'turn-1',
    item: userMessageItem,
  }, 'session-1');

  assert.equal(entry.segments.length, 0);
  assert.equal(entry.toolCalls.length, 0);
  assert.equal(entry.fullText, undefined);
  assert.deepEqual(messages, []);
  assert.equal(JSON.stringify(entry).includes(hugeText), false);
});

test('Codex snake_case user_message 输入项同样被忽略', () => {
  const messages: any[] = [];
  const runtime = createAgentRuntime({
    wsSend: (_ws, message) => messages.push(message),
  });

test('未知 Codex item 的超长原文不会完整进入工具调用', () => {
  const messages: any[] = [];
  const runtime = createAgentRuntime({
    wsSend: (_ws, message) => messages.push(message),
  });
  const entry: any = { agent: 'codex', codexTurnCount: 1, ws: {}, segments: [], toolCalls: [] };
  const hugeText = 'x'.repeat(100_000);

  for (const type of ['item.started', 'item.completed']) {
    runtime.processCodexEvent(entry, {
      type,
      turn_id: 'turn-1',
      item: { id: 'unknown-item-1', type: 'unknownHugeItem', data: { text: hugeText } },
    }, 'session-1');
  }

  assert.equal(entry.toolCalls.length, 1);
  assert.equal(entry.toolCalls[0].input.__truncated, true);
  assert.equal(entry.toolCalls[0].input.preview.length, 500);
  assert.equal(JSON.stringify(entry).includes(hugeText), false);
  assert.equal(messages.length, 2);
});
  const entry: any = { agent: 'codex', codexTurnCount: 1, ws: {}, segments: [], toolCalls: [] };

  for (const type of ['item.started', 'item.completed']) {
    runtime.processCodexEvent(entry, {
      type,
      turn_id: 'turn-1',
      item: { id: 'user-item-2', type: 'user_message' },
    }, 'session-1');
  }

  assert.equal(entry.segments.length, 0);
  assert.equal(entry.toolCalls.length, 0);
  assert.deepEqual(messages, []);
});
