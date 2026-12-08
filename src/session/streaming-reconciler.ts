/**
 * 运行中流式回合的单调对账器（无 DOM 依赖）：
 * 以服务端权威的 (runtimeId, streamSeq) 游标取代旧的 resumedSessionIds 布尔去重，
 * 保证 HTTP 快照、WS resume_generating 与实时增量幂等单调合并，不再相互丢弃或重复拼接。
 */

export interface StreamingCursor {
  runtimeId: string | null;
  streamSeq: number;
  /** 是否已建立从回合起点到当前 streamSeq 的完整前缀基线；为 false 时允许在途恢复载荷补齐缺失前缀。 */
  hasCompletePrefix?: boolean;
  /** Codex / Relay 本地已通过 codex_turn_boundary 切分的子回合分段起点，防止对账把已封存的 Turn 1 重复写回 Turn 2。 */
  turnSegmentStart?: number;
}

export interface StreamingRecoveryPayload {
  runtimeId?: string | null;
  streamSeq?: number | null;
  hasContent: boolean;
}

export interface StreamingRecoveryUiState {
  hasStreamingElement: boolean;
  hasRenderedContent: boolean;
}

export interface StreamingRecoveryDecision {
  action: 'apply' | 'ignore';
  reason:
    | 'no_local_cursor'
    | 'new_runtime'
    | 'newer_seq'
    | 'missing_prefix'
    | 'empty_view'
    | 'unsequenced_recovery'
    | 'stale_or_duplicate';
  previousCursor: StreamingCursor | null;
}

export interface StreamingDeltaDecision {
  action: 'apply' | 'ignore';
  reason: 'advance' | 'new_runtime' | 'unsequenced' | 'stale_delta';
}

function normalizeRuntimeId(value: unknown): string | null {
  const normalized = String(value || '').trim();
  return normalized || null;
}

