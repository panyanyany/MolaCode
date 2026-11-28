import assert from 'node:assert/strict';
import test from 'node:test';

import {
  requestHttpSessionSnapshot,
  resetHttpSessionSnapshotCache,
} from '../../src/session/http-session-loader';

test('focus ack 超时不允许丢弃已成功的 HTTP 快照', async () => {
  resetHttpSessionSnapshotCache();
  const messages: Record<string, unknown>[] = [];
  const fallbacks: Record<string, unknown>[] = [];
  let listenerReady = false;
  let sentFocus = false;
  let rejectFocus: ((error: Error) => void) | null = null;
  const options = {
    sessionId: 'session-a',
    loadRequestId: 'request-1',
    reason: 'foreground_resync',
    authToken: 'token-a',
    sendFocus: () => {
      // 监听器必须在 send 前注册，否则快速 ack 会被错过。
      assert.equal(listenerReady, true);
      sentFocus = true;
    },
    waitForFocusAck: () => {
      listenerReady = true;
      return new Promise((_resolve, reject) => { rejectFocus = reject; });
    },
    fetchJson: async () => {
      // 保证 focus 先超时、HTTP 后到达，覆盖生产日志中的时序。
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(JSON.stringify({
        ok: true,
        snapshot: {
          sessionId: 'session-a',
          loadRequestId: 'request-1',
          authoritative: true,
          messages: [{ role: 'user', content: 'hello' }],
          historyTotal: 1,
          historyBuffered: 1,
          historyPending: false,
        },
      }), { status: 200 });
    },
    apply: (message: Record<string, unknown>) => messages.push(message),
    fallback: (message: Record<string, unknown>) => fallbacks.push(message),
    log: () => {},
  };

  requestHttpSessionSnapshot(options as any);
  assert.equal(sentFocus, true);
  rejectFocus?.(new Error('focus timeout'));
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.deepEqual(fallbacks, []);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'session_info');
});

test('focus ack 重试有上限，最终失败交给 onFocusFailure', async () => {
  resetHttpSessionSnapshotCache();
  const messages: Record<string, unknown>[] = [];
  const focusFailures: any[] = [];
  const focusMessages: Record<string, unknown>[] = [];
  requestHttpSessionSnapshot({
    sessionId: 'session-timeout',
    loadRequestId: 'request-timeout',
    reason: 'foreground_resync',
    authToken: 'token-a',
    // 本用例只模拟 focus ack 失败；HTTP 本身须在总超时内返回，不能靠忽略 abort 掩盖请求超时。
    timeoutMs: 400,
    sendFocus: (message) => focusMessages.push(message),
    waitForFocusAck: () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('timeout')), 5)),
    fetchJson: async () => {
      // 让 focus 重试先完成，避免 HTTP 成功移除当前请求后中断重试计数。
      await new Promise((resolve) => setTimeout(resolve, 200));
      return new Response(JSON.stringify({
        ok: true,
        snapshot: {
          sessionId: 'session-timeout',
          loadRequestId: 'request-timeout',
          authoritative: true,
          messages: [],
          historyTotal: 0,
          historyBuffered: 0,
          historyPending: false,
        },
      }), { status: 200 });
    },
    apply: (message) => messages.push(message),
    fallback: (message) => { throw new Error('focus 失败不应触发 WebSocket fallback'); },
    onFocusFailure: (value) => focusFailures.push(value),
    log: () => {},
  });
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.equal(focusMessages.length, 3);
  assert.equal(focusMessages[1].focusRetry, true);
  assert.equal(focusMessages[2].focusAttempt, 3);
  assert.deepEqual(focusFailures, [{
    sessionId: 'session-timeout',
    loadRequestId: 'request-timeout',
  }]);
  assert.equal(messages.length, 1);
});

test('deterministic snapshot 错误终止 focus recovery', async () => {
  resetHttpSessionSnapshotCache();
  const messages: Record<string, unknown>[] = [];
  const focusMessages: Record<string, unknown>[] = [];
  const focusFailures: any[] = [];
  const fallbacks: Record<string, unknown>[] = [];
  requestHttpSessionSnapshot({
    sessionId: 'session-missing',
    loadRequestId: 'request-missing',
    reason: 'foreground_resync',
    authToken: 'token-a',
    sendFocus: (message) => focusMessages.push(message),
    waitForFocusAck: () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('timeout')), 10)),
    fetchJson: async () => new Response(null, { status: 404 }),
    apply: (message) => messages.push(message),
    fallback: (message) => fallbacks.push(message),
    onFocusFailure: (value) => focusFailures.push(value),
    log: () => {},
  });
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.deepEqual(fallbacks, []);
  assert.deepEqual(focusFailures, []);
  assert.equal(focusMessages.length, 1);
  assert.equal(messages[0]?.type, 'error');
});
