import assert from 'node:assert/strict';
import test from 'node:test';

import { buildCodexStreamingCheckpoint } from '../../srv/codex-checkpoint';

test('streaming checkpoint 携带 assistant 稳定身份', () => {
  const checkpoint = buildCodexStreamingCheckpoint({
    sessionId: 'session-1',
    assistantMessageId: 'assistant-message-1',
    assistantItemId: 'assistant-item-1',
    codexTurnId: 'turn-1',
    fullText: '部分回复',
    toolCalls: [],
    segments: [{ type: 'text', text: '部分回复' }],
    model: 'model-a',
    displayModel: 'Model A',
    firstResponseAt: '2026-09-15T00:00:01.000Z',
    lastAppendedAt: '2026-09-15T00:00:02.000Z',
    clientMessageId: 'user-message-1',
  }, 'checkpoint-1');

  assert.equal(checkpoint.messageId, 'assistant-message-1');
  assert.equal(checkpoint.assistantItemId, 'assistant-item-1');
  assert.equal(checkpoint.turnId, 'turn-1');
  assert.equal(checkpoint.status, 'streaming');
  assert.equal(checkpoint.meta.streamingCheckpointId, 'checkpoint-1');
});
