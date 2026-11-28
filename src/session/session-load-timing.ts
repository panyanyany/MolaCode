import type { SessionSyncReason } from '../types';

/** 一次前端发起的权威加载；ID 是响应匹配的唯一依据，不能只用 sessionId。 */
export type SessionLoadTiming = {
  loadRequestId: string;
  sessionId: string;
  requestedAt: number;
  reason: SessionSyncReason | null;
  chainRequestId: string;
  chainStartedAt: number;
  attempt: number;
  transport: 'http' | 'ws' | null;
  fallbackAt: number | null;
  scope?: string | null;
};

export type CompletedSessionLoadTiming = {
  sessionId: string;
  loadRequestId: string;
  reason: SessionSyncReason | null;
  requestToReceiveMs: number | null;
  receiveToApplyMs: number | null;
  requestToApplyMs: number;
  messageCount: number;
  payloadBytes: number | null;
  chainRequestId: string;
  chainElapsedMs: number;
  attempt: number;
  transport: 'http' | 'ws' | null;
  httpBeforeFallbackMs: number | null;
  wsFallbackWaitMs: number | null;
  payloadBytesKind: 'decoded_json_utf8' | null;
};

export type SessionLoadTimingTrackerOptions = {
  now?: () => number;
  /** UI 层负责输出日志；本模块只负责请求关联和耗时计算。 */
  onComplete: (timing: CompletedSessionLoadTiming) => void;
};

export type SessionLoadTimingTracker = {
  describe(sessionId: string, loadRequestId?: string): {
    chainRequestId?: string; chainStartedAt?: number; chainElapsedMs?: number; requestElapsedMs?: number; attempt?: number;
  };
  cancel(sessionId: string, loadRequestId?: string): void;
  reset(): void;
  begin(sessionId: string, reason: SessionSyncReason | null, options?: {
    continuedFromRequestId?: string;
    continuation?: 'cache_focus';
    transport?: 'http' | 'ws';
    scope?: string | null;
  }): string;
  markFallback(sessionId: string, loadRequestId: string): void;
  complete(input: {
    sessionId: string;
    loadRequestId: unknown;
    receivedAt: unknown;
    payloadBytes: unknown;
    messageCount: unknown;
    /** 轻量确认没有HTTP正文，完成时记录实际确认通道。 */
    transport?: 'http' | 'ws';
  }): void;
};

/** 限制异常路径下的等待数量；权威加载正常很快返回，超限清理最旧计时即可。 */
const MAX_PENDING_LOAD_TIMINGS = 32;

