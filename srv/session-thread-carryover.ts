import { randomUUID } from 'node:crypto';
import type { SessionLike } from './process-runner-types';

type ResetReason = 'truncate_edit' | 'manual_rebuild' | 'manual_retry' | 'permission_mode_change' | 'context_compacted_lost_prompt';

/** 标记待续接的新上下文；唯一 ID 防止迟到的启动回调消费下一次重置的标记。 */
export function markPendingThreadCarryover(session: SessionLike, reason: ResetReason | 'context_compacted_lost_prompt_no_retry', extra = {}) {
  // 兼容无自动重放的终态名；持久化时统一为普通发送可识别的压缩续接原因。
  const supportedReason = reason === 'context_compacted_lost_prompt_no_retry' ? 'context_compacted_lost_prompt' : reason;
  session.pendingThreadCarryover = { ...extra, id: randomUUID(), reason: supportedReason, createdAt: new Date().toISOString() };
  return session.pendingThreadCarryover;
}

/** 兼容旧截断标记；未知原因不能被当成新线程续接指令。 */
export function peekPendingThreadCarryover(session: SessionLike | null) {
  const pending = session?.pendingThreadCarryover;
  return ['truncate_edit', 'manual_rebuild', 'manual_retry', 'permission_mode_change', 'context_compacted_lost_prompt'].includes(pending?.reason) ? pending : null;
}

/** 只在实际启动确认后消费，准备或启动失败时保留供下次普通发送使用。 */
export function consumePendingThreadCarryover(session: SessionLike) {
  const pending = peekPendingThreadCarryover(session);
  if (pending) delete session.pendingThreadCarryover;
  return pending;
}
