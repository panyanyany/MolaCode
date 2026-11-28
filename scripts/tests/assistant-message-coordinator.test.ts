import assert from 'node:assert/strict';
import test from 'node:test';

import { createAssistantMessageCoordinator } from '../../srv/assistant-message-coordinator';

function createCoordinator() {
  let id = 0;
  return createAssistantMessageCoordinator({
    createMessageId: () => `assistant-${++id}`,
  });
}

test('assistant item 开始时生成稳定 messageId 并发出 started 事件', () => {
  const coordinator = createCoordinator();
  const result = coordinator.beginAssistant({
    sessionId: 'session-a',
    assistantItemId: 'item-1',
    turnId: 'turn-1',
    replyToClientMessageId: 'user-1',
  });

  assert.equal(result.messageId, 'assistant-1');
  assert.equal(result.startedEvent.type, 'assistant_started');
  assert.equal(result.startedEvent.messageId, 'assistant-1');
  assert.equal(result.startedEvent.assistantItemId, 'item-1');
});

test('同一 turn 的不同 assistant item 复用同一 messageId，不重复 started', () => {
  const coordinator = createCoordinator();
  const first = coordinator.beginAssistant({
    sessionId: 'session-a',
    assistantItemId: 'item-1',
    turnId: 'turn-1',
  });
  const second = coordinator.beginAssistant({
    sessionId: 'session-a',
    assistantItemId: 'item-2',
    turnId: 'turn-1',
  });

  assert.equal(first.messageId, second.messageId);
  assert.equal(second.startedEvent, null);
});

test('complete 发出最终事件，重复完成被忽略', () => {
  const coordinator = createCoordinator();
  const { messageId } = coordinator.beginAssistant({
    sessionId: 'session-a',
    assistantItemId: 'item-1',
    turnId: 'turn-1',
  });

  const completed = coordinator.completeAssistant({
    sessionId: 'session-a',
    messageId,
    status: 'completed',
  });
  const repeated = coordinator.completeAssistant({
    sessionId: 'session-a',
    messageId,
    status: 'failed',
  });

  assert.equal(completed?.type, 'assistant_completed');
  assert.equal(repeated, null);
});
