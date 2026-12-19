// HTTP 会话快照加载器：当前会话权威首屏不再依赖 WebSocket 大包。
import { beginSnapshotRequest, cancelSnapshotRequest, hasSnapshotRequest, resetSnapshotRequests, snapshotEtags } from './http-session-lifecycle';
import { confirmCachedSessionFocusDetailed, getCachedFocusDecision } from './session-cached-focus';
import { startSnapshotFocus } from './http-session-focus';
import { createHttpSnapshotDiagnostics, readSnapshotJson, type HttpSnapshotDiagnostics } from './http-snapshot-diagnostics';
import { createRecordedFetch } from '../diagnostics/recording-http';
import type { SnapshotApplicationResult } from './session-sync-recovery';
import type { SnapshotRequest } from './http-session-lifecycle';
import { isSessionBodyNotificationVersionStale } from './session-notification-version';

const downloads = new Map<string, { request: SnapshotRequest; token: string; id: string; rebind: () => void;
  log: (event: string, payload: Record<string, unknown>) => void }>();

/** 只复用同一凭据下尚在下载的前台请求；后台预取及已完成正文不参与。 */
export function getActiveHttpSessionDownload(sessionId: string, token: string | null): string | null {
  const download = downloads.get(sessionId);
  return token && download?.token === token && download.request.isLive() ? download.id : null;
}

export function resumeHttpSessionDownload(sessionId: string, token: string | null, rebind: boolean): string | null {
  const id = getActiveHttpSessionDownload(sessionId, token);
  const download = downloads.get(sessionId);
  if (!id || !download) return null;
  if (rebind) download.rebind();
  download.log('http-session-snapshot:reused', { sessionId, loadRequestId: id, reason: rebind ? 'reconnect_resync' : 'foreground_resync', focusRebound: rebind });
  return id;
}

export type HttpSessionSnapshotRequest = {
  sessionId: string;
  loadRequestId: string;
  reason?: string | null;
  authToken?: string | null;
};

export type HttpSessionSnapshotOptions = {
  sessionId: string;
  loadRequestId: string;
  reason?: string | null;
  authToken?: string | null;
  limit?: number;
  etag?: string | null;
  timeoutMs?: number;
  /** 默认分别为响应头 5s、正文无进展 5s、总传输 30s；旧 timeoutMs 显式传入时仍作为统一硬预算。 */
  headersTimeoutMs?: number;
  bodyIdleTimeoutMs?: number;
  totalTimeoutMs?: number;
  /** 客户端是否持有与 ETag 对应的权威表示；为假时不发 If-None-Match（避免用截断预览冒充最新）。必填。 */
  hasAuthoritativeContent: () => boolean;
  sendFocus: (message: Record<string, unknown>) => void;
  canSendFocus?: () => boolean;
  waitForFocusAck?: (input: {
    sessionId: string;
    loadRequestId: string;
    timeoutMs: number;
  }) => Promise<unknown>;
  fetchJson?: typeof fetch;
  apply: (message: Record<string, unknown>) => void | SnapshotApplicationResult;
  fallback: (message: Record<string, unknown>) => void;
  onNotChanged?: (input: { sessionId: string; loadRequestId: string; confirmation?: 'focus'; eventSequence?: number }) => void;
  /** 成功应用后才允许把响应 validator 绑定到缓存正文。 */
  onValidator?: (etag: string) => void;
  /** 导航、删除或凭据变更取消请求时，按原请求身份收尾加载 UI。 */
  onCancelled?: (input: { sessionId: string; loadRequestId: string }) => void;
  /** 应用/渲染失败只收尾并保留异常，不能误判为网络重试。 */
  onApplicationError?: (input: { sessionId: string; loadRequestId: string; error: unknown }) => void;
  onFocusFailure?: (input: { sessionId: string; loadRequestId: string }) => void;
  /** 重连绑定时的服务器版本比复用正文更新，需要在正文落地后再条件校验一次。 */
  onRevalidationRequired?: () => void;
  /** 原缓存版本仍属于当前凭据、会话与正文；不能用旧确认覆盖后来收到的更新。 */
  canReuseCachedVersion?: () => boolean;
  /** 请求归属独立于缓存内容变化，避免把缓存更新误当成导航取消。 */
  isCurrent?: () => boolean;
  cachedVersion?: { updated?: unknown; eventSequence?: unknown; notificationVersion?: unknown };
  /** 恢复的磁盘正文必须在复用回执与重新 focus 两条路径都逐项核对版本。 */
  requireExactCachedVersionEvidence?: boolean;
  log?: (event: string, payload: Record<string, unknown>) => void;
};

