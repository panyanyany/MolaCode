// HTTP 侧边栏预览客户端：批量读取轻量尾部，失败时按会话逐个降级。
import { createRecordedFetch } from '../diagnostics/recording-http';
import { waitForSessionNetworkIdle } from './session-network-priority';

export type SessionPreviewRequestOptions = {
  ids: string[];
  authToken?: string | null;
  fetchJson?: typeof fetch;
  apply: (message: Record<string, unknown>) => void;
  fallback: (sessionId: string) => void | boolean;
  /** missing/failures 不走 WebSocket fallback，但必须让调用方结束批量 pending 状态。 */
  onSkipped?: (sessionId: string, reason: 'missing' | 'error') => void;
  log?: (event: string, payload: Record<string, unknown>) => void;
};

export const PREVIEW_BATCH_SIZE = 8;

class PreviewProtocolError extends Error {}

let activePreviewBatchToken = 0;
let activePreviewAbortController: AbortController | null = null;
/** 凭据变化或回放恢复时终止旧批次，迟到预览不能写入新身份。 */
export function resetHttpSessionPreviews(): void {
  activePreviewBatchToken++;
  activePreviewAbortController?.abort(new DOMException('auth_reset', 'AbortError'));
  activePreviewAbortController = null;
}
/** 每应用几个 preview 就让出主线程一次，避免任务收尾时几十个缓存更新挤成一个长任务。 */
const PREVIEW_APPLY_CHUNK_SIZE = 4;

function roundDurationMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** 优先使用浏览器调度器；测试/旧环境回退到宏任务，保证 UI 有机会响应输入。 */
async function yieldToBrowser(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof scheduler?.yield === 'function') {
    await scheduler.yield();
    return;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/** HTTP 层只执行单批；分批、pending、WS 恢复终态统一由预览队列拥有。 */
export async function requestSessionPreviewsOverHttp(options: SessionPreviewRequestOptions): Promise<void> {
  if (options.ids.length > PREVIEW_BATCH_SIZE || options.ids.some(id => !/^[a-zA-Z0-9-]+$/.test(id))
    || new Set(options.ids).size !== options.ids.length) throw new RangeError('invalid preview batch');
  const batchToken = ++activePreviewBatchToken;
  activePreviewAbortController?.abort(new DOMException('superseded', 'AbortError'));
  const controller = new AbortController();
  activePreviewAbortController = controller;
  const isCurrent = () => batchToken === activePreviewBatchToken && !controller.signal.aborted;
  const log = options.log || (() => {});
  const pending = new Set(options.ids);
  const skip = (id: string, reason: 'missing' | 'error') => {
    if (pending.delete(id)) options.onSkipped?.(id, reason);
  };
  const skipRemaining = () => { for (const id of pending) skip(id, 'error'); };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let phase: 'transport' | 'protocol' | 'application' = 'transport';
  try {
    if (!options.ids.length || !options.authToken?.trim()) { skipRemaining(); return; }
    const queuedAt = performance.now();
    await waitForSessionNetworkIdle(controller.signal);
    if (!isCurrent()) return;
    const priorityWaitMs = roundDurationMs(performance.now() - queuedAt);
    timer = setTimeout(() => controller.abort(new DOMException('preview_timeout', 'TimeoutError')), 10000);
    const response = await createRecordedFetch(options.fetchJson || fetch)(
      `/api/sessions/previews?ids=${encodeURIComponent(options.ids.join(','))}`,
      { signal: controller.signal, headers: { Authorization: `Bearer ${options.authToken}` } });
    if (!isCurrent()) { void response.body?.cancel().catch(() => undefined); return; }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 401) {
        phase = 'application';
        options.apply({ type: 'force_logout', message: '登录状态已失效，请重新登录' });
        log('session-previews:unauthorized', { count: pending.size, status: 401 });
        skipRemaining(); return;
      }
      if (response.status < 500) {
        log('session-previews:deterministic-error', { count: pending.size, status: response.status });
        skipRemaining(); return;
      }
      throw new Error(`preview_http_${response.status}`);
    }
    const rawTextStartedAt = performance.now();
    const rawText = await response.text();
    if (!isCurrent()) return;
    clearTimeout(timer);
    const rawTextMs = performance.now() - rawTextStartedAt;
    phase = 'protocol';
    const jsonParseStartedAt = performance.now();
    const payload = validatePreviewBatch(JSON.parse(rawText), pending);
    const jsonParseMs = performance.now() - jsonParseStartedAt;
    const applyStartedAt = performance.now();
    phase = 'application';
    let appliedCount = 0, slowestApplyMs = 0, yieldCount = 0;
    let slowestPreviewSessionId: string | null = null;
    for (const preview of payload.previews) {
      if (!isCurrent()) return;
      const startedAt = performance.now();
      options.apply({ ...preview, type: 'session_info' });
      pending.delete(preview.sessionId);
      const duration = performance.now() - startedAt;
      if (duration > slowestApplyMs) { slowestApplyMs = duration; slowestPreviewSessionId = preview.sessionId; }
      appliedCount++;
      if (appliedCount % PREVIEW_APPLY_CHUNK_SIZE === 0 && appliedCount < payload.previews.length) {
        yieldCount++; await yieldToBrowser();
      }
    }
    if (!isCurrent()) return;
    payload.missing.forEach(id => skip(id, 'missing'));
    payload.failures.forEach(row => skip(row.sessionId, 'error'));
    log('session-previews:http-received', { count: payload.previews.length, appliedCount, invalidPreviewCount: 0,
      payloadBytes: new TextEncoder().encode(rawText).length, priorityWaitMs,
      rawTextMs: roundDurationMs(rawTextMs), jsonParseMs: roundDurationMs(jsonParseMs),
      applyMs: roundDurationMs(performance.now() - applyStartedAt), slowestApplyMs: roundDurationMs(slowestApplyMs),
      slowestPreviewSessionId, yieldCount });
  } catch (error) {
    if (phase === 'application') {
      // 错误示范：缓存/绘制抛错后重下载，会掩盖原始堆栈并重复执行同一坏回调。
      log('session-previews:application-error', { count: pending.size,
        message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined });
      skipRemaining(); return;
    }
    if (controller.signal.reason?.name === 'TimeoutError') {
      log('session-previews:timeout', { count: pending.size, timeoutMs: 10000 });
      skipRemaining(); return;
    }
    if (!isCurrent()) return;
    if (phase === 'protocol') {
      log('session-previews:deterministic-error', { count: pending.size,
        reason: error instanceof Error ? error.message : String(error) });
      skipRemaining(); return;
    }
    log('session-previews:http-fallback', { count: pending.size,
      message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined });
    for (const id of pending) options.fallback(id);
  } finally {
    clearTimeout(timer);
    if (activePreviewAbortController === controller) activePreviewAbortController = null;
  }
}

/** 响应必须把每个请求 ID 恰好归为一种终态，不能默默跳过或写入未请求的会话。 */
function validatePreviewBatch(value: unknown, requested: Set<string>) {
  const payload = value as { ok?: unknown; previews?: unknown; missing?: unknown; failures?: unknown } | null;
  if (!payload || payload.ok !== true || !Array.isArray(payload.previews) || !Array.isArray(payload.missing)
    || !Array.isArray(payload.failures)) throw new PreviewProtocolError('invalid_preview_payload');
  const unmatched = new Set(requested);
  const claim = (id: unknown): string => {
    if (typeof id !== 'string' || !unmatched.delete(id)) throw new PreviewProtocolError('invalid_preview_identity');
    return id;
  };
  const previews = payload.previews.map(value => {
    const row = value as Record<string, unknown> | null;
    if (!row || !Array.isArray(row.messages)) throw new PreviewProtocolError('invalid_preview_messages');
    return { ...row, sessionId: claim(row.sessionId), messages: row.messages };
  });
  const missing = payload.missing.map(claim);
  const failures = payload.failures.map(value => ({ sessionId: claim((value as Record<string, unknown> | null)?.sessionId) }));
  if (unmatched.size) throw new PreviewProtocolError('missing_preview_result');
  return { previews, missing, failures };
}