function normalizeStreamSeq(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

function normalizeTurnSegmentStart(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

/** 统一的新回合判定：prev 无 runtimeId 或与新载荷 runtimeId 不同时，均视为新回合切换。 */
function isNewRuntime(prev: StreamingCursor, nextRuntimeId: string | null): boolean {
  return Boolean(nextRuntimeId && (!prev.runtimeId || nextRuntimeId !== prev.runtimeId));
}

function clonePublicCursor(cursor: StreamingCursor): StreamingCursor {
  return {
    runtimeId: cursor.runtimeId,
    streamSeq: cursor.streamSeq,
    ...(cursor.hasCompletePrefix === false ? { hasCompletePrefix: false } : {}),
    ...(cursor.turnSegmentStart ? { turnSegmentStart: cursor.turnSegmentStart } : {}),
  };
}

export class StreamingTurnReconciler {
  private readonly cursors = new Map<string, StreamingCursor>();

  getCursor(sessionId: string): StreamingCursor | null {
    const id = String(sessionId || '').trim();
    if (!id) return null;
    const cursor = this.cursors.get(id);
    return cursor ? clonePublicCursor(cursor) : null;
  }

  /** 返回当前会话已本地切分的多子回合分段起点；新 runtimeId 或无切分时返回 0。 */
  getTurnSegmentStart(sessionId: string, incomingRuntimeId?: string | null): number {
    const id = String(sessionId || '').trim();
    if (!id) return 0;
    const cursor = this.cursors.get(id);
    if (!cursor) return 0;
    if (isNewRuntime(cursor, normalizeRuntimeId(incomingRuntimeId))) return 0;
    return cursor.turnSegmentStart ?? 0;
  }

  /** 在收到 codex_turn_boundary 时记录当前子回合分段起点，供后续对账仅取当前子回合切片。 */
  markTurnBoundary(sessionId: string, runtimeId?: string | null, turnSegmentStart?: number | null): void {
    const id = String(sessionId || '').trim();
    if (!id) return;
    const nextStart = normalizeTurnSegmentStart(turnSegmentStart);
    if (nextStart <= 0) return;
    const nextRuntimeId = normalizeRuntimeId(runtimeId);
    const prev = this.cursors.get(id);
    if (!prev || isNewRuntime(prev, nextRuntimeId)) {
      this.cursors.set(id, {
        runtimeId: nextRuntimeId,
        streamSeq: prev && !isNewRuntime(prev, nextRuntimeId) ? prev.streamSeq : 0,
        hasCompletePrefix: true,
        turnSegmentStart: nextStart,
      });
      return;
    }
    this.cursors.set(id, {
      ...prev,
      runtimeId: nextRuntimeId || prev.runtimeId,
      turnSegmentStart: Math.max(prev.turnSegmentStart ?? 0, nextStart),
    });
  }

  /**
   * 判定一份运行态恢复载荷（来自 HTTP 快照 runningAssistant 或 WS resume_generating）是否应原地应用。
   * 仅决定策略，不产生副作用；真正渲染完成后由调用方调用 recordCursor 推进游标。
   */
  decideRecovery(
    sessionId: string,
    incoming: StreamingRecoveryPayload,
    uiState: StreamingRecoveryUiState,
  ): StreamingRecoveryDecision {
    const id = String(sessionId || '').trim();
    const prev = id ? this.cursors.get(id) ?? null : null;
    const incomingRuntimeId = normalizeRuntimeId(incoming.runtimeId);
    const incomingSeq = normalizeStreamSeq(incoming.streamSeq);

    if (!prev) {
      // 服务端携带显式游标（runtimeId 或 streamSeq）时立即应用；
      // 完全无游标的旧快照仅在本地无可见内容时回填，避免覆盖已有未编序的本地增量。
      if (incomingRuntimeId !== null || incomingSeq !== null) {
        return { action: 'apply', reason: 'no_local_cursor', previousCursor: null };
      }
      if ((!uiState.hasStreamingElement || !uiState.hasRenderedContent) && incoming.hasContent) {
        return { action: 'apply', reason: 'unsequenced_recovery', previousCursor: null };
      }
      return { action: 'ignore', reason: 'stale_or_duplicate', previousCursor: null };
    }
    // 新回合（runtimeId 变化或从未绑定变为已绑定）无论旧回合是否收到过 ws:done，都必须立即应用。
    if (isNewRuntime(prev, incomingRuntimeId)) {
      return { action: 'apply', reason: 'new_runtime', previousCursor: clonePublicCursor(prev) };
    }
    if (incomingSeq !== null) {
      if (incomingSeq > prev.streamSeq) {
        return { action: 'apply', reason: 'newer_seq', previousCursor: clonePublicCursor(prev) };
      }
      // 并行 focus_session + 在途 HTTP 快照竞态：若本地仅收到过跳号增量、尚未建立完整前缀基线，
      // 即使快照 streamSeq 略早于该增量，也必须允许快照补齐 1..N 缺失前缀。
      if (prev.hasCompletePrefix === false && incoming.hasContent) {
        return { action: 'apply', reason: 'missing_prefix', previousCursor: clonePublicCursor(prev) };
      }
      // 本地流式气泡缺失或仍为空加载占位，而服务端已有实际内容时必须补齐。
      if ((!uiState.hasStreamingElement || !uiState.hasRenderedContent) && incoming.hasContent) {
        return { action: 'apply', reason: 'empty_view', previousCursor: clonePublicCursor(prev) };
      }
      return { action: 'ignore', reason: 'stale_or_duplicate', previousCursor: clonePublicCursor(prev) };
    }
    // 兼容无 streamSeq 的旧服务端载荷：仅在视图空或未渲染时恢复，避免重复清空已有内容。
    if ((!uiState.hasStreamingElement || !uiState.hasRenderedContent) && incoming.hasContent) {
      return { action: 'apply', reason: 'unsequenced_recovery', previousCursor: clonePublicCursor(prev) };
    }
    return { action: 'ignore', reason: 'stale_or_duplicate', previousCursor: clonePublicCursor(prev) };
  }

  /** 判定单条实时增量帧（text_delta/tool_start/tool_end/runtime_activity）是否应应用并推进游标。 */
  decideDelta(
    sessionId: string,
    incoming: { runtimeId?: string | null; streamSeq?: number | null },
  ): StreamingDeltaDecision {
    const id = String(sessionId || '').trim();
    const incomingRuntimeId = normalizeRuntimeId(incoming.runtimeId);
    const incomingSeq = normalizeStreamSeq(incoming.streamSeq);
    if (!id || incomingSeq === null) {
      return { action: 'apply', reason: 'unsequenced' };
    }
    const prev = this.cursors.get(id);
    if (!prev) {
      // 仅从首帧（streamSeq <= 1）连续起步时才视为完整前缀；跳号首帧标记缺失前缀，等待在途快照补齐。
      this.cursors.set(id, {
        runtimeId: incomingRuntimeId,
        streamSeq: incomingSeq,
        hasCompletePrefix: incomingSeq <= 1,
        turnSegmentStart: 0,
      });
      return { action: 'apply', reason: 'advance' };
    }
    if (isNewRuntime(prev, incomingRuntimeId)) {
      this.cursors.set(id, {
        runtimeId: incomingRuntimeId,
        streamSeq: incomingSeq,
        hasCompletePrefix: incomingSeq <= 1,
        turnSegmentStart: 0,
      });
      return { action: 'apply', reason: 'new_runtime' };
    }
    if (incomingSeq <= prev.streamSeq) {
      return { action: 'ignore', reason: 'stale_delta' };
    }
    this.cursors.set(id, {
      runtimeId: incomingRuntimeId || prev.runtimeId,
      streamSeq: incomingSeq,
      hasCompletePrefix: prev.hasCompletePrefix !== false,
      turnSegmentStart: prev.turnSegmentStart ?? 0,
    });
    return { action: 'apply', reason: 'advance' };
  }

  /** 在恢复载荷应用完成后单调推进本地游标，并标记前缀基线完整。 */
  recordCursor(sessionId: string, runtimeId?: string | null, streamSeq?: number | null): void {
    const id = String(sessionId || '').trim();
    if (!id) return;
    const nextRuntimeId = normalizeRuntimeId(runtimeId);
    const nextSeq = normalizeStreamSeq(streamSeq) ?? 0;
    const prev = this.cursors.get(id);
    if (!prev || isNewRuntime(prev, nextRuntimeId)) {
      this.cursors.set(id, {
        runtimeId: nextRuntimeId,
        streamSeq: nextSeq,
        hasCompletePrefix: true,
        turnSegmentStart: 0,
      });
      return;
    }
    // 此前因跳号增量缺失前缀时，以本次恢复载荷的真实 streamSeq 对齐游标，便于后续更高帧继续追平。
    const alignedSeq = prev.hasCompletePrefix === false
      ? nextSeq
      : Math.max(prev.streamSeq, nextSeq);
    this.cursors.set(id, {
      runtimeId: nextRuntimeId || prev.runtimeId,
      streamSeq: alignedSeq,
      hasCompletePrefix: true,
      turnSegmentStart: prev.turnSegmentStart ?? 0,
    });
  }

  clear(sessionId: string): void {
    const id = String(sessionId || '').trim();
    if (!id) return;
    this.cursors.delete(id);
  }

  clearAll(): void {
    this.cursors.clear();
  }

  capture(): Array<[string, StreamingCursor]> {
    return [...this.cursors.entries()].map(([id, cursor]) => [id, clonePublicCursor(cursor)]);
  }

  /** 恢复检查点；兼容旧回放样本缺失 streamingCursors（只读忽略旧 resumedSessionIds）。 */
  restore(entries?: Array<[string, StreamingCursor]> | null): void {
    this.cursors.clear();
    if (!Array.isArray(entries)) return;
    for (const item of entries) {
      if (!Array.isArray(item) || item.length < 2) continue;
      const id = String(item[0] || '').trim();
      const raw = item[1];
      if (!id || !raw || typeof raw !== 'object') continue;
      this.cursors.set(id, {
        runtimeId: normalizeRuntimeId(raw.runtimeId),
        streamSeq: normalizeStreamSeq(raw.streamSeq) ?? 0,
        hasCompletePrefix: raw.hasCompletePrefix !== false,
        turnSegmentStart: normalizeTurnSegmentStart(raw.turnSegmentStart),
      });
    }
  }
}
