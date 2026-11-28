/**
 * 非阻塞会话同步提示。
 *
 * 权威快照通常很快返回，此时不应打扰用户；超过阈值仍未返回时，
 * 用轻量状态条告诉用户“旧内容可见，但后台仍在同步”。
 */
export type SessionSyncHintElements = {
  getRoot(): HTMLElement | null;
  getLabel(): HTMLElement | null;
};

export type SessionSyncHintTimers = {
  delayMs: number;
  nowMs(): number;
  monotonicNowMs(): number;
  setTimeoutFn(handler: () => void, timeoutMs: number): unknown;
  clearTimeoutFn(timerId: unknown): void;
};

export type SessionSyncHintEvents = {
  onShown?(sessionId: string, delayMs: number, context: Record<string, unknown>): void;
  onHidden?(sessionId: string | null, reason: 'replaced' | 'cleared' | 'completed', context: Record<string, unknown>): void;
  onMissingDom?(sessionId: string): void;
};

export type SessionSyncHintController = {
  showAfterDelay(sessionId: string, label: string, requestedAtMs?: number, context?: Record<string, unknown>): void;
  updateLabel(sessionId: string, label: string, context?: Record<string, unknown>): void;
  complete(sessionId?: string, endReason?: string): void;
  clear(sessionId?: string): void;
};

export function createSessionSyncHintController(
  elements: SessionSyncHintElements,
  timers: SessionSyncHintTimers,
  events: SessionSyncHintEvents = {},
): SessionSyncHintController {
  let timerId: unknown = 0;
  let activeSessionId: string | null = null;
  let shownSessionId: string | null = null;
  let pendingLabel = '';
  let requestedAtMs = 0;
  let shownAtMs = 0;
  let context: Record<string, unknown> = {};

  function clearTimer(): void {
    if (timerId === 0) return;
    timers.clearTimeoutFn(timerId);
    timerId = 0;
  }

  function hide(reason: 'replaced' | 'cleared' | 'completed', endReason?: string): void {
    const sessionId = shownSessionId;
    shownSessionId = null;
    const root = elements.getRoot();
    if (root) {
      root.classList.remove('show');
      root.classList.remove('warning');
      root.hidden = true;
    }
    if (sessionId) {
      const now = timers.monotonicNowMs();
      events.onHidden?.(sessionId, reason, { ...context, ...(endReason ? { endReason } : {}), elapsedMs: Math.max(0, now - requestedAtMs),
        visibleMs: Math.max(0, now - shownAtMs) });
    }
  }

  function resetActive(reason: 'replaced' | 'cleared' | 'completed', endReason?: string): void {
    clearTimer();
    hide(reason, endReason);
    activeSessionId = null;
  }

  function renderPendingElapsed(): void {
    const labelEl = elements.getLabel();
    if (!labelEl) return;
    const elapsedSeconds = Math.max(0, (timers.monotonicNowMs() - requestedAtMs) / 1000);
    labelEl.textContent = `${pendingLabel}（已等待 ${elapsedSeconds.toFixed(1)}s）`;
  }

  function scheduleElapsedRefresh(sessionId: string): void {
    const refresh = () => {
      timerId = 0;
      if (activeSessionId !== sessionId) return;
      renderPendingElapsed();
      scheduleElapsedRefresh(sessionId);
    };
    timerId = timers.setTimeoutFn(refresh, 100);
  }

  return {
    showAfterDelay(sessionId: string, label: string, startAtMs?: number, details = {}): void {
      // 只保留最新一次加载的提示；上一个等待中的请求被新请求替代时立即收敛。
      resetActive(activeSessionId ? 'replaced' : 'cleared');
      activeSessionId = sessionId;
      context = details;
      pendingLabel = label;
      // 转换请求链已等待时间，后续耗时不再受系统时钟跳变干扰。
      const scheduledWallMs = timers.nowMs();
      const scheduledAtMs = timers.monotonicNowMs();
      const priorElapsedMs = Math.max(0, scheduledWallMs - (startAtMs ?? scheduledWallMs));
      requestedAtMs = scheduledAtMs - priorElapsedMs;
      const remainingDelayMs = Math.max(0, timers.delayMs - priorElapsedMs);
      const dueAtMs = scheduledWallMs + remainingDelayMs;
      const monotonicDueAtMs = scheduledAtMs + remainingDelayMs;
      timerId = timers.setTimeoutFn(() => {
        timerId = 0;
        if (activeSessionId !== sessionId) return;
        const root = elements.getRoot();
        const labelEl = elements.getLabel();
        if (!root || !labelEl) {
          // 静态节点缺失时不能让提示静默失败；UI 层负责输出排查日志。
          events.onMissingDom?.(sessionId);
          return;
        }
        root.classList.add('show');
        root.classList.add('warning');
        renderPendingElapsed();
        root.hidden = false;
        shownSessionId = sessionId;
        // 阈值是配置值，实际触发时间须独立记录才能识别页面调度停顿。
        shownAtMs = timers.monotonicNowMs();
        events.onShown?.(sessionId, timers.delayMs, { ...context, dueAtMs, shownAtMs: timers.nowMs(),
          timerLateMs: Math.max(0, shownAtMs - monotonicDueAtMs), elapsedMs: Math.max(0, shownAtMs - requestedAtMs) });

        // 警告保持等待期间持续刷新耗时；这里用轻量 100ms 定时器即可满足一位小数展示。
        scheduleElapsedRefresh(sessionId);
      }, remainingDelayMs);
    },
    updateLabel(sessionId, label, details) {
      if (activeSessionId !== sessionId) return;
      pendingLabel = label;
      if (details) context = { ...context, ...details };
      if (shownSessionId === sessionId) renderPendingElapsed();
    },
    complete(sessionId, endReason) {
      // 错误示范：请求已结束后仍保留“正在加载”两秒，会让已可读的消息看起来尚未完成。
      if (sessionId && activeSessionId && activeSessionId !== sessionId) return;
      resetActive('completed', endReason);
    },
    clear(sessionId?: string): void {
      // 指定 sessionId 时，不清理其他会话的提示；空调用表示全局结束。
      if (sessionId && activeSessionId && activeSessionId !== sessionId) return;
      resetActive('cleared');
    },
  };
}
