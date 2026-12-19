import { waitForSessionFocus } from './session-focus-attempts';
import { beginSnapshotRequest } from './http-session-lifecycle';
import { matchesConfirmedSessionNotificationVersion } from './session-notification-version';

type FocusOptions = {
  sessionId: string;
  loadRequestId: string;
  updated: string | null | undefined;
  eventSequence?: number;
  notificationVersion?: number;
  /** 磁盘缓存只有在 focus 回执逐项回显正文身份时才能复用。 */
  requireExactVersionEvidence?: boolean;
  onCancelled(): void;
  isCurrent(): boolean;
  canSend?(): boolean;
  send(message: Record<string, unknown>): void;
  wait(input: { sessionId: string; loadRequestId: string; timeoutMs: number }): Promise<unknown>;
  log(event: string, payload: Record<string, unknown>): void;
};

/** 统一版本判断；只比较服务端确认，不以侧边栏列表替代权威正文版本。 */
export function getCachedFocusDecision(
  cached: { updated?: unknown; eventSequence?: unknown; notificationVersion?: unknown },
  value: unknown,
  requireExactVersionEvidence = false,
) {
  const focused = value as { updated?: unknown; eventSequence?: unknown; notificationVersion?: unknown; isRunning?: unknown } | null;
  const updated = focused?.updated;
  const sequenceChanged = typeof focused?.eventSequence === 'number' && typeof cached.eventSequence === 'number'
    && focused.eventSequence !== cached.eventSequence;
  const notificationVersionChanged = !matchesConfirmedSessionNotificationVersion(cached.notificationVersion, focused?.notificationVersion);
  const exactVersionEvidence = !requireExactVersionEvidence || (
    typeof cached.updated === 'string' && !!cached.updated
    && Number.isSafeInteger(cached.eventSequence) && Number(cached.eventSequence) >= 0
    && Number.isSafeInteger(cached.notificationVersion) && Number(cached.notificationVersion) >= 0
    && focused?.updated === cached.updated
    && focused?.eventSequence === cached.eventSequence
    && focused?.notificationVersion === cached.notificationVersion
    && focused?.isRunning === false
  );
  const reason = typeof updated !== 'string' || !updated ? 'unknown_version'
    : updated !== cached.updated ? 'version_changed' : notificationVersionChanged ? 'notification_version_changed' : sequenceChanged ? 'sequence_changed'
      : focused?.isRunning === true ? 'running' : !exactVersionEvidence ? 'incomplete_version_evidence' : 'current_window';
  return { current: reason === 'current_window', reason, focused };
}

export type CachedFocusResult =
  | { status: 'current'; eventSequence?: number }
  | { status: 'refresh' }
  | { status: 'cancelled' };

/** 复用权威窗口时仍绑定 viewer；未知或不同版本必须交还普通权威加载，不能仅凭侧边栏跳过同步。 */
export async function confirmCachedSessionFocusDetailed(options: FocusOptions): Promise<CachedFocusResult> {
  const { sessionId, loadRequestId } = options;
  const startedAt = Date.now();
  // 复用请求生命周期，导航、删除和凭据失效也必须取消轻量确认，而不是只取消 Fetch。
  const request = beginSnapshotRequest(sessionId, 5000, options.onCancelled);
  const isCurrent = () => request.isLive() && options.isCurrent();
  try {
    const result = await waitForSessionFocus({ ...options, isCurrent, timeoutMs: 1000,
      onTimeout: (timing, error) => options.log('session-cache:focus-timeout', {
        sessionId, loadRequestId, ...timing, message: error instanceof Error ? error.message : String(error),
      }),
    });
    if (result.status === 'cancelled') return { status: 'cancelled' };
    if (result.status === 'failed') {
      options.log('session-cache:focus-retry-failed', { sessionId, loadRequestId, elapsedMs: Date.now() - startedAt });
      return { status: 'refresh' };
    }
    const { current, reason, focused } = getCachedFocusDecision(options, result.value, options.requireExactVersionEvidence);
    const updated = focused?.updated;
    const confirmedEventSequence = typeof focused?.eventSequence === 'number'
      ? focused.eventSequence
      : options.eventSequence;
    options.log('session-cache:focus-complete', { sessionId, loadRequestId,
      elapsedMs: Date.now() - startedAt, cachedVersion: options.updated ?? null,
      focusedVersion: typeof updated === 'string' ? updated : null,
      cachedEventSequence: options.eventSequence ?? null, focusedEventSequence: focused?.eventSequence ?? null,
      reason,
      decision: current ? 'reuse_window' : 'refresh' });
    return current ? { status: 'current', eventSequence: confirmedEventSequence } : { status: 'refresh' };
  } finally { request.finish(); }
}

export async function confirmCachedSessionFocus(options: FocusOptions): Promise<'current' | 'refresh' | 'cancelled'> {
  const result = await confirmCachedSessionFocusDetailed(options);
  return result.status;
}

/** 收敛确认后的归属、缓存复核与异常终态；业务入口仅决定刷新和渲染行为。 */
export async function runCachedSessionFocus(options: FocusOptions & {
  canReuse(): boolean;
  onConfirmed(confirmedEventSequence?: number): void;
  onRefresh(): void;
  onError(error: unknown): void;
}): Promise<void> {
  try {
    const result = await confirmCachedSessionFocusDetailed(options);
    // 错误示范：await 前仍有效，不代表返回后的微任务边界仍属于原会话。
    if (!options.isCurrent() || result.status === 'cancelled') return;
    if (result.status === 'current' && options.canReuse()) options.onConfirmed(result.eventSequence);
    else options.onRefresh();
  } catch (error) { options.onError(error); }
}
