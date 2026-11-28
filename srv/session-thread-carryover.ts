import { randomUUID } from 'node:crypto';
import type { SessionLike } from './process-runner-types';

type ResetReason = 'truncate_edit' | 'manual_rebuild' | 'manual_retry' | 'permission_mode_change';

/** 标记待续接的新上下文；唯一 ID 防止迟到的启动回调消费下一次重置的标记。 */
export function markPendingThreadCarryover(session: SessionLike, reason: ResetReason, extra = {}) {
  session.pendingThreadCarryover = { ...extra, id: randomUUID(), reason, createdAt: new Date().toISOString() };
  return session.pendingThreadCarryover;
}

/** 兼容旧截断标记；未知原因不能被当成新线程续接指令。 */
export function peekPendingThreadCarryover(session: SessionLike | null) {
  const pending = session?.pendingThreadCarryover;
  return ['truncate_edit', 'manual_rebuild', 'manual_retry', 'permission_mode_change'].includes(pending?.reason) ? pending : null;
}

/** 只在实际启动确认后消费，准备或启动失败时保留供下次普通发送使用。 */
export function consumePendingThreadCarryover(session: SessionLike) {
  const pending = peekPendingThreadCarryover(session);
  if (pending) delete session.pendingThreadCarryover;
  return pending;
}
