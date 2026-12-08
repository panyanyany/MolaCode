import assert from 'node:assert/strict';
import test from 'node:test';
import { StreamingTurnReconciler } from '../../src/session/streaming-reconciler';

test('新 runtimeId 到达时即使旧回合未清除游标也必须立即应用恢复（根治 fb5257fe 事故）', () => {
  const reconciler = new StreamingTurnReconciler();
  const sessionId = 'fb5257fe-2430-4aeb-adc5-810929c64f35';

  // 上一轮恢复过，但未收到 ws:done 清理游标。
  reconciler.recordCursor(sessionId, 'rt-old', 50);

  // 新回合启动后收到 HTTP 快照或 resume_generating（runtimeId 不同）。
  const decision = reconciler.decideRecovery(
    sessionId,
    { runtimeId: 'rt-new', streamSeq: 12, hasContent: true },
    { hasStreamingElement: true, hasRenderedContent: false },
  );
  assert.equal(decision.action, 'apply');
  assert.equal(decision.reason, 'new_runtime');

  reconciler.recordCursor(sessionId, 'rt-new', 12);
  assert.deepEqual(reconciler.getCursor(sessionId), { runtimeId: 'rt-new', streamSeq: 12 });
});

test('同 runtimeId 按 streamSeq 单调比较：更高版本应用，相同/更旧且已有内容则幂等跳过', () => {
  const reconciler = new StreamingTurnReconciler();
  const sessionId = 'sess-monotonic';

  reconciler.recordCursor(sessionId, 'rt-1', 10);

  // 同版本且已有渲染内容 -> 幂等跳过（避免 HTTP 快照与 resume_generating 重复刷新）
  assert.equal(
    reconciler.decideRecovery(
      sessionId,
      { runtimeId: 'rt-1', streamSeq: 10, hasContent: true },
      { hasStreamingElement: true, hasRenderedContent: true },
    ).action,
    'ignore',
  );

  // 更高版本 -> 必须应用
  const newer = reconciler.decideRecovery(
    sessionId,
    { runtimeId: 'rt-1', streamSeq: 15, hasContent: true },
    { hasStreamingElement: true, hasRenderedContent: true },
  );
  assert.equal(newer.action, 'apply');
  assert.equal(newer.reason, 'newer_seq');

  // 同版本但本地气泡是空加载占位 -> 必须补齐
  const emptyView = reconciler.decideRecovery(
    sessionId,
    { runtimeId: 'rt-1', streamSeq: 10, hasContent: true },
    { hasStreamingElement: true, hasRenderedContent: false },
  );
  assert.equal(emptyView.action, 'apply');
  assert.equal(emptyView.reason, 'empty_view');
});

test('并行 focus_session 与在途 HTTP 快照竞态：跳号实时增量标记缺失前缀，不阻挡完整快照补齐（F-01）', () => {
  const reconciler = new StreamingTurnReconciler();
  const sessionId = 'sess-race';

  // 1) 重连期间 WS 先飘入一条跳号 delta (streamSeq=32 > 1) -> 放行但标记 hasCompletePrefix=false。
  const firstDelta = reconciler.decideDelta(sessionId, { runtimeId: 'rt-new', streamSeq: 32 });
  assert.equal(firstDelta.action, 'apply');
  assert.equal(reconciler.getCursor(sessionId)?.hasCompletePrefix, false);

  // 2) 随后在途 HTTP 快照 (streamSeq=31 < 32) 到达 -> 命中 missing_prefix，补齐 1..31 完整前缀！
  const snapDecision = reconciler.decideRecovery(
    sessionId,
    { runtimeId: 'rt-new', streamSeq: 31, hasContent: true },
    { hasStreamingElement: true, hasRenderedContent: true },
  );
  assert.equal(snapDecision.action, 'apply');
  assert.equal(snapDecision.reason, 'missing_prefix');

  // 3) 应用快照后游标对齐到 31 且标记前缀完整，重复 31 被忽略，32/33 可继续前推。
  reconciler.recordCursor(sessionId, 'rt-new', 31);
  assert.deepEqual(reconciler.getCursor(sessionId), { runtimeId: 'rt-new', streamSeq: 31 });
  assert.equal(
    reconciler.decideRecovery(
      sessionId,
      { runtimeId: 'rt-new', streamSeq: 31, hasContent: true },
      { hasStreamingElement: true, hasRenderedContent: true },
    ).action,
    'ignore',
  );
  assert.equal(reconciler.decideDelta(sessionId, { runtimeId: 'rt-new', streamSeq: 32 }).action, 'apply');

  // 4) 正常从首帧 streamSeq=1 起步时前缀完整，旧快照绝不会覆盖较新的本地流式正文。
  reconciler.clear(sessionId);
  assert.equal(reconciler.decideDelta(sessionId, { runtimeId: 'rt-seq', streamSeq: 1 }).action, 'apply');
  assert.equal(reconciler.decideDelta(sessionId, { runtimeId: 'rt-seq', streamSeq: 2 }).action, 'apply');
  assert.equal(
    reconciler.decideRecovery(
      sessionId,
      { runtimeId: 'rt-seq', streamSeq: 1, hasContent: true },
      { hasStreamingElement: true, hasRenderedContent: true },
    ).action,
    'ignore',
  );
});

