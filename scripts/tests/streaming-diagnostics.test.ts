import assert from 'node:assert/strict';
import test from 'node:test';
import { createStreamingDiagnostics } from '../../src/ui/chat/streaming-diagnostics';

function longTask(startTime: number, duration: number): PerformanceEntry {
  return { name: 'self', entryType: 'longtask', startTime, duration, toJSON: () => ({}) };
}

test('流式诊断用绝对时间锚定增量与绘制，快照收尾前取出待投递的长任务', () => {
  const events: { event: string; payload: Record<string, unknown> }[] = [];
  let now = 100;
  let callback: ((records: PerformanceEntry[]) => void) | undefined;
  let disconnected = false;
  const diagnostics = createStreamingDiagnostics({
    enabled: () => true,
    log: (event, payload) => events.push({ event, payload }),
    pendingTextLength: () => 7,
    clock: { now: () => now, timeOrigin: 1000 },
    createObserver: onEntries => {
      callback = onEntries;
      return {
        observe() {},
        takeRecords() {
          assert.equal(disconnected, false);
          return [longTask(230, 60), longTask(20, 60), longTask(350, 60)];
        },
        disconnect() { disconnected = true; },
      };
    },
  });
  try {
    diagnostics.start('session-a');
    now = 120;
    diagnostics.recordDelta(7);
    now = 210;
    diagnostics.recordFlush(9);
    callback!([longTask(150, 50)]);
    now = 310;
    diagnostics.finish('snapshot_reset', {
      reason: 'server_completed', targetSessionId: 'session-a', loadRequestId: 'load-a',
    });
    const summary = events.at(-1)!;
    assert.equal(summary.event, 'streaming-turn-summary');
    assert.equal(summary.payload.turnStartedAtMs, 1100);
    assert.equal(summary.payload.lastDeltaAfterStartMs, 20);
    assert.equal(summary.payload.lastFlushAfterStartMs, 110);
    assert.equal(summary.payload.longTaskCount, 2);
    assert.equal(summary.payload.longTaskObserverActive, true);
    assert.deepEqual(events.filter(item => item.event === 'main-thread-long-task').map(item => item.payload.startedAt), [150, 230]);
    assert.equal(disconnected, true);
    callback!([longTask(250, 50)]);
    diagnostics.finish('done');
    assert.equal(events.at(-1), summary);
  } finally {
    diagnostics.finish('test_cleanup');
  }
});

test('浏览器不支持长任务观察时仍记录流式摘要，并明确支持状态', () => {
  const events: Record<string, unknown>[] = [];
  const diagnostics = createStreamingDiagnostics({
    enabled: () => true,
    log: (_event, payload) => events.push(payload),
    pendingTextLength: () => 0,
    createObserver: () => undefined,
  });
  diagnostics.start('session-a');
  diagnostics.finish('done');
  assert.equal(events[0].longTaskObserverActive, false);
  assert.equal(events[0].longTaskCount, 0);
});
