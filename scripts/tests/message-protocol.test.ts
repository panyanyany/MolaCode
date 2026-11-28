import assert from 'node:assert/strict';
import test from 'node:test';

import {
  hasMessageId,
  isAssistantLifecycleEvent,
} from '../../src/session/message-protocol';

test('协议守卫只接受非空字符串 messageId', () => {
  assert.equal(hasMessageId({ messageId: 'msg-1' }), true);
  assert.equal(hasMessageId({ messageId: '  msg-2  ' }), true);
  assert.equal(hasMessageId({}), false);
  assert.equal(hasMessageId({ messageId: '' }), false);
  assert.equal(hasMessageId({ messageId: 123 }), false);
});

test('assistant 生命周期事件按 type 和必填身份收窄', () => {
  const started = {
    type: 'assistant_started',
    sessionId: 'session-a',
    messageId: 'assistant-1',
    assistantItemId: 'item-1',
  };
  assert.equal(isAssistantLifecycleEvent(started), true);

  assert.equal(isAssistantLifecycleEvent({ type: 'assistant_started' }), false);
  assert.equal(isAssistantLifecycleEvent({
    type: 'assistant_started',
    sessionId: 'session-a',
    messageId: 'assistant-1',
  }), false);
  assert.equal(isAssistantLifecycleEvent({
    type: 'text_delta',
    sessionId: 'session-a',
    messageId: 'assistant-1',
  }), false);
});
