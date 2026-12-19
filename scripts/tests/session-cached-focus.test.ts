import assert from 'node:assert/strict';
import test from 'node:test';
import { runCachedSessionFocus } from '../../src/session/session-cached-focus';
import { getCachedFocusDecision } from '../../src/session/session-cached-focus';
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

test('focus 版本相同但通知版更新时必须刷新缓存正文', () => {
  const decision = getCachedFocusDecision({ updated: 'same-time', eventSequence: 7, notificationVersion: 3 }, {
    updated: 'same-time', eventSequence: 7, notificationVersion: 4, isRunning: false,
  });
  assert.equal(decision.current, false);
  assert.equal(decision.reason, 'notification_version_changed');
});

test('旧 focus 协议未回显通知版时沿用旧版本校验', () => {
  const decision = getCachedFocusDecision({ updated: 'same-time', eventSequence: 7, notificationVersion: 3 }, {
    updated: 'same-time', eventSequence: 7, isRunning: false,
  });
  assert.equal(decision.current, true);
  assert.equal(decision.reason, 'current_window');
});

test('focus 有通知版但旧缓存没有时刷新以确认正文来源', () => {
  const decision = getCachedFocusDecision({ updated: 'same-time', eventSequence: 7 }, {
    updated: 'same-time', eventSequence: 7, notificationVersion: 1, isRunning: false,
  });
  assert.equal(decision.current, false);
  assert.equal(decision.reason, 'notification_version_changed');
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

/** 磁盘缓存恢复必须逐项取得同一正文身份，旧协议及缺字段全部转权威校正。 */
test('磁盘缓存只接受同一 updated、通知版、事件序号和非运行回执', async t => {
  const base = { updated: 'v1', eventSequence: 8, notificationVersion: 4, isRunning: false };
  for (const [label, ack] of [
    ['same-version', base],
    ['different-time', { ...base, updated: 'v2' }],
    ['different-notification', { ...base, notificationVersion: 5 }],
    ['different-sequence', { ...base, eventSequence: 9 }],
    ['missing-version', { eventSequence: 8, notificationVersion: 4, isRunning: false }],
    ['missing-notification', { updated: 'v1', eventSequence: 8, isRunning: false }],
    ['old-protocol', { updated: 'v1', isRunning: false }],
    ['running', { ...base, isRunning: true }],
  ] as const) {
    await t.test(label, async () => {
      let outcome = '';
      try {
        await runCachedSessionFocus({ sessionId: 'disk', loadRequestId: label, updated: 'v1', eventSequence: 8,
          notificationVersion: 4, requireExactVersionEvidence: true, isCurrent: () => true, canReuse: () => true,
          send: () => {}, wait: async () => ack, onCancelled: () => {}, log: () => {},
          onConfirmed: () => { outcome = 'confirmed'; }, onRefresh: () => { outcome = 'refresh'; }, onError: error => { throw error; },
        });
        assert.equal(outcome, label === 'same-version' ? 'confirmed' : 'refresh');
      } finally { resetSnapshotRequests(); }
    });
  }
});

test('磁盘缓存 focus 返回后若缓存已失效，不确认也不刷新旧目标', async () => {
  let current = true, outcome = '';
  try {
    await runCachedSessionFocus({ sessionId: 'disk', loadRequestId: 'invalidated', updated: 'v1', eventSequence: 8,
      notificationVersion: 4, requireExactVersionEvidence: true, isCurrent: () => current, canReuse: () => true,
      send: () => {}, wait: async () => {
        current = false;
        return { updated: 'v1', eventSequence: 8, notificationVersion: 4, isRunning: false };
      }, onCancelled: () => {}, log: () => {},
      onConfirmed: () => { outcome = 'confirmed'; }, onRefresh: () => { outcome = 'refresh'; }, onError: error => { throw error; },
    });
    assert.equal(outcome, '');
  } finally { resetSnapshotRequests(); }
});
