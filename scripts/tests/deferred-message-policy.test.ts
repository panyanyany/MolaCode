import assert from 'node:assert/strict';
import test from 'node:test';

import {
  countDeferredMessageRender,
  estimateDeferredMessageHeight,
  shouldDeferMessageRender,
} from '../../src/ui/chat/deferred-message-policy';

test('旧消息进入轻量占位，最新尾部保持完整渲染', () => {
  assert.equal(shouldDeferMessageRender({ index: 0, total: 188 }), true);
  assert.equal(shouldDeferMessageRender({ index: 163, total: 188 }), true);
  assert.equal(shouldDeferMessageRender({ index: 164, total: 188 }), false);
  assert.equal(shouldDeferMessageRender({ index: 187, total: 188 }), false);
});

test('小会话不启用占位，避免常见路径引入额外机制', () => {
  assert.equal(shouldDeferMessageRender({ index: 0, total: 30 }), false);
  assert.equal(shouldDeferMessageRender({ index: 23, total: 48 }), true);
  assert.equal(shouldDeferMessageRender({ index: 24, total: 48 }), false);
});

test('计划统计一次得出，不依赖渐进渲染中途累加', () => {
  const messages = Array.from({ length: 50 }, (_, index) => ({ content: `message-${index}` }));

  assert.equal(countDeferredMessageRender(messages), 26);
});

test('占位高度随内容和工具段增长，并保留上下限', () => {
  const small = estimateDeferredMessageHeight({ content: 'hello' });
  const larger = estimateDeferredMessageHeight({
    content: 'x'.repeat(1440),
    segments: Array.from({ length: 20 }, () => ({ type: 'tool_call' })),
  });

  assert.equal(small >= 96, true);
  assert.equal(larger > small, true);
  assert.equal(estimateDeferredMessageHeight({ content: 'x'.repeat(1_000_000) }), 6000);
});
