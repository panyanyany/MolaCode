import assert from 'node:assert/strict';
import test from 'node:test';
import { runCachedSessionFocus } from '../../src/session/session-cached-focus';
import { resetSnapshotRequests } from '../../src/session/http-session-lifecycle';

/** 两个 manager 入口共用的编排必须在 await 之后复查归属。 */
test('缓存确认完成后的旧请求既不确认成功也不刷新', async () => {
  let current = true, completed = 0;
  try {
    await runCachedSessionFocus({ sessionId: 'session', loadRequestId: 'request', updated: 'v1',
      isCurrent: () => current, canReuse: () => true, send: () => {},
      wait: async () => ({ updated: 'v1', isRunning: false }), onCancelled: () => {},
      log: event => { if (event === 'session-cache:focus-complete') queueMicrotask(() => { current = false; }); },
      onConfirmed: () => { completed++; }, onRefresh: () => { completed++; }, onError: error => { throw error; },
    });
    assert.equal(completed, 0);
  } finally { resetSnapshotRequests(); }
});

test('缓存确认业务异常原样交给错误收尾，不降级重试', async () => {
  const failure = new Error('渲染失败');
  let observed: unknown, refreshes = 0;
  try {
    await runCachedSessionFocus({ sessionId: 'session', loadRequestId: 'request', updated: 'v1',
      isCurrent: () => true, canReuse: () => true, send: () => {},
      wait: async () => ({ updated: 'v1', isRunning: false }), onCancelled: () => {}, log: () => {},
      onConfirmed: () => { throw failure; }, onRefresh: () => { refreshes++; }, onError: error => { observed = error; },
    });
    assert.equal(observed, failure);
    assert.equal(refreshes, 0);
  } finally { resetSnapshotRequests(); }
});
