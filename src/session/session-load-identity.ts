import type { ActiveSessionLoadState } from '../types';

/** 读取错误按加载请求归属，不按仍在显示的旧会话归属；只接受约定的恢复子请求。 */
export function matchesSessionLoad(
  active: ActiveSessionLoadState | null,
  incoming: { sessionId?: unknown; loadRequestId?: unknown },
): boolean {
  if (!active?.loadRequestId || active.sessionId !== incoming.sessionId) return false;
  return [active.loadRequestId, `${active.loadRequestId}:focus-recovery`, `${active.loadRequestId}:authoritative-recovery`]
    .includes(String(incoming.loadRequestId || ''));
}
