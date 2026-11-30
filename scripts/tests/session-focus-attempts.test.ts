import assert from 'node:assert/strict';
import test from 'node:test';
import { waitForSessionFocus } from '../../src/session/session-focus-attempts';

/** 确认回调失败必须保留原始异常，不能误报网络超时或再次发送。 */
test('focus 确认回调异常不进入超时重试', async () => {
  const failure = new Error('确认回调错误');
  let sent = 0, timeouts = 0;
  await assert.rejects(waitForSessionFocus({ sessionId: 'focus', loadRequestId: 'request', timeoutMs: 1000,
    isCurrent: () => true, wait: async () => ({ updated: 'v1' }), send: () => { sent++; },
    onTimeout: () => { timeouts++; }, onAcknowledged: () => { throw failure; },
  }), error => error === failure);
  assert.equal(sent, 1);
  assert.equal(timeouts, 0);
});

/** 等待先于发送，才能接住同一事件循环里的确认；旧请求的确认没有业务效力。 */
test('focus 先监听后发送，等待期间失效则忽略确认', async () => {
  let registered = false, current = true, acknowledged = false;
  const result = await waitForSessionFocus({ sessionId: 'focus', loadRequestId: 'request', timeoutMs: 1000,
    isCurrent: () => current, wait: async () => { registered = true; return { updated: 'v1' }; },
    send: () => { assert.equal(registered, true); current = false; },
    onTimeout: () => assert.fail('旧请求不能触发超时重试'), onAcknowledged: () => { acknowledged = true; },
  });
  assert.equal(result.status, 'cancelled');
  assert.equal(acknowledged, false);
});

/** 连接断开/重连期间直接短路，避免空等 3×1s 触发 3 次无效 focus_session 发送。 */
test('focus 在 canSend 为假时立即短路失败且不发送', async () => {
  let sent = 0, timeouts = 0;
  const result = await waitForSessionFocus({
    sessionId: 'focus', loadRequestId: 'request', timeoutMs: 1000,
    isCurrent: () => true, canSend: () => false,
    wait: async () => ({ updated: 'v1' }),
    send: () => { sent++; },
    onTimeout: () => { timeouts++; },
  });
  assert.equal(result.status, 'failed');
  assert.equal(sent, 0);
  assert.equal(timeouts, 0);
});
