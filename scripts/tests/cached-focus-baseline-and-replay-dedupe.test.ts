import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionReplayDeduplicator } from '../../src/session/session-replay-dedupe';
import { runCachedSessionFocus } from '../../src/session/session-cached-focus';
import { SessionSynchronizer } from '../../src/session/session-synchronizer';

Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });
Object.defineProperty(globalThis, 'location', { value: { protocol: 'http:', host: 'localhost' }, configurable: true });

test('SessionReplayDeduplicator 在窗口内合并递增在途重放、防御时钟回拨并支持到期延迟补发', async () => {
  const dedupe = new SessionReplayDeduplicator(2000);
  // 首次断层请求 afterSeq=39 放行。
  assert.equal(dedupe.shouldSend('s1', 39, 1000), true);
  // 2 秒内递增的 40/43/46 已被在途 39 覆盖，必须拦截。
  assert.equal(dedupe.shouldSend('s1', 40, 1100), false);
  assert.equal(dedupe.shouldSend('s1', 43, 1500), false);
  assert.equal(dedupe.shouldSend('s1', 46, 1900), false);
  // 系统时钟回拨（now < prev.sentAt）视为窗口失效，放行重发。
  assert.equal(dedupe.shouldSend('s1', 46, 500), true);
  // 若需要更早的起点（35 < 46），允许补发。
  assert.equal(dedupe.shouldSend('s1', 35, 600), true);
  // 窗口过期后允许重新发送。
  assert.equal(dedupe.shouldSend('s1', 46, 3000), true);
  // clear 后立即允许重新发送。
  dedupe.clear('s1');
  assert.equal(dedupe.shouldSend('s1', 46, 3100), true);

  // 被抑制的新缺口在剩余窗口到期后自动回调一次补发；clear 会取消待发定时器。
  const fastDedupe = new SessionReplayDeduplicator(25);
  const deferredSeqs: number[] = [];
  assert.equal(fastDedupe.shouldSend('s2', 39, 1000), true);
  assert.equal(fastDedupe.shouldSend('s2', 50, 1005, (seq) => deferredSeqs.push(seq)), false);
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.deepEqual(deferredSeqs, [50]);

  const cancelledSeqs: number[] = [];
  assert.equal(fastDedupe.shouldSend('s3', 39, 1000), true);
  assert.equal(fastDedupe.shouldSend('s3', 50, 1005, (seq) => cancelledSeqs.push(seq)), false);
  fastDedupe.clear('s3');
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.deepEqual(cancelledSeqs, []);
  fastDedupe.clearAll();
});

test('runCachedSessionFocus 在 reuse_window 确认时向 onConfirmed 透传服务端 eventSequence', async () => {
  let confirmedSeq: number | undefined;
  let refreshed = false;
  await runCachedSessionFocus({
    sessionId: '7affc318-a8e2-4eb1-9343-5ce21b8d036d',
    loadRequestId: 'load-1',
    updated: '2026-12-16T10:57:04.426Z',
    eventSequence: 49,
    isCurrent: () => true,
    canReuse: () => true,
    onCancelled: () => {},
    send: () => {},
    wait: async () => ({
      updated: '2026-12-16T10:57:04.426Z',
      eventSequence: 49,
      isRunning: false,
    }),
    log: () => {},
    onConfirmed: (seq) => { confirmedSeq = seq; },
    onRefresh: () => { refreshed = true; },
    onError: (err) => { throw err; },
  });
  assert.equal(refreshed, false);
  assert.equal(confirmedSeq, 49);
});

test('confirmCachedSessionBaseline 推进基线、在 syncing 态守卫不误改、并在同凭据重连后补发 ack', async () => {
  const handlers = await import('../../src/ws/handlers');
  const { connectionState } = await import('../../src/state');
  const sessionId = 'test-cached-focus-baseline';
  const base = handlers.captureMessageHandlerCheckpoint();
  const prevWs = connectionState.ws;
  const sentMessages: Array<Record<string, unknown>> = [];
  connectionState.ws = {
    readyState: 1,
    OPEN: 1,
    send(raw: string) { sentMessages.push(JSON.parse(raw)); },
  } as any;

  try {
    // 1. 从旧基线 39 推进到 49，并发送 session_event_ack(49)。
    handlers.restoreMessageHandlerCheckpoint({
      ...base,
      synchronization: [{
        sessionId,
        lastAppliedSeq: 39,
        pending: [],
        status: 'synced',
        awaitingSnapshot: false,
        hasBaseline: true,
      }],
    });
    handlers.confirmCachedSessionBaseline(sessionId, 49);

    const checkpoint = handlers.captureMessageHandlerCheckpoint();
    const row = checkpoint.synchronization.find((item) => item.sessionId === sessionId);
    assert.ok(row);
    assert.equal(row.lastAppliedSeq, 49);
    assert.equal(row.hasBaseline, true);
    assert.deepEqual(sentMessages, [{ type: 'session_event_ack', sessionId, lastAppliedSeq: 49 }]);

    // 验证推进基线到 49 后，紧接着到达的 seq=50 直接连续应用，不会产生 replayAfter。
    const sync = new SessionSynchronizer();
    sync.restoreCheckpoint(checkpoint.synchronization);
    const seq50Result = sync.receive({
      sessionId,
      eventId: 'evt-50',
      sessionSeq: 50,
      kind: 'snapshot',
      createdAt: '2026-12-16T11:02:43.500Z',
      payload: { snapshot: { sessionId } },
    });
    assert.equal(seq50Result.replayAfter, undefined);
    assert.equal(seq50Result.apply.length, 1);

    // 2. 同凭据重连后（lastAppliedSeq 已是 49），再次确认 49 仍会为新连接补发 session_event_ack(49)。
    sentMessages.length = 0;
    handlers.confirmCachedSessionBaseline(sessionId, 49);
    assert.deepEqual(sentMessages, [{ type: 'session_event_ack', sessionId, lastAppliedSeq: 49 }]);

    // 3. 序号为 0 时绝不发送 session_event_ack(0)。
    sentMessages.length = 0;
    handlers.restoreMessageHandlerCheckpoint({
      ...base,
      synchronization: [{
        sessionId,
        lastAppliedSeq: 0,
        pending: [],
        status: 'synced',
        awaitingSnapshot: false,
        hasBaseline: false,
      }],
    });
    handlers.confirmCachedSessionBaseline(sessionId, 0);
    assert.equal(sentMessages.length, 0);

    // 4. 处于 syncing（存在 pending 事件）时，confirmCachedSessionBaseline 必须直接返回不推进也不发 ack。
    sentMessages.length = 0;
    handlers.restoreMessageHandlerCheckpoint({
      ...base,
      synchronization: [{
        sessionId,
        lastAppliedSeq: 39,
        pending: [{
          sessionId,
          eventId: 'evt-45',
          sessionSeq: 45,
          kind: 'snapshot',
          createdAt: '2026-12-16T11:02:44.000Z',
          payload: { snapshot: { sessionId } },
        }],
        status: 'syncing',
        awaitingSnapshot: false,
        hasBaseline: true,
      }],
    });
    handlers.confirmCachedSessionBaseline(sessionId, 49);
    const afterSyncing = handlers.captureMessageHandlerCheckpoint().synchronization.find((item) => item.sessionId === sessionId);
    assert.equal(afterSyncing?.lastAppliedSeq, 39);
    assert.equal(sentMessages.length, 0);
  } finally {
    connectionState.ws = prevWs;
    handlers.restoreMessageHandlerCheckpoint(base);
  }
});
