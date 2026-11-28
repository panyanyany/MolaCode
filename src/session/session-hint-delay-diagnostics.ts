const SAMPLE_LIMIT = 32;
const SIGNIFICANT_TIMER_DELAY_MS = 1000;
const LONG_TASK_REPORT_DELAY_MS = 150;

type LifecycleSample = { event: string; atMs: number; visibility: DocumentVisibilityState };
type LongTask = Pick<PerformanceEntry, 'startTime' | 'duration'>;

/** 只保留延迟窗口相关的长任务数和时间，不收集调用栈、页面内容或 URL。 */
export function summarizeHintDelay(
  nowMs: number,
  delayMs: number,
  lifecycle: readonly LifecycleSample[],
  tasks: readonly LongTask[],
  longTaskSupported: boolean,
  visibility: DocumentVisibilityState,
) {
  if (delayMs < SIGNIFICANT_TIMER_DELAY_MS) return null;
  const dueAtMs = nowMs - delayMs;
  const overlapping = tasks.filter(task => task.startTime < nowMs && task.startTime + task.duration > dueAtMs);
  const earlier = lifecycle.filter(sample => sample.atMs <= dueAtMs);
  const previous = earlier[earlier.length - 1];
  return {
    visibility,
    visibilityAtDue: previous?.visibility ?? null,
    lifecycle: lifecycle.filter(sample => sample.atMs > dueAtMs && sample.atMs <= nowMs)
      .map(sample => ({ event: sample.event, visibility: sample.visibility, afterDueMs: Math.round(sample.atMs - dueAtMs) })),
    longTaskSupported,
    sampledLongTaskCount: overlapping.length,
    maxLongTaskMs: overlapping.length ? Math.round(Math.max(...overlapping.map(task => task.duration))) : null,
  };
}

/** 有界、被动的页面采样；仅在启用会话诊断并首次等待同步时安装。 */
export function createSessionHintDelayDiagnostics() {
  const lifecycle: LifecycleSample[] = [{ event: 'observe', atMs: performance.now(), visibility: document.visibilityState }];
  const tasks: LongTask[] = [];
  for (const event of ['visibilitychange', 'freeze', 'resume']) {
    document.addEventListener(event, () => {
      if (lifecycle.length === SAMPLE_LIMIT) lifecycle.shift();
      lifecycle.push({ event, atMs: performance.now(), visibility: document.visibilityState });
    });
  }
  function addTasks(entries: readonly PerformanceEntry[]): void {
    for (const { startTime, duration } of entries.slice(-SAMPLE_LIMIT)) {
      if (tasks.length === SAMPLE_LIMIT) tasks.shift();
      tasks.push({ startTime, duration });
    }
  }
  let observer: PerformanceObserver | undefined;
  if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
    observer = new PerformanceObserver(list => addTasks(list.getEntries()));
    observer.observe({ type: 'longtask', buffered: true });
  }
  return (delayMs: number, report: (summary: NonNullable<ReturnType<typeof summarizeHintDelay>>) => void) => {
    if (delayMs < SIGNIFICANT_TIMER_DELAY_MS) return;
    const shownAtMs = performance.now();
    const visibility = document.visibilityState;
    function publish(): void {
      if (observer) addTasks(observer.takeRecords());
      const summary = summarizeHintDelay(shownAtMs, delayMs, lifecycle, tasks, !!observer, visibility);
      if (summary) report(summary);
    }
    // Long Tasks 提交通知可能比迟到的定时器晚一个渲染周期；采样窗口仍截止于提示出现。
    if (observer) globalThis.setTimeout(publish, LONG_TASK_REPORT_DELAY_MS);
    else publish();
  };
}
