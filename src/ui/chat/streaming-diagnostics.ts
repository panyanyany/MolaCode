export type SnapshotStreamingEnd = {
  reason: 'session_switch' | 'server_completed' | 'streaming_view_replaced';
  targetSessionId: string;
  loadRequestId: string | null;
};

type StreamingPerformanceTurn = {
  sequence: number;
  sessionId: string | null;
  startedAt: number;
  deltaCount: number;
  textLength: number;
  flushCount: number;
  maxGapMs: number;
  maxPendingTextLength: number;
  maxRenderDelayMs: number;
  maxFlushDurationMs: number;
  longTaskCount: number;
  lastDeltaAt: number | null;
  lastFlushAt: number | null;
  windowDeltaCount: number;
  windowTextLength: number;
  windowMaxGapMs: number;
};

type LongTaskObserver = Pick<PerformanceObserver, 'observe' | 'disconnect' | 'takeRecords'>;
type LongTaskEntry = PerformanceEntry & {
  attribution?: Array<{ containerId?: string; containerName?: string; containerSrc?: string; containerType?: string }>;
};
type DiagnosticsOptions = {
  enabled(): boolean;
  log(event: string, payload: Record<string, unknown>): void;
  pendingTextLength(): number;
  clock?: Pick<Performance, 'now' | 'timeOrigin'>;
  createObserver?: (onEntries: (entries: PerformanceEntry[]) => void) => LongTaskObserver | undefined;
};

function round(milliseconds: number): number {
  return Math.round(milliseconds * 100) / 100;
}

/** 浏览器不支持 Long Tasks 时仍记录增量与绘制时间，并在摘要中明确标记支持状态。 */
function createBrowserObserver(onEntries: (entries: PerformanceEntry[]) => void): LongTaskObserver | undefined {
  if (typeof PerformanceObserver === 'undefined' || !PerformanceObserver.supportedEntryTypes?.includes('longtask')) return;
  return new PerformanceObserver(list => onEntries(list.getEntries()));
}

