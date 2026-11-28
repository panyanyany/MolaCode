import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildWeakCacheOpenLoadContext,
  shouldPreserveViewportForLoadContext,
} from '../../src/session/session-load-context';

test('弱缓存打开当前会话时补 active_session_refresh，保护阅读位置', () => {
  const context = buildWeakCacheOpenLoadContext({
    targetSessionId: 'session-a',
    currentSessionId: 'session-a',
    focusComposerAfterLoad: true,
  });

  // 回归：同会话刷新曾经因为 context 没有 reason 而被判成“不保留视口”，用户被从历史区域拽回底部。
  assert.equal(context.reason, 'active_session_refresh');
  assert.equal(shouldPreserveViewportForLoadContext(context as any), true);
  assert.equal(context.focusComposerAfterLoad, true);
});

test('弱缓存打开其他会话时保持贴底语义', () => {
  const context = buildWeakCacheOpenLoadContext({
    targetSessionId: 'session-b',
    currentSessionId: 'session-a',
    focusComposerAfterLoad: false,
  });

  assert.equal(context.reason, undefined);
  assert.equal(shouldPreserveViewportForLoadContext(context as any), false);
});

test('已有显式 reason 不被覆盖', () => {
  const context = buildWeakCacheOpenLoadContext({
    targetSessionId: 'session-a',
    currentSessionId: 'session-a',
    focusComposerAfterLoad: false,
    context: { reason: 'foreground_resync' },
  });

  assert.equal(context.reason, 'foreground_resync');
  assert.equal(shouldPreserveViewportForLoadContext(context as any), true);
});