type SessionSnapshotMessage = {
  updated?: unknown;
  eventSequence?: unknown;
  notificationVersion?: unknown;
  sessionId?: unknown;
  loadRequestId?: unknown;
  authoritative?: unknown;
  messages: unknown[];
  historyTotal?: unknown;
  historyBuffered?: unknown;
  historyPending?: unknown;
};


/** 协议/身份错误是确定性错误；不能像网络抖动一样触发 WebSocket 大包兜底。 */
class SnapshotProtocolError extends Error {}

/**
 * 条件请求（If-None-Match）只在客户端持有权威表示时才允许携带；判不准时一律不发校验头（fail-closed）。
 * 错误示范：手里只有侧边栏 preview 的截断正文也发旧 ETag——服务端据此返回 304，
 * 客户端便永远拿不到全量正文（表现为「打开时完整、过段时间再点开变截断」）。
 */
function resolveConditionalEtag(
  sessionId: string,
  explicit: string | null | undefined,
  hasAuthoritativeContent: () => boolean,
): string | null {
  if (typeof hasAuthoritativeContent !== 'function' || !hasAuthoritativeContent()) return null;
  return explicit === undefined ? snapshotEtags.get(sessionId) || null : explicit;
}

/** 判断是否适合走 HTTP；未认证和显式后台路径仍保持旧链路。 */
export function shouldUseHttpSessionSnapshot(input: {
  authToken?: string | null;
  reason?: string | null;
}): boolean {
  return !!String(input.authToken || '').trim()
    && input.reason !== 'background_refresh';
}

/** 请求开始前取消同会话旧请求；迟到的旧 Promise 不允许再应用到 UI。 */
export function cancelHttpSessionSnapshot(sessionId: string) { cancelSnapshotRequest(sessionId); }

/** 测试与认证切换同时取消旧请求并清除 validator，迟到结果不得跨登录回写。 */
export function resetHttpSessionSnapshotCache() { resetSnapshotRequests(); downloads.clear(); }

export type HttpSessionSnapshotPrefetchOptions = {
  sessionId: string;
  authToken?: string | null;
  limit?: number;
  timeoutMs?: number;
  fetchJson?: typeof fetch;
  /** 客户端是否持有与 ETag 对应的权威表示；为假时不发 If-None-Match。必填。 */
  hasAuthoritativeContent: () => boolean;
  /** 只把结果写进会话缓存，不渲染、不切会话——预取发生在用户还在看别的会话时。 */
  applyToCache: (snapshot: Record<string, unknown>, etag?: string | null) => void;
  log?: (event: string, payload: Record<string, unknown>) => void;
};

/**
 * 预取一个「非当前会话」的权威快照写进缓存。
 * 场景：用户在 A 会话发完消息立刻切到 B，A 跑完后服务端只把内容推给 A 的 viewer，
 * 客户端 A 的缓存因此是旧的；不预取的话，用户切回 A 时先看到旧缓存、再等一次 HTTP 往返才更新。
 * 与 requestHttpSessionSnapshot 的区别：不发 focus_session、不碰活动视图与渲染，失败也不降级到 WS 大包。
 */
