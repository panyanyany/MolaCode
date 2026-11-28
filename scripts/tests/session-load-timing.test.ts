import assert from 'node:assert/strict';
import test from 'node:test';

import { createSessionLoadTimingTracker } from '../../src/session/session-load-timing';

test('导航放弃和认证重置结束计时，连接中断仍允许续接', () => {
  let now = 1000;
  const completed: { attempt: number; chainElapsedMs: number }[] = [];
  const tracker = createSessionLoadTimingTracker({ now: () => now, onComplete: value => completed.push(value) });
  const abandoned = tracker.begin('a', 'session_navigation', { scope: 'token' });
  tracker.cancel('a', abandoned);
  now = 60000;
  const next = tracker.begin('a', 'reconnect_resync', { scope: 'token' });
  now += 100;
  tracker.complete({ sessionId: 'a', loadRequestId: next, receivedAt: now, payloadBytes: null, messageCount: 0 });
  assert.equal(completed[0].attempt, 1);
  assert.equal(completed[0].chainElapsedMs, 100);
  tracker.begin('a', 'session_navigation', { scope: 'token' });
  tracker.reset();
  const fresh = tracker.begin('a', 'reconnect_resync', { scope: 'token' });
  tracker.complete({ sessionId: 'a', loadRequestId: fresh, receivedAt: now, payloadBytes: null, messageCount: 0 });
  assert.equal(completed[1].attempt, 1);
});

test('同一会话的两个加载用 loadRequestId 分别匹配计时', () => {
  let currentMs = 1000;
  const completed: any[] = [];
  const tracker = createSessionLoadTimingTracker({
    now: () => currentMs,
    onComplete: (timing) => completed.push(timing),
  });

  const firstId = tracker.begin('session-a', 'completion_sync');
  currentMs = 1010;
  const secondId = tracker.begin('session-a', 'active_session_refresh');
  assert.notEqual(firstId, secondId);

  tracker.complete({
    sessionId: 'session-a',
    loadRequestId: firstId,
    receivedAt: 1100,
    payloadBytes: 700,
    messageCount: 12,
  });
  assert.equal(completed.length, 1);
  assert.equal(completed[0].loadRequestId, firstId);
  assert.equal(completed[0].reason, 'completion_sync');

  currentMs = 1200;
  tracker.complete({
    sessionId: 'session-a',
    loadRequestId: secondId,
    // 轻量focus确认没有HTTP正文，完成通道应使用实际WS。
    transport: 'ws',
    receivedAt: 1110,
    payloadBytes: null,
    messageCount: 12,
  });
  assert.equal(completed.length, 2);
  assert.equal(completed[1].loadRequestId, secondId);
  assert.equal(completed[1].requestToReceiveMs, 100);
  assert.equal(completed[1].receiveToApplyMs, 90);
  assert.equal(completed[1].transport, 'ws');
});

test('未知请求 ID 不产生计时结果', () => {
  const completed: any[] = [];
  const tracker = createSessionLoadTimingTracker({
    now: () => 1000,
    onComplete: (timing) => completed.push(timing),
  });

  tracker.complete({
    sessionId: 'session-a',
    loadRequestId: 'unknown',
    receivedAt: 1100,
    payloadBytes: null,
    messageCount: 1,
  });

  assert.deepEqual(completed, []);
});

test('UI 请求身份清除后仍累计同凭据重连，凭据不写入日志也不跨分区继承', () => {
  let clock = 1000;
  const completed: any[] = [];
  const tracker = createSessionLoadTimingTracker({ now: () => clock, onComplete: timing => completed.push(timing) });
  const first = tracker.begin('s', 'foreground_resync', { scope: 'private-a', transport: 'http' });
  clock = 5000;
  const reconnect = tracker.begin('s', 'reconnect_resync', { scope: 'private-a', transport: 'http' });
  clock = 7000;
  tracker.complete({ sessionId: 's', loadRequestId: reconnect, receivedAt: 6900, payloadBytes: null, messageCount: 1 });
  assert.equal(completed[0].chainRequestId, first); assert.equal(completed[0].chainElapsedMs, 6000);
  assert.equal(JSON.stringify(completed).includes('private-a'), false);
  const other = tracker.begin('s', 'reconnect_resync', { scope: 'private-b' });
  tracker.complete({ sessionId: 's', loadRequestId: other, receivedAt: clock, payloadBytes: null, messageCount: 1 });
  assert.equal(completed[1].attempt, 1);
  const next = tracker.begin('s', 'reconnect_resync', { scope: 'private-a' });
  tracker.complete({ sessionId: 's', loadRequestId: next, receivedAt: clock, payloadBytes: null, messageCount: 1 });
  assert.equal(completed[2].attempt, 1, '完成后的旧请求不能成为新一轮链路起点');
});