/** 单调时钟用于耗时，timeOrigin 用于和 HTTP/WS 的绝对时间对齐。 */
export function createStreamingDiagnostics(options: DiagnosticsOptions) {
  const clock = options.clock ?? performance;
  const createObserver = options.createObserver ?? createBrowserObserver;
  let sequence = 0;
  let turn: StreamingPerformanceTurn | null = null;
  let observer: LongTaskObserver | undefined;
  let windowTimer: ReturnType<typeof setTimeout> | undefined;

  function flushWindow(): void {
    windowTimer = undefined;
    if (!turn?.windowDeltaCount || !options.enabled()) return;
    options.log('streaming-delta-window', {
      sessionId: turn.sessionId, streamSequence: turn.sequence,
      deltaCount: turn.windowDeltaCount, textLength: turn.windowTextLength,
      maxGapMs: round(turn.windowMaxGapMs), pendingTextLength: options.pendingTextLength(),
    });
    turn.windowDeltaCount = 0;
    turn.windowTextLength = 0;
    turn.windowMaxGapMs = 0;
  }

  /** 异步回调和收尾补读共用归属判断，允许跨过回合起点的长任务。 */
  function recordLongTasks(current: StreamingPerformanceTurn, entries: PerformanceEntry[], endedAt: number): void {
    for (const entry of entries as LongTaskEntry[]) {
      if (entry.duration < 50 || entry.startTime >= endedAt || entry.startTime + entry.duration <= current.startedAt) continue;
      current.longTaskCount += 1;
      options.log('main-thread-long-task', {
        sessionId: current.sessionId, streamSequence: current.sequence,
        durationMs: round(entry.duration), startedAt: round(entry.startTime),
        attribution: entry.attribution?.slice(0, 3).map(item => ({
          containerType: item.containerType || null, containerName: item.containerName || null,
          containerId: item.containerId || null, containerSrc: item.containerSrc || null,
        })) || [],
      });
    }
  }

  function finish(source: string, snapshot?: SnapshotStreamingEnd): void {
    const current = turn;
    if (!current) return;
    const endedAt = clock.now();
    // 错误示范：直接 disconnect 会清空尚未投递的长任务，摘要可能把阻塞误报为零。
    if (observer) recordLongTasks(current, observer.takeRecords(), endedAt);
    if (windowTimer !== undefined) {
      clearTimeout(windowTimer);
      flushWindow();
    }
    options.log('streaming-turn-summary', {
      sessionId: current.sessionId, streamSequence: current.sequence, source, ...(snapshot ? { snapshot } : {}),
      turnStartedAtMs: round(clock.timeOrigin + current.startedAt),
      durationMs: round(endedAt - current.startedAt),
      lastDeltaAfterStartMs: current.lastDeltaAt === null ? null : round(current.lastDeltaAt - current.startedAt),
      lastFlushAfterStartMs: current.lastFlushAt === null ? null : round(current.lastFlushAt - current.startedAt),
      deltaCount: current.deltaCount, textLength: current.textLength, flushCount: current.flushCount,
      maxGapMs: round(current.maxGapMs), maxPendingTextLength: current.maxPendingTextLength,
      maxRenderDelayMs: round(current.maxRenderDelayMs), maxFlushDurationMs: round(current.maxFlushDurationMs),
      longTaskCount: current.longTaskCount, longTaskObserverActive: !!observer,
    });
    turn = null;
    observer?.disconnect();
    observer = undefined;
  }

  return {
    start(sessionId: string | null): void {
      if (turn) finish('stream_restarted');
      if (!options.enabled()) return;
      const current: StreamingPerformanceTurn = {
        sequence: ++sequence, sessionId, startedAt: clock.now(), deltaCount: 0, textLength: 0, flushCount: 0,
        maxGapMs: 0, maxPendingTextLength: 0, maxRenderDelayMs: 0, maxFlushDurationMs: 0, longTaskCount: 0,
        lastDeltaAt: null, lastFlushAt: null, windowDeltaCount: 0, windowTextLength: 0, windowMaxGapMs: 0,
      };
      turn = current;
      try {
        observer = createObserver(entries => {
          if (turn === current) recordLongTasks(current, entries, clock.now());
        });
        observer?.observe({ entryTypes: ['longtask'] });
      } catch (error) {
        observer?.disconnect();
        observer = undefined;
        // 诊断装配失败仍保留原因，避免统计故障中断聊天输出。
        options.log('long-task-observer-failed', { sessionId, error: String(error) });
      }
    },
    finish,
    sequence: () => turn?.sequence ?? null,
    recordDelta(textLength: number): void {
      if (!turn || textLength <= 0) return;
      const now = clock.now();
      const gap = turn.lastDeltaAt === null ? 0 : now - turn.lastDeltaAt;
      turn.lastDeltaAt = now;
      turn.deltaCount += 1;
      turn.textLength += textLength;
      turn.maxGapMs = Math.max(turn.maxGapMs, gap);
      turn.maxPendingTextLength = Math.max(turn.maxPendingTextLength, options.pendingTextLength());
      turn.windowDeltaCount += 1;
      turn.windowTextLength += textLength;
      turn.windowMaxGapMs = Math.max(turn.windowMaxGapMs, gap);
      windowTimer ??= setTimeout(flushWindow, 1000);
    },
    recordRenderDelay(delayMs: number): void {
      if (turn) turn.maxRenderDelayMs = Math.max(turn.maxRenderDelayMs, delayMs);
    },
    recordFlush(durationMs: number): number {
      if (!turn) return 0;
      turn.lastFlushAt = clock.now();
      turn.maxFlushDurationMs = Math.max(turn.maxFlushDurationMs, durationMs);
      return ++turn.flushCount;
    },
  };
}