export function prefetchHttpSessionSnapshot(options: HttpSessionSnapshotPrefetchOptions): void {
  const sessionId = String(options.sessionId || '').trim();
  const authToken = String(options.authToken || '').trim();
  const log = options.log || (() => {});
  if (!sessionId || !authToken) return;
  // 同会话已有请求在飞（权威加载优先）时不抢，避免两份快照互相覆盖。
  if (hasSnapshotRequest(sessionId)) {
    log('http-session-prefetch:skipped', { sessionId, reason: 'request-in-flight' });
    return;
  }

  const loadRequestId = `prefetch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const request = beginSnapshotRequest(sessionId, options.timeoutMs ?? 5000);
  const { controller } = request;

  void (async () => {
    try {
      const query = new URLSearchParams({
        limit: String(options.limit || 12),
        reason: 'background_prefetch',
        loadRequestId,
      });
      const etag = resolveConditionalEtag(sessionId, undefined, options.hasAuthoritativeContent);
      const doFetch = createRecordedFetch(options.fetchJson || fetch, { sessionId });
      const response = await doFetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/snapshot?${query.toString()}`,
        {
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${authToken}`,
            ...(etag ? { 'If-None-Match': etag } : {}),
          },
        },
      );

      if (!request.isLive()) { void response.body?.cancel().catch(() => undefined); return; }
      if (response.status === 304) {
        log('http-session-prefetch:not-changed', { sessionId });
        return;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        // 预取失败不回退 WS 大包：用户切回来时仍会走正常的权威加载路径。
        log('http-session-prefetch:failed', { sessionId, status: response.status });
        return;
      }

      const payload = await response.json();
      if (!request.isLive()) return;
      const snapshot = validateSnapshot(payload, { sessionId, loadRequestId });
      const etagHeader = response.headers.get('ETag');
      options.applyToCache(snapshot as unknown as Record<string, unknown>, etagHeader);
      if (request.isLive() && etagHeader) snapshotEtags.set(sessionId, etagHeader);
      log('http-session-prefetch:applied', {
        sessionId,
        messageCount: Array.isArray(snapshot.messages) ? snapshot.messages.length : null,
      });
    } catch (error) {
      if (!request.isLive()) {
        log('http-session-prefetch:aborted', { sessionId });
        return;
      }
      log('http-session-prefetch:error', {
        sessionId,
        message: error instanceof Error ? error.message : String(error || 'unknown error'),
        stack: error instanceof Error ? error.stack : undefined,
      });
    } finally {
      request.finish();
    }
  })();
}

function abortError(error: unknown) {
  return error instanceof DOMException && error.name === 'AbortError';
}

function validateSnapshot(
  value: unknown,
  expected: { sessionId: string; loadRequestId: string },
): SessionSnapshotMessage {
  if (!value || typeof value !== 'object') {
    throw new SnapshotProtocolError('invalid_snapshot_payload');
  }
  const envelope = value as { ok?: unknown; snapshot?: SessionSnapshotMessage };
  const snapshot = envelope.snapshot;
  if (envelope.ok !== true || !snapshot || typeof snapshot !== 'object') {
    throw new SnapshotProtocolError('invalid_snapshot_envelope');
  }
  if (typeof snapshot.sessionId !== 'string' || !snapshot.sessionId) {
    throw new SnapshotProtocolError('invalid_snapshot_session_id');
  }
  if (snapshot.sessionId !== expected.sessionId) {
    throw new SnapshotProtocolError('snapshot_session_id_mismatch');
  }
  if (snapshot.loadRequestId !== expected.loadRequestId) {
    throw new SnapshotProtocolError('snapshot_request_id_mismatch');
  }
  if (snapshot.authoritative !== true || !Array.isArray(snapshot.messages)) {
    throw new SnapshotProtocolError('invalid_snapshot_messages');
  }
  return snapshot;
}

type SnapshotResponse =
  | { kind: 'changed'; snapshot: SessionSnapshotMessage; etag: string | null; status: number }
  | { kind: 'unchanged' }
  | { kind: 'error'; status: number }
  | { kind: 'fallback'; reason: string };

/** 此边界只负责传输和协议解析，不调用应用回调，防止渲染异常被误当成网络故障。 */
async function fetchSnapshot(
  options: HttpSessionSnapshotOptions, signal: AbortSignal, reason: string, etag: string | null,
  diagnostics: HttpSnapshotDiagnostics, request: SnapshotRequest,
): Promise<SnapshotResponse> {
  const query = new URLSearchParams({ limit: String(options.limit || 12), reason, loadRequestId: options.loadRequestId });
  const response = await createRecordedFetch(options.fetchJson || fetch, { sessionId: options.sessionId })(
    `/api/sessions/${encodeURIComponent(options.sessionId)}/snapshot?${query}`,
    { signal, headers: { Authorization: `Bearer ${options.authToken || ''}`, ...(etag ? { 'If-None-Match': etag } : {}) } },
  );
  signal.throwIfAborted();
  diagnostics.headers(response);
  request.headersReceived();
  const headerTiming = diagnostics.snapshot();
  options.log?.('http-session-snapshot:response-headers', {
    sessionId: options.sessionId, loadRequestId: options.loadRequestId,
    status: headerTiming.status, headersWaitMs: headerTiming.headersWaitMs,
    declaredContentLengthBytes: headerTiming.declaredContentLengthBytes,
    contentEncoding: headerTiming.contentEncoding, serverBuildMs: headerTiming.serverBuildMs,
  });
  if (response.status === 304) { diagnostics.complete(); return { kind: 'unchanged' }; }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    return response.status >= 500 ? { kind: 'fallback', reason: `http_${response.status}` } : { kind: 'error', status: response.status };
  }
  let payload: unknown;
  try { payload = await readSnapshotJson(response, signal, diagnostics, request.progress); }
  catch (error) {
    // 正文传输错误允许恢复；只有 JSON 语法错误属于确定性协议错误。
    if (signal.aborted || !(error instanceof SyntaxError)) throw error;
    throw new SnapshotProtocolError('invalid_snapshot_json');
  }
  signal.throwIfAborted();
  const snapshot = validateSnapshot(payload, options);
  diagnostics.complete();
  return { kind: 'changed', snapshot, etag: response.headers.get('ETag'), status: response.status };
}

/** 用一次 HTTP 请求换取权威快照；focus 独立确认，应用异常独立收尾。 */
export function requestHttpSessionSnapshot(options: HttpSessionSnapshotOptions): void {
  const reason = options.reason || 'session_navigation';
  const identity = { sessionId: options.sessionId, loadRequestId: options.loadRequestId };
  const commonFields = { ...identity, loadSource: reason, loadKind: reason, loadScope: 'in_session' };
  const log = options.log || (() => {});
  const request = shouldUseHttpSessionSnapshot(options)
    ? beginSnapshotRequest(options.sessionId, options.headersTimeoutMs ?? options.timeoutMs ?? 5000,
      () => application('cancel', () => options.onCancelled?.(identity)), {
        bodyIdleMs: options.bodyIdleTimeoutMs ?? options.timeoutMs ?? 5000,
        totalMs: options.totalTimeoutMs ?? options.timeoutMs ?? 30000,
      }) : undefined;
  const application = (phase: string, callback: () => void): boolean => {
    try { callback(); return true; }
    catch (error) {
      request?.cancel(new Error('application_error'));
      console.error('[http-session-snapshot] application error', { ...identity, phase }, error);
      log('http-session-snapshot:application-error', { ...identity, phase,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined });
      // 错误示范：应用失败后再次 apply 或 fallback，会隐藏原异常并重复加载同一坏视图。
      try { options.onApplicationError?.({ ...identity, error }); }
      catch (cleanupError) { console.error('[http-session-snapshot] cleanup error', identity, cleanupError); }
      return false;
    }
  };
  if (!request) {
    application('fallback', () => options.fallback({ type: 'load_session', ...commonFields, authoritative: true }));
    return;
  }
  const currentRequest = request;
  let etag: string | null;
  if (!application('conditional-etag', () => { etag = resolveConditionalEtag(options.sessionId, options.etag, options.hasAuthoritativeContent); })) return;
  let rebound = false, revalidationQueued = false;
  let appliedSnapshot: SessionSnapshotMessage | undefined;
  let focusVersion: { updated?: unknown; eventSequence?: unknown; notificationVersion?: unknown; isRunning?: unknown } | undefined;
  const revalidateIfOlder = () => {
    if (!rebound || !appliedSnapshot || !focusVersion || revalidationQueued) return;
    const newerSequence = Number(focusVersion.eventSequence) > Number(appliedSnapshot.eventSequence ?? -1);
    const newerVersion = typeof focusVersion.updated === 'string'
      && (typeof appliedSnapshot.updated !== 'string' || focusVersion.updated > appliedSnapshot.updated);
    const newerNotificationVersion = isSessionBodyNotificationVersionStale(
      appliedSnapshot.notificationVersion, focusVersion.notificationVersion,
    );
    const unknownVersion = focusVersion.updated == null && focusVersion.eventSequence == null && focusVersion.notificationVersion == null;
    if (!newerSequence && !newerVersion && !newerNotificationVersion && !unknownVersion) return;
    revalidationQueued = true;
    queueMicrotask(() => {
      if (currentRequest.controller.signal.aborted) return;
      log('http-session-snapshot:revalidate-after-reconnect', { ...identity, reason: unknownVersion ? 'unknown_focus_version' : newerNotificationVersion ? 'notification_version_changed' : 'snapshot_older_than_focus' });
      application('revalidate', () => options.onRevalidationRequired?.());
    });
  };
  const focus = startSnapshotFocus(options, request, commonFields, application, ack => {
    focusVersion = ack && typeof ack === 'object' ? ack : {};
    revalidateIfOlder();
  });
  if (!currentRequest.isLive()) return;
  const diagnostics = createHttpSnapshotDiagnostics();
  downloads.set(options.sessionId, { request, token: options.authToken || '', id: options.loadRequestId,
    rebind: () => { rebound = true; focusVersion = undefined; focus.restart(); }, log });
  log('http-session-snapshot:request-start', { ...identity, reason,
    headersTimeoutMs: options.headersTimeoutMs ?? options.timeoutMs ?? 5000,
    bodyIdleTimeoutMs: options.bodyIdleTimeoutMs ?? options.timeoutMs ?? 5000,
    totalTimeoutMs: options.totalTimeoutMs ?? options.timeoutMs ?? 30000, conditional: !!etag });

  void (async () => {
    let result: SnapshotResponse;
    let protocolError: SnapshotProtocolError | undefined;
    let networkErrorName: string | undefined;
    try { result = await fetchSnapshot(options, currentRequest.controller.signal, reason, etag, diagnostics, currentRequest); }
    catch (error) {
      if (!currentRequest.isCurrent()) {
        const cancellation = currentRequest.controller.signal.reason;
        log('http-session-snapshot:cancelled', { ...identity, cancelReason: cancellation instanceof Error ? cancellation.message : 'superseded',
          aborted: currentRequest.controller.signal.aborted, ...diagnostics.snapshot() });
        return;
      }
      if (currentRequest.controller.signal.reason === currentRequest.timeoutReason) {
        log('http-session-snapshot:timeout', { ...identity, timeoutKind: currentRequest.timeoutKind, ...diagnostics.snapshot() });
        result = { kind: 'fallback', reason: 'timeout' };
      } else if (error instanceof SnapshotProtocolError) {
        protocolError = error;
        result = { kind: 'error', status: 200 };
      } else {
        networkErrorName = error instanceof Error ? error.name : typeof error;
        result = { kind: 'fallback', reason: abortError(error) ? 'timeout' : 'network' };
      }
    }
    if (!currentRequest.isCurrent()) return;
    currentRequest.clearDeadline();
    if (result.kind === 'fallback') {
      currentRequest.cancel(new Error('fallback_started'));
      // timeout 已记录完整现场，降级行只保留关联信息；其他网络错误仍需保留失败阶段。
      const timing = diagnostics.snapshot();
      const failure = { ...identity, reason: result.reason, networkErrorName,
        ...(result.reason === 'timeout' ? { phase: timing.phase, httpElapsedMs: timing.elapsedMs } : timing) };
      log('http-session-snapshot:transport-failed', failure);
      // 错误示范：304 在传输中丢失就直接重传大正文；先用原权威版本确认是否真的变化。
      if (options.cachedVersion?.updated && options.onNotChanged && options.waitForFocusAck
        && options.isCurrent && options.canReuseCachedVersion?.() && options.hasAuthoritativeContent()) {
        try {
          // 同一请求、同一连接 generation 已有完整确认时直接复用；重连 rebind 会清除 focusVersion。
          const reusableAck = typeof focusVersion?.updated === 'string' && !!focusVersion.updated
            && typeof focusVersion.isRunning === 'boolean'
            && (typeof options.cachedVersion.eventSequence !== 'number' || typeof focusVersion.eventSequence === 'number');
          let confirmed: 'current' | 'refresh' | 'cancelled';
          let confirmedEventSequence: number | undefined;
          if (reusableAck) {
            const decision = getCachedFocusDecision(options.cachedVersion, focusVersion, options.requireExactCachedVersionEvidence);
            confirmed = decision.current ? 'current' : 'refresh';
            confirmedEventSequence = typeof focusVersion?.eventSequence === 'number'
              ? focusVersion.eventSequence
              : (typeof options.cachedVersion.eventSequence === 'number' ? options.cachedVersion.eventSequence : undefined);
            log('http-session-snapshot:focus-reused-after-failure', { ...identity, reason: decision.reason });
          } else {
            const detailed = await confirmCachedSessionFocusDetailed({ ...identity, ...options.cachedVersion,
              updated: String(options.cachedVersion.updated),
              requireExactVersionEvidence: options.requireExactCachedVersionEvidence,
              eventSequence: typeof options.cachedVersion.eventSequence === 'number' ? options.cachedVersion.eventSequence : undefined,
              notificationVersion: typeof options.cachedVersion.notificationVersion === 'number' ? options.cachedVersion.notificationVersion : undefined,
              isCurrent: options.isCurrent,
              canSend: options.canSendFocus,
              onCancelled: () => application('cancel', () => options.onCancelled?.(identity)),
              send: options.sendFocus, wait: options.waitForFocusAck, log });
            confirmed = detailed.status;
            confirmedEventSequence = detailed.status === 'current' ? detailed.eventSequence : undefined;
          }
          // 归属与缓存内容变化是两件事；失效请求不得因缓存不可复用而进入正文兜底。
          if (!options.isCurrent()) return;
          if (confirmed === 'cancelled') return;
          if (confirmed === 'current' && options.canReuseCachedVersion?.()) {
            log('http-session-snapshot:cache-confirmed-after-failure', identity);
            application('onNotChanged', () => options.onNotChanged?.({
              ...identity,
              confirmation: 'focus',
              ...(confirmedEventSequence !== undefined ? { eventSequence: confirmedEventSequence } : {}),
            }));
            return;
          }
        } catch (error) { application('fallback-focus', () => { throw error; }); return; }
      }
      if (options.isCurrent?.() === false) return;
      log('http-session-snapshot:fallback-ws', failure);
      application('fallback', () => options.fallback({ type: 'load_session', ...commonFields, authoritative: true }));
      return;
    }
    if (result.kind === 'error') {
      currentRequest.cancel(new Error('deterministic_response'));
      const status = result.status;
      const message = protocolError ? '会话快照协议错误，请刷新或联系维护者'
        : status === 401 ? '登录状态已失效，请重新登录'
          : status === 404 ? '会话不存在或已被删除' : `会话快照请求失败（${status}）`;
      log('http-session-snapshot:deterministic-error', { ...identity, ...diagnostics.snapshot(), status, ...(protocolError ? { reason: protocolError.message } : {}) });
      application('apply', () => options.apply({ type: status === 401 ? 'force_logout' : 'error', ...commonFields, message }));
      return;
    }
    if (result.kind === 'unchanged') {
      log('http-session-snapshot:not-changed', { ...identity, ...diagnostics.snapshot(), status: 304 });
      const focusedSeq = typeof focusVersion?.eventSequence === 'number' ? focusVersion.eventSequence : undefined;
      if (application('onNotChanged', () => options.onNotChanged?.({
        ...identity,
        ...(focusedSeq !== undefined ? { eventSequence: focusedSeq } : {}),
      }))) {
        focus.applied(); appliedSnapshot = { messages: [], ...options.cachedVersion }; revalidateIfOlder();
      }
      return;
    }
    const { snapshot, status } = result;
    log('http-session-snapshot:received', { ...identity, ...diagnostics.snapshot(), status, messageCount: snapshot.messages.length,
      historyTotal: Number.isFinite(snapshot.historyTotal) ? snapshot.historyTotal : null });
    const resultOfApplication: { value?: SnapshotApplicationResult } = {};
    const invoked = application('apply', () => {
      resultOfApplication.value = options.apply({ ...snapshot, type: 'session_info' }) || undefined;
    });
    const applied = resultOfApplication.value;
    if (invoked && applied?.outcome !== 'rejected') {
      // 错误示范：回调正常返回就写 ETag；即时补上的事件可能已替换缓存正文。
      if (currentRequest.isLive() && result.etag && (applied?.outcome !== 'applied' || applied.ownsRepresentation?.())) {
        const validator = result.etag;
        snapshotEtags.set(options.sessionId, validator);
        application('validator', () => options.onValidator?.(validator));
      }
      focus.applied();
      appliedSnapshot = snapshot;
      revalidateIfOlder();
    } else if (applied?.outcome === 'rejected') {
      currentRequest.cancel(new Error('snapshot_rejected'));
    }
  })().finally(() => { if (downloads.get(options.sessionId)?.request === request) downloads.delete(options.sessionId); });
}
