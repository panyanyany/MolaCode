// 流式文字渲染调度器：保证同一轮只有一个 timer，并在会话/turn 边界可安全取消。
// 错误示范：不要在调用方或别的模块再持有一个流式文字 timer。多份 timer 会让旧调度写进
// 新气泡，表现为文字顺序错乱或整段丢失；cancel 也必须由 turn/会话边界显式调用。
export type StreamingRenderClock = {
  now: () => number;
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  clearTimeout: (timerId: unknown) => void;
};

export type StreamingRenderTiming = {
  requestedDelayMs: number;
  actualDelayMs: number;
};

export type StreamingRenderScheduler = {
  /** 已有 timer 时返回 false，调用方不能写入新的渲染调度。 */
  schedule: (delayMs: number, onRender: (timing: StreamingRenderTiming) => void) => boolean;
  /** turn 或会话边界必须取消旧 timer，避免它污染下一个气泡。 */
  cancel: () => void;
};

export function createStreamingRenderScheduler(clock: StreamingRenderClock): StreamingRenderScheduler {
  let timerId: unknown = null;
  let startedAt = 0;
  let requestedDelayMs = 0;

  function clearTimer(): void {
    if (timerId === null) return;
    clock.clearTimeout(timerId);
    timerId = null;
    startedAt = 0;
    requestedDelayMs = 0;
  }

  return {
    schedule(delayMs, onRender) {
      if (timerId !== null) return false;
      startedAt = clock.now();
      requestedDelayMs = delayMs;
      timerId = clock.setTimeout(() => {
        // 回调先清理活动状态，允许下一轮立即重新调度。
        const actualDelayMs = clock.now() - startedAt;
        const timing = { requestedDelayMs, actualDelayMs };
        timerId = null;
        startedAt = 0;
        requestedDelayMs = 0;
        onRender(timing);
      }, delayMs);
      return true;
    },
    cancel: clearTimer,
  };
}

const defaultStreamingRenderClock: StreamingRenderClock = {
  now: () => performance.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timerId) => clearTimeout(timerId as ReturnType<typeof setTimeout>),
};

// 前端运行时的全局调度器；state 仍只保存当前气泡事实，timer 生命周期集中在这里。
export const streamingRenderScheduler = createStreamingRenderScheduler(defaultStreamingRenderClock);