export function createSessionLoadTimingTracker(
  options: SessionLoadTimingTrackerOptions,
): SessionLoadTimingTracker {
  const now = options.now || (() => Date.now());
  const pending = new Map<string, SessionLoadTiming>();
  let sequence = 0;

  function forgetExpired(): void {
    const currentMs = now();
    for (const [loadRequestId, timing] of pending) {
      if (currentMs - timing.requestedAt <= 120_000) break;
      pending.delete(loadRequestId);
    }
  }

  return {
    /** 只暴露诊断字段，凭据 scope 始终留在内部关联表中。 */
    describe(sessionId, loadRequestId) {
      const timing = loadRequestId ? pending.get(loadRequestId) : undefined;
      return timing?.sessionId === sessionId ? { chainRequestId: timing.chainRequestId,
        chainStartedAt: timing.chainStartedAt,
        chainElapsedMs: Math.max(0, now() - timing.chainStartedAt),
        requestElapsedMs: Math.max(0, now() - timing.requestedAt), attempt: timing.attempt } : {};
    },
    /** 导航/认证取消不是连接中断；旧链不能把用户在其他会话的停留时间算作下载。 */
    cancel(sessionId, loadRequestId) {
      const chain = loadRequestId ? pending.get(loadRequestId)?.chainRequestId : undefined;
      for (const [id, timing] of pending) {
        if (timing.sessionId === sessionId && (!loadRequestId || timing.chainRequestId === chain)) pending.delete(id);
      }
    },
    reset() { pending.clear(); },
    begin(sessionId, reason, input = {}) {
      // 只续接重连或显式的缓存 focus 转 HTTP；普通刷新与导航仍独立计时。
      forgetExpired();
      // UI 遮罩可能在 WS 断开时已经清除；凭据分区内仍待完成的最后一次请求继续计时。
      const previous = reason === 'reconnect_resync' || input.continuation === 'cache_focus'
        ? (input.continuedFromRequestId ? pending.get(input.continuedFromRequestId)
          : reason === 'reconnect_resync'
            ? [...pending.values()].reverse().find(timing => timing.sessionId === sessionId && !!input.scope && timing.scope === input.scope)
            : undefined)
        : undefined;
      const continued = previous?.sessionId === sessionId && previous.scope === input.scope ? previous : undefined;
      sequence += 1;
      const loadRequestId = `load-${now()}-${sequence}`;
      pending.set(loadRequestId, {
        loadRequestId, sessionId, requestedAt: now(), reason,
        chainRequestId: continued?.chainRequestId ?? loadRequestId,
        chainStartedAt: continued?.chainStartedAt ?? now(),
        attempt: continued ? continued.attempt + 1 : 1,
        transport: input.transport ?? null, fallbackAt: null,
        scope: input.scope,
      });
      if (pending.size > MAX_PENDING_LOAD_TIMINGS) {
        const oldestRequestId = pending.keys().next().value;
        if (typeof oldestRequestId === 'string') pending.delete(oldestRequestId);
      }
      return loadRequestId;
    },
    markFallback(sessionId, loadRequestId) {
      const timing = pending.get(loadRequestId);
      if (timing?.sessionId === sessionId && timing.fallbackAt === null) timing.fallbackAt = now();
    },
    complete({
      sessionId,
      loadRequestId,
      receivedAt,
      payloadBytes,
      messageCount,
      transport,
    }) {
      if (typeof loadRequestId !== 'string') return;
      // 只识别协议明确定义的恢复子请求，不按任意前缀猜测归属。
      const baseRequestId = loadRequestId.replace(/:(?:focus|authoritative)-recovery$/, '');
      const timing = pending.get(baseRequestId);
      // 迟到、重复或服务端未回传 ID 的快照不能占用其他请求的计时。
      if (!timing || timing.sessionId !== sessionId) return;
      // 新请求已完成后，不能让此前被取消的旧加载成为下一次重连的累计起点。
      for (const [id, other] of pending) {
        if (id === baseRequestId) break;
        if (other.sessionId === sessionId && other.scope === timing.scope) pending.delete(id);
      }
      pending.delete(baseRequestId);
      for (const [id, other] of pending) if (other.chainRequestId === timing.chainRequestId) pending.delete(id);

      const finishedAt = now();
      const receiveMs = typeof receivedAt === 'number' && Number.isFinite(receivedAt)
        ? Math.max(0, receivedAt - timing.requestedAt)
        : null;
      const applyMs = typeof receivedAt === 'number' && Number.isFinite(receivedAt)
        ? Math.max(0, finishedAt - receivedAt)
        : null;
      options.onComplete({
        sessionId,
        loadRequestId,
        reason: timing.reason,
        requestToReceiveMs: receiveMs,
        receiveToApplyMs: applyMs,
        requestToApplyMs: receiveMs === null || applyMs === null
          ? finishedAt - timing.requestedAt
          : receiveMs + applyMs,
        messageCount: typeof messageCount === 'number' && Number.isFinite(messageCount) ? messageCount : 0,
        payloadBytes: typeof payloadBytes === 'number' && Number.isFinite(payloadBytes) ? payloadBytes : null,
        payloadBytesKind: typeof payloadBytes === 'number' && Number.isFinite(payloadBytes) ? 'decoded_json_utf8' : null,
        chainRequestId: timing.chainRequestId,
        chainElapsedMs: Math.max(0, finishedAt - timing.chainStartedAt),
        attempt: timing.attempt,
        transport: transport ?? (timing.fallbackAt !== null || baseRequestId !== loadRequestId ? 'ws' : timing.transport),
        httpBeforeFallbackMs: timing.fallbackAt === null ? null : Math.max(0, timing.fallbackAt - timing.requestedAt),
        wsFallbackWaitMs: timing.fallbackAt === null || typeof receivedAt !== 'number' || !Number.isFinite(receivedAt)
          ? null : Math.max(0, receivedAt - timing.fallbackAt),
      });
    },
  };
}
