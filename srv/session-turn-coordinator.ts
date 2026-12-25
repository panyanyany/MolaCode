// 会话级运行协调器：维护内存态 Follow-up 待发队列，处理幂等入队、自动出队、停止/失败暂停及跨端同步。
// 按设计约定：队列不落 SQLite，服务重启后不会把重启前的旧排队消息误发到已中断的会话。

import type { QueuePausedReason, QueuedAttachmentSummary, QueuedFollowUpSummary, SessionQueueSnapshot } from '../src/shared/followup-queue';
import type { SkillBinding } from '../src/shared/skill-menu';
import { createMessageId } from './message-identity';
import { projectPublicAttachments } from './attachment-projection';
import { advanceSessionNotification } from './session-read-state';
import type { MessageSubmissionResult } from './message-submission';
import type { PlogFn, RuntimeEntryLike, SessionLike, ViewerLike, WsSendFn } from './process-runner-types';

export const MAX_FOLLOW_UP_QUEUE_SIZE = 20;

export interface QueuedFollowUpInternal {
  clientMessageId: string;
  text: string;
  attachments: any[];
  skillBindings?: SkillBinding[];
  createdAt: string;
  requesterWs?: ViewerLike | null;
}

interface SessionQueueState {
  items: QueuedFollowUpInternal[];
  pausedReason: QueuePausedReason;
}

export type EnqueueResult =
  | { ok: true; item: QueuedFollowUpSummary; deduplicated: boolean }
  | { ok: false; message: string };

export interface SessionTurnCoordinatorDeps {
  activeProcesses: Map<string, RuntimeEntryLike>;
  wsSessionMap: Map<ViewerLike, string>;
  getAuthenticatedClients: () => Iterable<ViewerLike>;
  wsSend: WsSendFn;
  isSessionClearing: (sessionId: string) => boolean;
  loadSession: (sessionId: string) => SessionLike | null;
  saveSession: (session: SessionLike) => void;
  broadcastSessionSnapshot: (session: SessionLike, entry: RuntimeEntryLike | null, overrides?: Record<string, any>, options?: { turnTerminal?: boolean }) => boolean | void;
  broadcastSessionListForSession: (sessionId: string, entry?: RuntimeEntryLike | null, options?: Record<string, any>) => void;
  submitQueuedMessage: (
    viewer: ViewerLike,
    message: Record<string, any>,
    options: Record<string, any>,
  ) => MessageSubmissionResult | void | Promise<MessageSubmissionResult | void>;
  plog?: PlogFn;
}

/** 投影公开附件摘要，复用共享字段裁剪并剥离不需要的内部时间戳。 */
function summarizeAttachments(attachments: any[]): QueuedAttachmentSummary[] {
  return projectPublicAttachments(attachments).map((item) => ({
    id: item.id,
    kind: item.kind,
    ...(item.filename !== undefined ? { filename: item.filename } : {}),
    ...(item.mime !== undefined ? { mime: item.mime } : {}),
    ...(item.size !== undefined ? { size: item.size } : {}),
  }));
}

function attachmentIdSignature(attachments: any[]): string {
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  return attachments.map((item) => String(item?.id || '')).sort().join('\0');
}

/** 生成可跨端广播的队列条摘要，剥离 requesterWs 等仅服务端内部引用。 */
export function summarizeQueuedFollowUp(item: QueuedFollowUpInternal): QueuedFollowUpSummary {
  const attachments = Array.isArray(item.attachments) ? item.attachments : [];
  return {
    clientMessageId: item.clientMessageId,
    text: item.text,
    attachmentCount: attachments.length,
    ...(attachments.length > 0 ? { attachments: summarizeAttachments(attachments) } : {}),
    createdAt: item.createdAt,
  };
}