test('两次重连保留最初等待时间，并把 HTTP 超时与 WS 兜底等待分开', () => {
  let clock = 1000;
  const completed: any[] = [];
  const tracker = createSessionLoadTimingTracker({ now: () => clock, onComplete: value => completed.push(value) });
  const first = tracker.begin('a', 'active_session_refresh', { transport: 'http' });
  clock = 6000;
  tracker.markFallback('a', first);
  clock = 18500;
  const second = tracker.begin('a', 'reconnect_resync', { continuedFromRequestId: first, transport: 'http' });
  clock = 35000;
  const third = tracker.begin('a', 'reconnect_resync', { continuedFromRequestId: second, transport: 'http' });
  clock = 40000;
  tracker.markFallback('other', third);
  tracker.markFallback('a', third);
  clock = 40100;
  tracker.markFallback('a', third);
  clock = 45400;
  tracker.complete({ sessionId: 'a', loadRequestId: third, receivedAt: 45300, payloadBytes: 100, messageCount: 12 });
  assert.equal(completed[0].chainRequestId, first);
  assert.equal(completed[0].chainElapsedMs, 44400);
  assert.equal(completed[0].attempt, 3);
  assert.equal(completed[0].httpBeforeFallbackMs, 5000);
  assert.equal(completed[0].wsFallbackWaitMs, 5300);
  assert.equal(completed[0].transport, 'ws');
  assert.equal(completed[0].receiveToApplyMs, 100);
});

test('普通导航不继承旧链路，恢复请求只匹配约定后缀并防重复', () => {
  const completed: any[] = [];
  const tracker = createSessionLoadTimingTracker({ now: () => 1000, onComplete: value => completed.push(value) });
  const first = tracker.begin('a', 'completion_sync');
  const next = tracker.begin('a', 'active_session_refresh', { continuedFromRequestId: first, transport: 'http' });
  const complete = (loadRequestId: string) => tracker.complete({ sessionId: 'a', loadRequestId, receivedAt: 1000, payloadBytes: null, messageCount: 0 });
  complete(`${next}:arbitrary`);
  assert.equal(completed.length, 0);
  complete(`${next}:authoritative-recovery`);
  complete(`${next}:authoritative-recovery`);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].chainRequestId, next);
  assert.equal(completed[0].attempt, 1);
  assert.equal(completed[0].transport, 'ws');
});

test('显式缓存 focus 续接仍受会话和凭据隔离，普通刷新不自动继承', () => {
  let now = 0;
  const summaries: any[] = [];
  const tracker = createSessionLoadTimingTracker({ now: () => now, onComplete: value => summaries.push(value) });
  const focus = tracker.begin('s', 'active_session_refresh', { scope: 'a', transport: 'ws' });
  now = 3000;
  const http = tracker.begin('s', 'active_session_refresh', { continuedFromRequestId: focus, continuation: 'cache_focus', scope: 'a', transport: 'http' });
  tracker.complete({ sessionId: 's', loadRequestId: http, receivedAt: now, payloadBytes: null, messageCount: 1 });
  assert.equal(summaries[0].chainRequestId, focus); assert.equal(summaries[0].chainElapsedMs, 3000);
  const other = tracker.begin('s', 'active_session_refresh', { scope: 'a' });
  now = 4000;
  const changed = tracker.begin('s', 'active_session_refresh', { continuedFromRequestId: other, continuation: 'cache_focus', scope: 'b' });
  tracker.complete({ sessionId: 's', loadRequestId: changed, receivedAt: now, payloadBytes: null, messageCount: 1 });
  assert.equal(summaries[1].chainRequestId, changed); assert.equal(summaries[1].attempt, 1);
});
