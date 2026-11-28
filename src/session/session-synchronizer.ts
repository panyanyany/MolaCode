import type { SessionEvent } from '../types';

export type SessionSyncStatus = 'synced' | 'syncing' | 'retry';

export interface SessionSyncResult {
  apply: SessionEvent[];
  ignored: boolean;
  replayAfter?: number;
  status: SessionSyncStatus;
}

interface SessionSyncState {
  lastAppliedSeq: number;
  pending: Map<number, SessionEvent>;
  status: SessionSyncStatus;
  awaitingSnapshot: boolean;
  hasBaseline: boolean;
}

export type SessionSyncCheckpoint = {
  sessionId: string;
  lastAppliedSeq: number;
  pending: SessionEvent[];
  status: SessionSyncStatus;
  awaitingSnapshot?: boolean;
  hasBaseline?: boolean;
}[];

/** 每个会话独立维护连续序号，禁止乱序事件直接改写 UI 投影。 */
export class SessionSynchronizer {
  private readonly states = new Map<string, SessionSyncState>();

  /** 诊断只读取同步器本人的状态；不从缓存猜测已确认序号。 */
  captureCheckpoint(): SessionSyncCheckpoint {
    return structuredClone([...this.states].map(([sessionId, state]) => ({ sessionId,
      lastAppliedSeq: state.lastAppliedSeq, pending: [...state.pending.values()], status: state.status, awaitingSnapshot: state.awaitingSnapshot, hasBaseline: state.hasBaseline })));
  }

  /** 隔离回放在处理任何事件前恢复录制初态，先完整校验再替换。 */
  restoreCheckpoint(input: SessionSyncCheckpoint): void {
    if (!Array.isArray(input)) throw new Error('invalid synchronization checkpoint');
    const states = new Map<string, SessionSyncState>();
    for (const row of structuredClone(input)) {
      if (!row || typeof row.sessionId !== 'string' || !row.sessionId || states.has(row.sessionId)
        || !Number.isInteger(row.lastAppliedSeq) || row.lastAppliedSeq < 0
        || (row.hasBaseline !== undefined && typeof row.hasBaseline !== 'boolean')
        || (row.awaitingSnapshot !== undefined && typeof row.awaitingSnapshot !== 'boolean')
        || !['synced', 'syncing', 'retry'].includes(row.status) || !Array.isArray(row.pending)) throw new Error('invalid synchronization checkpoint');
      const pending = new Map<number, SessionEvent>();
      for (const event of row.pending) {
        if (event?.sessionId !== row.sessionId || !Number.isInteger(event.sessionSeq)
          || event.sessionSeq <= row.lastAppliedSeq || pending.has(event.sessionSeq)) throw new Error('invalid pending synchronization event');
        pending.set(event.sessionSeq, event);
      }
      states.set(row.sessionId, {
        lastAppliedSeq: row.lastAppliedSeq,
        status: row.status,
        pending,
        awaitingSnapshot: row.awaitingSnapshot ?? (row.status === 'retry'),
        hasBaseline: row.hasBaseline ?? (row.lastAppliedSeq > 0),
      });
    }
    this.states.clear();
    for (const [id, state] of states) this.states.set(id, state);
  }

  private stateFor(sessionId: string): SessionSyncState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = { lastAppliedSeq: 0, pending: new Map(), status: 'synced', awaitingSnapshot: false, hasBaseline: false };
      this.states.set(sessionId, state);
    }
    return state;
  }

  /** 普通快照只推进空闲基线；校正由已验证的权威快照单独完成。 */
  acceptSnapshot(sessionId: string, eventSequence: unknown): void {
    const state = this.stateFor(sessionId);
    if (typeof eventSequence === 'number' && Number.isSafeInteger(eventSequence)
      && eventSequence >= state.lastAppliedSeq && !state.awaitingSnapshot && state.pending.size === 0) {
      state.lastAppliedSeq = eventSequence;
      state.hasBaseline = true;
    }
  }

  /** 权威快照先覆盖已有序号，再沿用有序事件规则处理下载期间到达的更新。 */
  recoverFromSnapshot(sessionId: string, sequence: number): SessionSyncResult {
    const state = this.stateFor(sessionId);
    state.lastAppliedSeq = sequence;
    state.awaitingSnapshot = false;
    state.hasBaseline = true;
    for (const pendingSequence of state.pending.keys()) {
      if (pendingSequence <= sequence) state.pending.delete(pendingSequence);
    }
    return this.drain(state);
  }

  /** 冷打开时没收到任何快照/事件，序号 0 只是初始值，不能据此请求完整事件日志。 */
  receive(event: SessionEvent): SessionSyncResult {
    const state = this.stateFor(event.sessionId);
    if (event.sessionSeq <= state.lastAppliedSeq || state.pending.has(event.sessionSeq)) {
      return { apply: [], ignored: true, status: state.status };
    }
    if (state.awaitingSnapshot || (!state.hasBaseline && event.sessionSeq > 1)) {
      state.pending.set(event.sessionSeq, event);
      this.requireSnapshot(event.sessionId);
      return { apply: [], ignored: false, status: state.status };
    }
    state.pending.set(event.sessionSeq, event);
    return this.drain(state);
  }

  /** 等待快照时只保留最新事件作为水位，避免下载期间累积多份会话正文。 */
  requireSnapshot(sessionId: string): SessionSyncStatus {
    const state = this.stateFor(sessionId);
    let latest: SessionEvent | undefined;
    for (const event of state.pending.values()) {
      if (!latest || event.sessionSeq > latest.sessionSeq) latest = event;
    }
    state.pending.clear();
    if (latest) state.pending.set(latest.sessionSeq, latest);
    state.awaitingSnapshot = true;
    if (state.status !== 'retry') state.status = 'syncing';
    return state.status;
  }

  /** 请求开始和失败只改变反馈，未确认的事件仍须等待权威基线。 */
  setSnapshotRecoveryStatus(sessionId: string, status: 'syncing' | 'retry'): boolean {
    const state = this.states.get(sessionId);
    if (!state?.awaitingSnapshot || state.status === status) return false;
    state.status = status;
    return true;
  }

  needsSnapshot(sessionId: string): boolean {
    return this.states.get(sessionId)?.awaitingSnapshot === true;
  }

  private drain(state: SessionSyncState): SessionSyncResult {
    const apply: SessionEvent[] = [];
    let next = state.pending.get(state.lastAppliedSeq + 1);
    while (next) {
      state.pending.delete(next.sessionSeq);
      state.lastAppliedSeq = next.sessionSeq;
      state.hasBaseline = true;
      apply.push(next);
      next = state.pending.get(state.lastAppliedSeq + 1);
    }
    if (state.pending.size > 0) {
      state.status = 'syncing';
      return { apply, ignored: false, replayAfter: state.lastAppliedSeq, status: state.status };
    }
    state.status = 'synced';
    return { apply, ignored: false, status: state.status };
  }

  getStatus(sessionId: string): SessionSyncStatus {
    return this.states.get(sessionId)?.status ?? 'synced';
  }

  getLastAppliedSeq(sessionId: string): number {
    return this.states.get(sessionId)?.lastAppliedSeq ?? 0;
  }
}
