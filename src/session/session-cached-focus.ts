import { waitForSessionFocus } from './session-focus-attempts';
import { beginSnapshotRequest } from './http-session-lifecycle';

type FocusOptions = {
  sessionId: string;
  loadRequestId: string;
  updated: string | null | undefined;
  eventSequence?: number;
  onCancelled(): void;
  isCurrent(): boolean;
  canSend?(): boolean;
  send(message: Record<string, unknown>): void;
  wait(input: { sessionId: string; loadRequestId: string; timeoutMs: number }): Promise<unknown>;
  log(event: string, payload: Record<string, unknown>): void;
};

/** 统一版本判断；只比较服务端确认，不以侧边栏列表替代权威正文版本。 */
export function getCachedFocusDecision(
  cached: { updated?: unknown; eventSequence?: unknown },
  value: unknown,
) {
  const focused = value as { updated?: unknown; eventSequence?: unknown; isRunning?: unknown } | null;
  const updated = focused?.updated;
  const sequenceChanged = typeof focused?.eventSequence === 'number' && typeof cached.eventSequence === 'number'
    && focused.eventSequence !== cached.eventSequence;
  const reason = typeof updated !== 'string' || !updated ? 'unknown_version'
    : updated !== cached.updated ? 'version_changed' : sequenceChanged ? 'sequence_changed'
      : focused?.isRunning === true ? 'running' : 'current_window';
  return { current: reason === 'current_window', reason, focused };
}

/** 复用权威窗口时仍绑定 viewer；未知或不同版本必须交还普通权威加载，不能仅凭侧边栏跳过同步。 */
export async function confirmCachedSessionFocus(options: FocusOptions): Promise<'current' | 'refresh' | 'cancelled'> {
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
    if (result.status === 'cancelled') return 'cancelled';
    if (result.status === 'failed') {
      options.log('session-cache:focus-retry-failed', { sessionId, loadRequestId, elapsedMs: Date.now() - startedAt });
      return 'refresh';
    }
    const { current, reason, focused } = getCachedFocusDecision(options, result.value);
    const updated = focused?.updated;
    options.log('session-cache:focus-complete', { sessionId, loadRequestId,
      elapsedMs: Date.now() - startedAt, cachedVersion: options.updated ?? null,
      focusedVersion: typeof updated === 'string' ? updated : null,
      cachedEventSequence: options.eventSequence ?? null, focusedEventSequence: focused?.eventSequence ?? null,
      reason, decision: current ? 'reuse_window' : 'refresh' });
    return current ? 'current' : 'refresh';
  } finally { request.finish(); }
}

/** 收敛确认后的归属、缓存复核与异常终态；业务入口仅决定刷新和渲染行为。 */
export async function runCachedSessionFocus(options: FocusOptions & {
  canReuse(): boolean;
  onConfirmed(): void;
  onRefresh(): void;
  onError(error: unknown): void;
}): Promise<void> {
  try {
    const result = await confirmCachedSessionFocus(options);
    // 错误示范：await 前仍有效，不代表返回后的微任务边界仍属于原会话。
    if (!options.isCurrent() || result === 'cancelled') return;
    if (result === 'current' && options.canReuse()) options.onConfirmed();
    else options.onRefresh();
  } catch (error) { options.onError(error); }
}
