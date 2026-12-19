import assert from 'node:assert/strict';
import test from 'node:test';
import { requestHttpSessionSnapshot, resetHttpSessionSnapshotCache,
  type HttpSessionSnapshotOptions } from '../../src/session/http-session-loader';

/** 显式控制 HTTP 失败时点，避免靠固定毫秒等待猜测异步流程已结束。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

for (const invalidation of ['navigation', 'credentials']) {
  test(`失败后的确认刚结束发生${invalidation}，旧请求不得发送正文`, async () => {
    resetHttpSessionSnapshotCache();
    let current = true, calls = 0;
    const fallbacks: unknown[] = [];
    const confirmed = deferred<void>();
    try {
      requestHttpSessionSnapshot({ sessionId: 'old-session', loadRequestId: 'old-request', authToken: 'token',
        hasAuthoritativeContent: () => true, cachedVersion: { updated: 'v1' },
        isCurrent: () => current, canReuseCachedVersion: () => current,
        fetchJson: async () => { throw new TypeError('network'); }, sendFocus: () => {},
        // 初次确认未知；失败恢复的确认才拿到版本变化结果。
        waitForFocusAck: async () => ++calls === 1 ? {} : { updated: 'v2', isRunning: false },
        apply: () => assert.fail('不得应用正文'), fallback: frame => fallbacks.push(frame), onNotChanged: () => {},
        log: event => {
          if (event === 'session-cache:focus-complete') queueMicrotask(() => { current = false; confirmed.resolve(); });
        },
      });
      await confirmed.promise;
      await flush();
      assert.equal(fallbacks.length, 0);
    } finally { resetHttpSessionSnapshotCache(); }
  });
}

for (const updated of ['v1', 'v2']) {
  test(`同一请求已有${updated}确认，HTTP失败不应重复确认`, async () => {
    resetHttpSessionSnapshotCache();
    let calls = 0;
    const failed = deferred<Response>(), acknowledged = deferred<void>(), settled = deferred<void>();
    const fallbacks: unknown[] = [];
    let unchanged = 0;
    try {
      const options: HttpSessionSnapshotOptions = {
        sessionId: 'session', loadRequestId: 'request', authToken: 'token',
        hasAuthoritativeContent: () => true, cachedVersion: { updated: 'v1', eventSequence: 1 },
        isCurrent: () => true, canReuseCachedVersion: () => true,
        fetchJson: async () => { await failed.promise; throw new TypeError('network'); }, sendFocus: () => {},
        waitForFocusAck: async () => { calls++; return { updated, eventSequence: 1, isRunning: false }; },
        apply: () => assert.fail('不得应用正文'),
        fallback: frame => { fallbacks.push(frame); settled.resolve(); },
        onNotChanged: () => { unchanged++; settled.resolve(); },
        log: event => { if (event === 'http-session-snapshot:focus-ack') acknowledged.resolve(); },
      };
      requestHttpSessionSnapshot(options);
      await acknowledged.promise;
      await flush();
      failed.resolve(new Response());
      await settled.promise;
      assert.equal(calls, 1);
      assert.equal(unchanged, updated === 'v1' ? 1 : 0);
      assert.equal(fallbacks.length, updated === 'v2' ? 1 : 0);
    } finally { resetHttpSessionSnapshotCache(); }
  });
}

/** 重连代次变化后不能复用旧连接的确认，未知结果也不能据此省略权威正文。 */
test('重连清除旧确认，HTTP失败后必须取得新连接的版本', async () => {
  const { resumeHttpSessionDownload } = await import('../../src/session/http-session-loader');
  resetHttpSessionSnapshotCache();
  const failed = deferred<void>(), acknowledged = deferred<void>(), settled = deferred<void>();
  let calls = 0, unchanged = 0, loads = 0;
  try {
    requestHttpSessionSnapshot({ sessionId: 'rebound', loadRequestId: 'request', authToken: 'token',
      hasAuthoritativeContent: () => true, cachedVersion: { updated: 'v1' },
      isCurrent: () => true, canReuseCachedVersion: () => true,
      fetchJson: async () => { await failed.promise; throw new TypeError('network'); }, sendFocus: () => {},
      waitForFocusAck: async () => {
        calls++;
        return calls === 1 ? { updated: 'v1', isRunning: false } : {};
      },
      apply: () => assert.fail('不得应用正文'),
      fallback: () => { loads++; settled.resolve(); }, onNotChanged: () => { unchanged++; settled.resolve(); },
      log: event => { if (event === 'http-session-snapshot:focus-ack') acknowledged.resolve(); },
    });
    await acknowledged.promise; await flush();
    assert.equal(resumeHttpSessionDownload('rebound', 'token', true), 'request');
    await flush();
    failed.resolve();
    await settled.promise;
    assert.equal(calls, 3, '新连接结果未知时，需要重新确认而非复用旧连接结果');
    assert.equal(unchanged, 0);
    assert.equal(loads, 1);
  } finally { resetHttpSessionSnapshotCache(); }
});

