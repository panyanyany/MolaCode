import test from 'node:test';
import assert from 'node:assert/strict';

import { buildMessageAnchor, hasMessageAnchor } from '../../src/ui/message-anchor';

test('buildMessageAnchor 优先保留规范化后的 clientMessageId 与 timestamp', () => {
  const anchor = buildMessageAnchor({
    clientMessageId: '  msg-123  ',
    timestamp: ' 2026-05-21T14:08:53.206Z ',
  });

  assert.deepEqual(anchor, {
    clientMessageId: 'msg-123',
    timestamp: '2026-05-21T14:08:53.206Z',
  });
});

test('buildMessageAnchor 对非法输入回退为空锚点', () => {
  const anchor = buildMessageAnchor({
    clientMessageId: null,
    timestamp: 123,
  });

  assert.deepEqual(anchor, {
    clientMessageId: '',
    timestamp: '',
  });
  assert.equal(hasMessageAnchor(anchor), false);
});

test('hasMessageAnchor 只要任一字段存在就返回 true', () => {
  assert.equal(hasMessageAnchor({ clientMessageId: 'msg-1', timestamp: '' }), true);
  assert.equal(hasMessageAnchor({ clientMessageId: '', timestamp: '2026-05-21T14:08:53.206Z' }), true);
  assert.equal(hasMessageAnchor({ clientMessageId: '', timestamp: '' }), false);
});