test('prev.runtimeId === null 切换显式 runtimeId 在三个方法间一致重置游标（F-04）', () => {
  const reconciler = new StreamingTurnReconciler();
  const sessionId = 'sess-null-rt';

  reconciler.recordCursor(sessionId, null, 10);
  assert.equal(
    reconciler.decideRecovery(
      sessionId,
      { runtimeId: 'rt-new', streamSeq: 2, hasContent: true },
      { hasStreamingElement: true, hasRenderedContent: true },
    ).reason,
    'new_runtime',
  );
  reconciler.recordCursor(sessionId, 'rt-new', 2);
  // 游标必须重置到 2，而不是沿用旧的 Math.max(10, 2) = 10。
  assert.deepEqual(reconciler.getCursor(sessionId), { runtimeId: 'rt-new', streamSeq: 2 });
  assert.equal(reconciler.decideDelta(sessionId, { runtimeId: 'rt-new', streamSeq: 3 }).action, 'apply');

  // 直接经 decideDelta 从 null runtimeId 切到显式 runtimeId 也要重置。
  reconciler.clear(sessionId);
  reconciler.recordCursor(sessionId, null, 10);
  const deltaDecision = reconciler.decideDelta(sessionId, { runtimeId: 'rt-next', streamSeq: 1 });
  assert.equal(deltaDecision.action, 'apply');
  assert.equal(deltaDecision.reason, 'new_runtime');
  assert.deepEqual(reconciler.getCursor(sessionId), { runtimeId: 'rt-next', streamSeq: 1 });
});

test('实时增量按 streamSeq 拦截快照恢复后的迟到重复帧，并放行新帧', () => {
  const reconciler = new StreamingTurnReconciler();
  const sessionId = 'sess-delta';

  reconciler.recordCursor(sessionId, 'rt-1', 20);

  // 迟到旧帧 -> 忽略
  const stale = reconciler.decideDelta(sessionId, { runtimeId: 'rt-1', streamSeq: 19 });
  assert.equal(stale.action, 'ignore');
  assert.equal(stale.reason, 'stale_delta');
  assert.equal(reconciler.decideDelta(sessionId, { runtimeId: 'rt-1', streamSeq: 20 }).action, 'ignore');

  // 新帧 -> 放行并推进游标
  const fresh = reconciler.decideDelta(sessionId, { runtimeId: 'rt-1', streamSeq: 21 });
  assert.equal(fresh.action, 'apply');
  assert.equal(fresh.reason, 'advance');
  assert.deepEqual(reconciler.getCursor(sessionId), { runtimeId: 'rt-1', streamSeq: 21 });
});

test('多子回合 turnSegmentStart 记录、按新 runtimeId 自动归零、终态清理与检查点往返（F-05）', () => {
  const reconciler = new StreamingTurnReconciler();
  const sessionId = 'sess-lifecycle';

  reconciler.recordCursor(sessionId, 'rt-1', 5);
  reconciler.markTurnBoundary(sessionId, 'rt-1', 2);
  assert.equal(reconciler.getTurnSegmentStart(sessionId, 'rt-1'), 2);
  // 切换新 runtimeId 时自动返回 0，不误切新回合分段。
  assert.equal(reconciler.getTurnSegmentStart(sessionId, 'rt-2'), 0);

  const captured = reconciler.capture();
  assert.deepEqual(captured, [[sessionId, { runtimeId: 'rt-1', streamSeq: 5, turnSegmentStart: 2 }]]);

  const restored = new StreamingTurnReconciler();
  restored.restore(captured);
  assert.deepEqual(restored.getCursor(sessionId), { runtimeId: 'rt-1', streamSeq: 5, turnSegmentStart: 2 });

  // 兼容旧录制检查点缺失 streamingCursors
  restored.restore(undefined);
  assert.equal(restored.getCursor(sessionId), null);

  // 无 streamSeq 的旧载荷在本地空视图时仍可兜底恢复
  assert.equal(
    restored.decideRecovery(
      sessionId,
      { runtimeId: null, streamSeq: null, hasContent: true },
      { hasStreamingElement: true, hasRenderedContent: false },
    ).action,
    'apply',
  );
  // 已有可见内容时，无任何游标的旧快照不得盲目覆盖
  assert.equal(
    restored.decideRecovery(
      sessionId,
      { runtimeId: null, streamSeq: null, hasContent: true },
      { hasStreamingElement: true, hasRenderedContent: true },
    ).action,
    'ignore',
  );

  reconciler.clear(sessionId);
  assert.equal(reconciler.getCursor(sessionId), null);
});