test('同时间同序号但通知版更新时，HTTP失败后的 focus 确认不能复用旧正文', async () => {
  resetHttpSessionSnapshotCache();
  let calls = 0, unchanged = 0, loads = 0;
  const settled = deferred<void>();
  try {
    requestHttpSessionSnapshot({ sessionId: 'notification-rebound', loadRequestId: 'request', authToken: 'token',
      hasAuthoritativeContent: () => true,
      cachedVersion: { updated: 'same-time', eventSequence: 7, notificationVersion: 3 },
      isCurrent: () => true, canReuseCachedVersion: () => true,
      fetchJson: async () => { throw new TypeError('network'); }, sendFocus: () => {},
      waitForFocusAck: async () => {
        calls++;
        return { updated: 'same-time', eventSequence: 7, notificationVersion: 4, isRunning: false };
      },
      apply: () => assert.fail('旧正文不能被确认为当前'),
      fallback: () => { loads++; settled.resolve(); },
      onNotChanged: () => { unchanged++; settled.resolve(); },
    });
    await settled.promise;
    assert.equal(calls, 1, '已有的权威 focus 确认足以发现通知版变化');
    assert.equal(unchanged, 0);
    assert.equal(loads, 1);
  } finally { resetHttpSessionSnapshotCache(); }
});

test('重连 focus 通知版比 HTTP 正文更新时要求再次校验正文', async () => {
  resetHttpSessionSnapshotCache();
  const { resumeHttpSessionDownload } = await import('../../src/session/http-session-loader');
  let calls = 0, revalidations = 0;
  const logs: string[] = [];
  const firstAck = deferred<void>(), secondAck = deferred<void>(), response = deferred<Response>(), settled = deferred<void>();
  try {
    requestHttpSessionSnapshot({ sessionId: 'notification-reconnect', loadRequestId: 'request', authToken: 'token',
      hasAuthoritativeContent: () => true, isCurrent: () => true,
      fetchJson: async () => response.promise, sendFocus: () => {},
      waitForFocusAck: async () => {
        calls++;
        if (calls === 1) { firstAck.resolve(); return { updated: 'same-time', eventSequence: 7, notificationVersion: 3 }; }
        secondAck.resolve();
        return { updated: 'same-time', eventSequence: 7, notificationVersion: 4 };
      },
      apply: () => ({ outcome: 'applied', ownsRepresentation: () => true }), fallback: () => assert.fail('不得降级'),
      onRevalidationRequired: () => { revalidations++; settled.resolve(); },
      log: event => logs.push(event),
    });
    await firstAck.promise;
    assert.equal(resumeHttpSessionDownload('notification-reconnect', 'token', true), 'request');
    await secondAck.promise;
    response.resolve(new Response(JSON.stringify({ ok: true, snapshot: {
      sessionId: 'notification-reconnect', loadRequestId: 'request', authoritative: true,
      updated: 'same-time', eventSequence: 7,
      notificationVersion: 3, messages: [], historyTotal: 0, historyBuffered: 0,
    } }), { status: 200 }));
    const didRevalidate = await Promise.race([settled.promise.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1500))]);
    assert.equal(didRevalidate, true, `事件: ${logs.join(', ')}`);
    assert.equal(revalidations, 1);
  } finally { resetHttpSessionSnapshotCache(); }
});
