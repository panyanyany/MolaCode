import assert from 'node:assert/strict';
import test from 'node:test';

import { createSessionSyncHintController } from '../../src/session/session-sync-hint';

type PendingTimer = { id: number; handler: () => void; delay: number; fireAt: number };

function createHarness() {
  const classes = new Set<string>();
  const root = {
    hidden: true,
    classList: {
      add: (name: string) => classes.add(name),
      remove: (name: string) => classes.delete(name),
    },
  } as unknown as HTMLElement;
  const label = { textContent: '' } as unknown as HTMLElement;
  const pending: PendingTimer[] = [];
  let nextTimerId = 1;
  let nowMs = 0;
  let wallOffsetMs = 0;
  const events: Array<{ type: string; sessionId: string | null; detail?: any }> = [];
  const controller = createSessionSyncHintController(
    { getRoot: () => root, getLabel: () => label },
    {
      delayMs: 2000,
      nowMs: () => nowMs + wallOffsetMs,
      monotonicNowMs: () => nowMs,
      setTimeoutFn: (handler, delay) => {
        const id = nextTimerId++;
        pending.push({ id, handler, delay, fireAt: nowMs + delay });
        return id;
      },
      clearTimeoutFn: (id) => {
        const index = pending.findIndex((timer) => timer.id === id);
        if (index >= 0) pending.splice(index, 1);
      },
    },
    {
      onShown: (sessionId, delayMs, context) => events.push({ type: 'shown', sessionId, detail: delayMs, ...context }),
      onHidden: (sessionId, reason, context) => events.push({ type: 'hidden', sessionId, detail: reason, ...context }),
    },
  );

  // 推进模拟时钟并触发到期定时器，覆盖展示后的持续计时与完成后立即清理。
  function advanceTime(durationMs: number) {
    const targetMs = nowMs + durationMs;
    while (nowMs < targetMs) {
      nowMs = Math.min(targetMs, ...pending.map((timer) => timer.fireAt));
      const dueTimers = pending
        .filter((timer) => timer.fireAt <= nowMs)
        .sort((left, right) => left.fireAt - right.fireAt || left.id - right.id);
      for (const timer of dueTimers) {
        const index = pending.findIndex((pendingTimer) => pendingTimer.id === timer.id);
        if (index >= 0) pending.splice(index, 1);
        timer.handler();
      }
    }
  }

  return { controller, root, label, events, advanceTime, classes,
    jumpWallClock(offsetMs: number) { wallOffsetMs += offsetMs; },
    runFirstTimerLate(atMs: number) { nowMs = atMs; pending.shift()!.handler(); } };
}

test('非阻塞同步在 2 秒前保持完全不可见', () => {
  const harness = createHarness();

  harness.controller.showAfterDelay('session-a', '正在同步最新消息…', 0);
  harness.advanceTime(1999);

  assert.equal(harness.root.hidden, true);
  assert.equal(harness.classes.has('show'), false);
  assert.equal(harness.classes.has('warning'), false);
  assert.equal(harness.events.length, 0);
});

test('超过 2 秒显示警告提示并持续更新等待耗时', () => {
  const harness = createHarness();
  const loadLabel = '正在载入 "项目" 的最新消息…';

  harness.controller.showAfterDelay('session-a', loadLabel, 0);
  harness.advanceTime(2000);

  assert.equal(harness.root.hidden, false);
  assert.equal(harness.classes.has('show'), true);
  assert.equal(harness.classes.has('warning'), true);
  assert.equal(harness.label.textContent, `${loadLabel}（已等待 2.0s）`);

  harness.advanceTime(400);
  assert.equal(harness.root.hidden, false);
  assert.equal(harness.classes.has('warning'), true);
  assert.equal(harness.label.textContent, `${loadLabel}（已等待 2.4s）`);
});

test('已显示的同步提示在完成后立即隐藏', () => {
  const harness = createHarness();
  const loadLabel = '正在载入 "项目" 的最新消息…';

  harness.controller.showAfterDelay('session-a', loadLabel, 0);
  harness.advanceTime(2400);
  harness.controller.complete('session-a');

  assert.equal(harness.root.hidden, true);
  assert.equal(harness.classes.has('show'), false);
  assert.equal(harness.classes.has('warning'), false);
  assert.notEqual(harness.label.textContent, '已同步最新消息');
});

test('失败最终信号同样立即结束等待提示', () => {
  const harness = createHarness();
  const loadLabel = '正在载入 "项目" 的最新消息…';

  harness.controller.showAfterDelay('session-a', loadLabel, 0);
  harness.advanceTime(2000);
  harness.controller.complete('session-a');
  assert.equal(harness.root.hidden, true);
  assert.notEqual(harness.label.textContent, '已同步最新消息');
});

test('2 秒内完成时不补弹任何提示', () => {
  const harness = createHarness();

  harness.controller.showAfterDelay('session-a', '正在同步最新消息…', 0);
  harness.advanceTime(1200);
  harness.controller.complete('session-a');
  harness.advanceTime(3000);

  assert.equal(harness.root.hidden, true);
  assert.equal(harness.events.filter((event) => event.type === 'shown').length, 0);
  assert.notEqual(harness.label.textContent, '已同步最新消息');
});

test('迟到的同步提示记录预定与实际触发时间，收尾只记录一次', () => {
  const harness = createHarness();
  harness.controller.showAfterDelay('session-a', '同步中', 0);
  harness.runFirstTimerLate(58000);
  harness.advanceTime(400);
  harness.controller.complete('session-a');
  assert.deepEqual(harness.events, [
    { type: 'shown', sessionId: 'session-a', detail: 2000, dueAtMs: 2000, shownAtMs: 58000, timerLateMs: 56000, elapsedMs: 58000 },
    { type: 'hidden', sessionId: 'session-a', detail: 'completed', elapsedMs: 58400, visibleMs: 400 },
  ]);
});

test('系统时钟跳变不影响迟到量和可见时长，隐藏记录保留加载失败原因', () => {
  const harness = createHarness();
  harness.controller.showAfterDelay('session-a', '同步中', 0);
  harness.jumpWallClock(60_000);
  harness.runFirstTimerLate(2500);
  harness.advanceTime(400);
  harness.controller.complete('session-a', 'recovery_failed');
  assert.deepEqual(harness.events, [
    { type: 'shown', sessionId: 'session-a', detail: 2000, dueAtMs: 2000, shownAtMs: 62500, timerLateMs: 500, elapsedMs: 2500 },
    { type: 'hidden', sessionId: 'session-a', detail: 'completed', elapsedMs: 2900, visibleMs: 400, endReason: 'recovery_failed' },
  ]);
});
