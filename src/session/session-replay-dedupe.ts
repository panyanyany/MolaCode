/**
 * 会话有序事件重放请求去重器：
 * - 同一会话在短窗口内若已发出覆盖更早起点的 `replay_session_events(afterSeq <= nextAfterSeq)`，
 *   后续重放包逐条到达产生递增 `replayAfter` 时不再重复触发新的全量重放，避免重放风暴；
 * - 若被抑制期间旧重放已结束且出现新缺口，则在剩余窗口到期后自动触发一次延迟补发回调，
 *   避免会话停留在 `syncing`；同时防御系统时钟回拨（`elapsed < 0` 视为窗口失效）。
 */
export class SessionReplayDeduplicator {
  private readonly inFlight = new Map<string, {
    afterSeq: number;
    sentAt: number;
    deferredAfterSeq?: number;
    deferredTimer?: ReturnType<typeof setTimeout>;
  }>();

  constructor(private readonly windowMs = 2000) {}

  /**
   * 返回 true 表示应立即发送本次重放请求；返回 false 表示已被在途重放覆盖，应跳过。
   * 传入 `onDeferred` 时，被抑制的缺口会在窗口剩余时间到期后自动回调一次以兜底补发。
   */
  shouldSend(
    sessionId: string,
    afterSeq: number,
    now = Date.now(),
    onDeferred?: (deferredAfterSeq: number) => void,
  ): boolean {
    const prev = this.inFlight.get(sessionId);
    const elapsed = prev ? now - prev.sentAt : -1;
    if (prev && elapsed >= 0 && elapsed < this.windowMs && prev.afterSeq <= afterSeq) {
      if (onDeferred) {
        prev.deferredAfterSeq = afterSeq;
        if (!prev.deferredTimer) {
          const delayMs = Math.max(1, this.windowMs - elapsed);
          prev.deferredTimer = setTimeout(() => {
            const current = this.inFlight.get(sessionId);
            if (!current || current !== prev) return;
            const targetSeq = current.deferredAfterSeq;
            this.inFlight.delete(sessionId);
            if (targetSeq !== undefined) onDeferred(targetSeq);
          }, delayMs);
        }
      }
      return false;
    }
    if (prev?.deferredTimer) clearTimeout(prev.deferredTimer);
    this.inFlight.set(sessionId, { afterSeq, sentAt: now });
    return true;
  }

  /** 缺口已补齐、纠偏或基线被快照重置时，清除该会话的在途记录并取消延迟补发。 */
  clear(sessionId: string): void {
    const prev = this.inFlight.get(sessionId);
    if (prev?.deferredTimer) clearTimeout(prev.deferredTimer);
    this.inFlight.delete(sessionId);
  }

  /** 断连、切换凭据或恢复检查点时清空所有在途记录并取消所有延迟补发。 */
  clearAll(): void {
    for (const entry of this.inFlight.values()) {
      if (entry.deferredTimer) clearTimeout(entry.deferredTimer);
    }
    this.inFlight.clear();
  }
}
