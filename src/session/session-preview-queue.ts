import { PREVIEW_BATCH_SIZE, requestSessionPreviewsOverHttp, resetHttpSessionPreviews, type SessionPreviewRequestOptions } from './http-session-previews';

type PreviewVersion = { id: string; version: string | null };
type Options = Omit<SessionPreviewRequestOptions, 'ids' | 'fallback'> & {
  fallback: (sessionId: string, loadRequestId: string) => void | boolean;
};
type Result = { failed?: boolean; historyPending?: boolean; historyTotal?: number };
type Job = { requestId: string; version: string | null; wantedVersion: string | null;
  phase: 'queued' | 'http' | 'ws'; timer?: ReturnType<typeof setTimeout>; deadline?: number };
type Summary = { completedCount: number; failedCount: number; historyPendingCount: number; historyTotal: number };
type FallbackCheckpoint = { id: string; requestId?: string; version: string | null; wantedVersion?: string | null; remainingMs: number };

/** 一个队列拥有分批、版本及所有终态；HTTP 和 WS 都不能另建永不结束的 pending 集合。 */
export function createSessionPreviewQueue(request = requestSessionPreviewsOverHttp) {
  const completed = new Map<string, string>();
  const jobs = new Map<string, Job>();
  let generation = 0;
  let running = false;
  let latest: Options | undefined;
  let summary: Summary | null = null;

  const newJob = (version: string | null): Job => ({ requestId: `preview-${crypto.randomUUID()}`,
    version, wantedVersion: version, phase: 'queued' });
  const start = () => { if (!running && latest && [...jobs.values()].some(job => job.phase === 'queued')) void drain(generation); };

  function settle(id: string, job: Job, result: Result = {}, followLatest = true): void {
    if (jobs.get(id) !== job) return;
    clearTimeout(job.timer);
    jobs.delete(id);
    if (!result.failed && job.version) completed.set(id, job.version);
    // 请求结束前列表可能已更新；只合并到最后一个期望版本，不能等下一次列表事件补救。
    if (followLatest && job.wantedVersion !== job.version) jobs.set(id, newJob(job.wantedVersion));
    if (summary) {
      summary.completedCount++;
      if (result.failed) summary.failedCount++;
      if (result.historyPending) summary.historyPendingCount++;
      summary.historyTotal += result.historyTotal ?? 0;
      if (!jobs.size) {
        latest?.log?.('ws:session-info:preload-batch-complete', summary);
        summary = null;
      }
    }
    start();
  }

  /** WS 没有响应也必须有终态；仅结束任务，下一次列表才能重新调度。 */
  function waitForFallback(id: string, job: Job, remainingMs = 10000): void {
    job.phase = 'ws';
    job.deadline = Date.now() + remainingMs;
    job.timer = setTimeout(() => {
      if (jobs.get(id) !== job) return;
      latest?.log?.('session-previews:ws-timeout', { sessionId: id, timeoutMs: remainingMs });
      settle(id, job, { failed: true });
    }, remainingMs);
  }

  async function drain(current: number): Promise<void> {
    running = true;
    let batchCount = 0, appliedCount = 0, payloadBytes = 0, priorityWaitMs = 0;
    try {
      while (current === generation) {
        const batch = [...jobs].filter(([, job]) => job.phase === 'queued').slice(0, PREVIEW_BATCH_SIZE);
        if (!batch.length || !latest) break;
        for (const [, job] of batch) job.phase = 'http';
        const options = latest;
        const live = () => current === generation;
        const batchJobs = new Map(batch);
        const ownedJob = (id: string) => live() && jobs.get(id) === batchJobs.get(id) ? batchJobs.get(id) : undefined;
        batchCount++;
        try {
          await request({ ...options, ids: batch.map(([id]) => id),
            log(event, payload) {
              if (!live()) return;
              if (event === 'session-previews:http-received') {
                appliedCount += Number(payload.appliedCount) || 0;
                payloadBytes += Number(payload.payloadBytes) || 0;
                priorityWaitMs += Number(payload.priorityWaitMs) || 0;
              }
              options.log?.(event, payload);
            },
            apply(message) {
              if (!live()) return;
              // 错误示范：整轮 generation 没变，不代表这个会话的任务仍存在或尚未被替换。
              const job = typeof message.sessionId === 'string' ? ownedJob(message.sessionId) : undefined;
              if (message.type === 'session_info' && !job) return;
              options.apply(message);
              if (message.type === 'session_info' && typeof message.sessionId === 'string' && job) {
                settle(message.sessionId, job, { historyPending: message.historyPending === true,
                  historyTotal: typeof message.historyTotal === 'number' ? message.historyTotal : undefined });
              }
            },
            onSkipped(id, reason) {
              const job = ownedJob(id);
              if (!job) return;
              settle(id, job, { failed: true });
              options.onSkipped?.(id, reason);
            },
            fallback(id) {
              const job = ownedJob(id);
              if (!job) return;
              waitForFallback(id, job);
              if (options.fallback(id, job.requestId) === false) settle(id, job, { failed: true });
            },
          });
        } catch (error) {
          if (live()) options.log?.('session-previews:application-error', { message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined });
        } finally {
          // 错误示范：传输返回后只解除 in-flight，却留下另一份 pending，会永久阻止重试。
          if (live()) for (const [id, job] of batch) if (job.phase === 'http') settle(id, job, { failed: true });
        }
      }
    } finally {
      if (current === generation) {
        running = false;
        latest?.log?.('session-previews:complete', { batchCount, appliedCount, payloadBytes, priorityWaitMs: Math.round(priorityWaitMs) });
      }
    }
  }

  function reset(versions: [string, string][] = []): void {
    generation++;
    running = false;
    resetHttpSessionPreviews();
    for (const job of jobs.values()) clearTimeout(job.timer);
    jobs.clear(); completed.clear(); summary = null; latest = undefined;
    for (const [id, version] of versions) completed.set(id, version);
  }

  return {
    /** WS 回包在进入缓存/视图前验证任务身份；超时后重试不能被旧响应完成。 */
    receive(message: Record<string, unknown>, apply: () => void): void {
      const id = typeof message.sessionId === 'string' ? message.sessionId : '';
      const job = jobs.get(id);
      if (!job || job.phase !== 'ws' || !job.requestId || message.loadRequestId !== job.requestId) return;
      try {
        if (message.type === 'session_info') {
          apply();
          settle(id, job, { historyPending: message.historyPending === true,
            historyTotal: typeof message.historyTotal === 'number' ? message.historyTotal : undefined });
        } else if (message.type === 'error') settle(id, job, { failed: true });
      } catch (error) {
        latest?.log?.('session-previews:application-error', { sessionId: id,
          message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined });
        settle(id, job, { failed: true });
      }
    },
    needs: (id: string, version: string | null) => !jobs.has(id) && (!version || completed.get(id) !== version),
    forget(id: string) { completed.delete(id); },
    invalidate(id: string) {
      completed.delete(id);
      const job = jobs.get(id);
      if (job) settle(id, job, { failed: true }, false);
    },
    enqueue(rows: PreviewVersion[], options: Options) {
      latest = options;
      let skippedUnchangedCount = 0;
      for (const { id, version } of rows) {
        const existing = jobs.get(id);
        if (existing) {
          if (existing.wantedVersion === version) skippedUnchangedCount++;
          existing.wantedVersion = version;
          if (existing.phase === 'queued') existing.version = version;
          continue;
        }
        if (version && completed.get(id) === version) { skippedUnchangedCount++; continue; }
        summary ??= { completedCount: 0, failedCount: 0, historyPendingCount: 0, historyTotal: 0 };
        jobs.set(id, newJob(version));
      }
      options.log?.('session-previews:queue', { queuedCount: [...jobs.values()].filter(job => job.phase === 'queued').length,
        inFlightCount: [...jobs.values()].filter(job => job.phase !== 'queued').length, skippedUnchangedCount });
      start();
    },
    /** 连接中断只结束 WS 等待，独立 HTTP 与成功版本记录继续保留。 */
    disconnected() { for (const [id, job] of jobs) if (job.phase === 'ws') settle(id, job, { failed: true }); },
    retain(ids: Set<string>) {
      for (const id of completed.keys()) if (!ids.has(id)) completed.delete(id);
      for (const [id, job] of jobs) if (!ids.has(id)) settle(id, job, { failed: true }, false);
    },
    capture: () => [...completed] as [string, string][],
    checkpoint() {
      return { previewHttpPending: [...jobs.values()].some(job => job.phase !== 'ws'),
        preloadingSessionIds: [...jobs.keys()],
        activePreloadBatch: summary ? { ...summary, pending: [...jobs.keys()] } : null,
        previewFallbacks: [...jobs].filter(([, job]) => job.phase === 'ws')
          .map(([id, job]) => ({ id, requestId: job.requestId, version: job.version, wantedVersion: job.wantedVersion,
            remainingMs: Math.max(0, (job.deadline ?? Date.now()) - Date.now()) })) };
    },
    restore(versions: [string, string][], pendingIds: string[], batch: Summary | null,
      fallbacks: FallbackCheckpoint[] = [], options?: Options) {
      reset(versions);
      latest = options;
      summary = batch;
      // 有在途 HTTP 的检查点本来就声明缺口；旧检查点的未知 pending 按有界 WS 等待恢复。
      for (const id of pendingIds) {
        const saved = fallbacks.find(row => row.id === id);
        const job: Job = { requestId: saved?.requestId ?? '', version: saved?.version ?? null,
          wantedVersion: saved?.wantedVersion === undefined ? saved?.version ?? null : saved.wantedVersion, phase: 'ws' };
        jobs.set(id, job);
        waitForFallback(id, job, saved?.remainingMs ?? 10000);
      }
    },
    reset,
  };
}