export function createSessionTurnCoordinator(deps: SessionTurnCoordinatorDeps) {
  const queues = new Map<string, SessionQueueState>();
  const draining = new Set<string>();

  function getOrCreateState(sessionId: string): SessionQueueState {
    let state = queues.get(sessionId);
    if (!state) {
      state = { items: [], pausedReason: null };
      queues.set(sessionId, state);
    }
    return state;
  }

  function getSnapshot(sessionId: string): SessionQueueSnapshot {
    const state = queues.get(sessionId);
    if (!state || state.items.length === 0) return { items: [], pausedReason: null };
    // 读取快照时顺带释放已断开的 requesterWs 强引用，防止长会话泄漏旧连接。
    for (const entry of state.items) {
      if (entry.requesterWs && entry.requesterWs.readyState !== 1) entry.requesterWs = null;
    }
    return {
      items: state.items.map(summarizeQueuedFollowUp),
      pausedReason: state.pausedReason,
    };
  }

  function hasItem(sessionId: string, clientMessageId: string): boolean {
    if (!clientMessageId) return false;
    const state = queues.get(sessionId);
    return !!state && state.items.some((entry) => entry.clientMessageId === clientMessageId);
  }

  function broadcastQueue(sessionId: string): void {
    const snapshot = getSnapshot(sessionId);
    const packet = {
      type: 'session_queue_updated',
      sessionId,
      items: snapshot.items,
      pausedReason: snapshot.pausedReason,
    };
    const clients = deps.getAuthenticatedClients ? Array.from(deps.getAuthenticatedClients()) : [];
    for (const client of clients) {
      if (client?.readyState !== undefined && client.readyState !== 1) continue;
      deps.wsSend(client, packet);
    }
  }

  function hasPendingAutoDrain(sessionId: string): boolean {
    const state = queues.get(sessionId);
    return !!state && state.items.length > 0 && state.pausedReason === null;
  }

  function enqueue(sessionId: string, item: QueuedFollowUpInternal): EnqueueResult {
    const state = getOrCreateState(sessionId);
    const existing = state.items.find((entry) => entry.clientMessageId === item.clientMessageId);
    if (existing) {
      if (existing.text !== item.text || attachmentIdSignature(existing.attachments) !== attachmentIdSignature(item.attachments)) {
        return { ok: false, message: '此待发送消息身份已用于其他内容。' };
      }
      return { ok: true, item: summarizeQueuedFollowUp(existing), deduplicated: true };
    }
    if (state.items.length >= MAX_FOLLOW_UP_QUEUE_SIZE) {
      return { ok: false, message: `待发送队列已满（最多 ${MAX_FOLLOW_UP_QUEUE_SIZE} 条），请等待或清理后再试。` };
    }
    // 队列原本为空时清掉历史暂停原因，避免旧停止记录卡住新的正常排队消息。
    if (state.items.length === 0) state.pausedReason = null;
    state.items.push(item);
    broadcastQueue(sessionId);
    deps.plog?.('INFO', 'followup_queue_enqueued', {
      sessionId,
      clientMessageId: item.clientMessageId,
      queueLength: state.items.length,
      attachmentCount: item.attachments.length,
      pausedReason: state.pausedReason,
    });
    return { ok: true, item: summarizeQueuedFollowUp(item), deduplicated: false };
  }

  function cancelItem(sessionId: string, clientMessageId: string): QueuedFollowUpInternal | null {
    const state = queues.get(sessionId);
    if (!state) return null;
    const index = state.items.findIndex((entry) => entry.clientMessageId === clientMessageId);
    if (index < 0) return null;
    const [removed] = state.items.splice(index, 1);
    if (state.items.length === 0) {
      queues.delete(sessionId);
    }
    broadcastQueue(sessionId);
    return removed;
  }

  function clear(sessionId: string, options: { broadcast?: boolean } = {}): void {
    const hadState = queues.has(sessionId);
    queues.delete(sessionId);
    if (hadState && options.broadcast !== false) {
      broadcastQueue(sessionId);
    }
  }

  function pause(sessionId: string, reason: Exclude<QueuePausedReason, null>): boolean {
    const state = queues.get(sessionId);
    if (!state || state.items.length === 0) return false;
    state.pausedReason = reason;
    broadcastQueue(sessionId);
    deps.plog?.('INFO', 'followup_queue_paused', {
      sessionId,
      reason,
      queueLength: state.items.length,
    });
    return true;
  }

  /** 解除暂停标记；若当前空闲由调用方再触发 drainNext。 */
  function resume(sessionId: string): boolean {
    const state = queues.get(sessionId);
    if (!state || state.pausedReason === null) return false;
    state.pausedReason = null;
    broadcastQueue(sessionId);
    return true;
  }

  function pickViewer(sessionId: string, item: QueuedFollowUpInternal, preferredViewer?: ViewerLike | null): { viewer: ViewerLike; subscribe: boolean } {
    if (item.requesterWs && item.requesterWs.readyState !== 1) item.requesterWs = null;
    const candidates = [preferredViewer, item.requesterWs];
    for (const candidate of candidates) {
      if (candidate && candidate.readyState === 1 && deps.wsSessionMap.get(candidate) === sessionId) {
        return { viewer: candidate, subscribe: true };
      }
    }
    for (const [viewer, boundSessionId] of deps.wsSessionMap.entries()) {
      if (boundSessionId === sessionId && viewer?.readyState === 1) {
        return { viewer, subscribe: true };
      }
    }
    // 发起端已切走或离线时使用无订阅占位 viewer，在后台安全续跑且不抢焦点。
    return { viewer: { sessionEventAcks: new Map() }, subscribe: false };
  }

  function reportDrainRejection(sessionId: string, item: QueuedFollowUpInternal, rawReason: unknown): void {
    const reason = rawReason instanceof Error ? rawReason.message : String(rawReason || '未能启动下一轮');
    deps.plog?.('WARN', 'followup_queue_drain_rejected', {
      sessionId,
      clientMessageId: item.clientMessageId,
      reason,
    });
    // 启动被拒时把失败项放回队首并暂停，保留原文与附件供用户编辑/重试/取消。
    const state = getOrCreateState(sessionId);
    if (!state.items.some((entry) => entry.clientMessageId === item.clientMessageId)) {
      state.items.unshift(item);
    }
    state.pausedReason = 'turn_failed';
    broadcastQueue(sessionId);
    const session = deps.loadSession(sessionId);
    if (!session) return;
    session.messages = Array.isArray(session.messages) ? session.messages : [];
    const now = new Date().toISOString();
    session.messages.push({
      messageId: createMessageId(),
      role: 'system',
      content: `排队消息未能发送：${reason}`,
      timestamp: now,
    });
    session.updated = now;
    // 终态前移时因 willDrainQueue 跳过了未读推进；拒绝暂停时补推一次避免漏提醒。
    advanceSessionNotification(session);
    deps.saveSession(session);
    deps.broadcastSessionSnapshot(session, null, {}, { turnTerminal: true });
    deps.broadcastSessionListForSession(sessionId);
  }

  function drainNext(sessionId: string, options: { forceResume?: boolean; preferredViewer?: ViewerLike | null } = {}): boolean {
    const state = queues.get(sessionId);
    if (!state || state.items.length === 0) return false;
    // 先校验所有阻断条件，再解除暂停并广播，避免阻断返回 false 却已误清暂停状态。
    if (draining.has(sessionId) || deps.activeProcesses.has(sessionId) || deps.isSessionClearing(sessionId)) {
      return false;
    }
    if (options.forceResume && state.pausedReason !== null) {
      state.pausedReason = null;
      broadcastQueue(sessionId);
    }
    if (state.pausedReason !== null) return false;
    const item = state.items.shift()!;
    if (state.items.length === 0) {
      queues.delete(sessionId);
    }
    broadcastQueue(sessionId);
    draining.add(sessionId);
    const { viewer, subscribe } = pickViewer(sessionId, item, options.preferredViewer);
    const message: Record<string, any> = {
      type: 'message',
      sessionId,
      text: item.text,
      attachments: item.attachments,
      clientMessageId: item.clientMessageId,
      ...(item.skillBindings?.length ? { skillBindings: item.skillBindings } : {}),
    };
    const handleOutcome = (result: MessageSubmissionResult | void) => {
      if (result && typeof result === 'object' && result.accepted === false) {
        reportDrainRejection(sessionId, item, result.reason);
      }
    };
    try {
      const outcome = deps.submitQueuedMessage(viewer, message, {
        requireExistingSession: true,
        subscribeToSession: subscribe,
      });
      if (outcome instanceof Promise) {
        void outcome.then(handleOutcome, (error) => reportDrainRejection(sessionId, item, error)).finally(() => {
          draining.delete(sessionId);
        });
      } else {
        draining.delete(sessionId);
        handleOutcome(outcome);
      }
      return true;
    } catch (error) {
      draining.delete(sessionId);
      reportDrainRejection(sessionId, item, error);
      return false;
    }
  }

  return {
    getSnapshot,
    hasItem,
    hasPendingAutoDrain,
    enqueue,
    cancelItem,
    clear,
    pause,
    resume,
    drainNext,
    broadcastQueue,
  };
}

export type SessionTurnCoordinator = ReturnType<typeof createSessionTurnCoordinator>;
