import { replyIso } from '../session/reply-time';
import { canSteerAgent, type QueuedFollowUpSummary, type SteerDisposition } from '../shared/followup-queue';
import type { WsSessionInfoMessage } from '../types';
import type { SkillBinding } from '../shared/skill-menu';
import { sessionState, composeState } from '../state';
import { updateCachedSession } from '../session/cache';
import { logCodexSteeringDebug } from './session-debug';
import { upsertQueuedItemOptimistic } from './followup-queue-bar';
import type { ChatMessage } from './chat/types';
import { removeUserMessageByClientId, updateUserMessageByClientId, type appendUserMessage } from './chat/message-element';
import { countRenderedMessages, getLastRenderedMessageIdentity } from './chat/dom';
import { recordTraffic } from '../diagnostics/session-recorder';

interface SteeringSnapshot {
  messages: ChatMessage[];
  updated?: string;
  isRunning?: boolean;
  complete?: boolean;
}

export interface PendingSteerRecord {
  sessionId: string;
  clientMessageId: string;
  text: string;
  attachments: any[];
  skillBindings?: SkillBinding[];
  optimisticInChat: boolean;
  status: 'sending' | 'unconfirmed' | 'failed';
  error?: string | null;
}

interface SteeringOptions {
  skillBindings?: SkillBinding[];
  attachments?: any[];
  mode?: 'auto' | 'queue';
  nextLocalId: (prefix: string) => string;
  appendUserMessage: typeof appendUserMessage;
  send: (message: {
    type: 'steer';
    text: string;
    sessionId: string;
    clientMessageId: string;
    attachments?: any[];
    mode?: 'auto' | 'queue';
    skillBindings?: SkillBinding[];
  }) => unknown;
}

export interface SettleSteeringCallbacks {
  isCurrentSession: boolean;
  canRestoreToInput: (attachments: any[]) => boolean;
  restoreDraft: (text: string, attachments: any[], bindings?: SkillBinding[]) => boolean | void;
  appendError: (message: string) => void;
  showToast?: (message: string) => void;
  removeUserBubble?: (clientMessageId: string) => boolean;
  updateUserBubble?: (clientMessageId: string, updater: (msg: ChatMessage) => ChatMessage) => boolean;
}

// 记录尚未被服务端确认（steered/queued/rejected）的在途追加或本地失败重试气泡。
const pendingSteers = new Map<string, PendingSteerRecord>();

function removeMessageFromCache(sessionId: string, clientMessageId: string): void {
  updateCachedSession(sessionId, (snapshot: SteeringSnapshot) => {
    if (!Array.isArray(snapshot.messages)) return;
    const next = snapshot.messages.filter((message) => !(message?.role === 'user' && message.clientMessageId === clientMessageId));
    if (next.length !== snapshot.messages.length) snapshot.messages = next;
  });
}

function updateMessageInCache(
  sessionId: string,
  clientMessageId: string,
  updater: (message: ChatMessage) => ChatMessage,
): void {
  updateCachedSession(sessionId, (snapshot: SteeringSnapshot) => {
    if (!Array.isArray(snapshot.messages)) return;
    snapshot.messages = snapshot.messages.map((message) => (
      message?.role === 'user' && message.clientMessageId === clientMessageId
        ? updater(message)
        : message
    ));
  });
}

export function getPendingSteerRecord(clientMessageId: string): PendingSteerRecord | undefined {
  return pendingSteers.get(clientMessageId);
}

// 重新认证后按身份查证，包括后台会话；查询包不携带正文和附件。
export function queryUnconfirmedSteers(send: (packet: unknown) => void): void {
  for (const { sessionId, clientMessageId, status } of pendingSteers.values()) {
    if (status === 'unconfirmed') send({ type: 'steer_status', sessionId, clientMessageId });
  }
}

export function clearAllPendingSteers(): void {
  pendingSteers.clear();
}

/** 统一追加/排队消息身份、时间与两阶段本地状态；普通发送不经过此入口。 */
export function sendRuntimeSteeringMessage(sessionId: string, text: string, options: SteeringOptions): string {
  const attachments = Array.isArray(options.attachments) ? options.attachments : [];
  const requestedMode: 'auto' | 'queue' = options.mode === 'queue' || attachments.length > 0 ? 'queue' : 'auto';
  const useOptimisticBubble = requestedMode !== 'queue' && canSteerAgent(sessionState.currentAgent);
  // 捕获先于本地身份与缓存变更，确保回放初态不包含尚未执行的追加。
  recordTraffic('action', { name: 'steer', sessionId, text }, { sessionId });
  const clientMessageId = options.nextLocalId('steer');
  // 先同步写入连接。未写入时不消耗草稿，也不撤下原来的失败气泡。
  const written = options.send({
    type: 'steer',
    ...(options.skillBindings?.length ? { skillBindings: options.skillBindings } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(requestedMode === 'queue' ? { mode: 'queue' } : {}),
    text,
    sessionId,
    clientMessageId,
  });
  if (written === false) return '';
  if (pendingSteers.get(clientMessageId)?.status === 'failed') removeFailedSteeringMessage(clientMessageId);
  const timestamp = replyIso();
  let beforeStreaming = false;
  let alreadyCached = false;
  logCodexSteeringDebug('ui:send', {
    sessionId,
    clientMessageId,
    textLength: text.length,
    attachmentCount: attachments.length,
    mode: requestedMode,
    agent: sessionState.currentAgent,
    isGenerating: composeState.isGenerating,
  });

  if (useOptimisticBubble) {
    updateCachedSession(sessionId, (snapshot: SteeringSnapshot) => {
      const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
      alreadyCached = messages.some((message) => message?.clientMessageId === clientMessageId);
      logCodexSteeringDebug('ui:steer-cache-check', {
        sessionId,
        clientMessageId,
        alreadyCached,
        cachedMessageCount: messages.length,
        cachedUserMessageCount: messages.filter((message) => message?.role === 'user').length,
      });
      if (alreadyCached) return;
      const userMessage: ChatMessage = {
        role: 'user',
        content: text,
        attachments,
        timestamp,
        clientMessageId,
        deliveryStatus: 'sending',
      };
      // 缓存决定插入位置，DOM 消费同一决定，禁止各自判断活动回复。
      // 错误示范：直接 push 会让后续 delta 新建空 assistant；分段重绘便只剩追加后的正文。
      const lastMessage = messages[messages.length - 1];
      beforeStreaming = lastMessage?.role === 'assistant' && lastMessage.status === 'streaming';
      if (beforeStreaming) {
        messages.splice(messages.length - 1, 0, userMessage);
      } else {
        messages.push(userMessage);
      }
      snapshot.messages = messages;
      snapshot.updated = timestamp;
      snapshot.isRunning = true;
      snapshot.complete = false;
      logCodexSteeringDebug('ui:steer-cache-upsert', {
        sessionId,
        clientMessageId,
        cachedMessageCount: messages.length,
        cachedUserMessageCount: messages.filter((message) => message?.role === 'user').length,
      });
    });
    // 重复本地身份不重复投影 DOM；服务端仍按原协议接收命令。
    if (!alreadyCached) {
      options.appendUserMessage(
        text,
        attachments,
        { role: 'user', clientMessageId, timestamp, deliveryStatus: 'sending' },
        { beforeStreaming },
      );
    }
    logCodexSteeringDebug('ui:user-message-appended', {
      sessionId,
      clientMessageId,
      currentSessionRunning: !!sessionState.currentSessionRunning,
      isGenerating: !!composeState.isGenerating,
      domMessageCount: countRenderedMessages(),
      domAssistantCount: document.querySelectorAll('#messages .msg.assistant').length,
      lastDomIdentity: getLastRenderedMessageIdentity(),
    });
    const cachedAfterSteer = sessionState.sessionCache.get(sessionId) as { snapshot?: SteeringSnapshot; version?: string } | undefined;
    const cachedAfterSteerMessages = Array.isArray(cachedAfterSteer?.snapshot?.messages)
      ? cachedAfterSteer.snapshot.messages
      : [];
    logCodexSteeringDebug('ui:steer-cache-after-upsert', {
      sessionId,
      clientMessageId,
      cacheEntryPresent: !!cachedAfterSteer,
      cachedMessageCount: cachedAfterSteerMessages.length,
      cachedUserMessageCount: cachedAfterSteerMessages.filter((message) => message?.role === 'user').length,
      cachedContainsClientMessage: cachedAfterSteerMessages.some((message) => message?.clientMessageId === clientMessageId),
      cachedUpdated: cachedAfterSteer?.snapshot?.updated || cachedAfterSteer?.version || null,
    });
  }

  pendingSteers.set(clientMessageId, {
    sessionId,
    clientMessageId,
    text,
    attachments,
    ...(options.skillBindings?.length ? { skillBindings: options.skillBindings } : {}),
    optimisticInChat: useOptimisticBubble,
    status: 'sending',
  });

  return clientMessageId;
}

/** 回执和权威历史使用相同的确认路径，清除缓存与当前虚拟行的临时标记。 */
function confirmDelivery(sessionId: string, id: string, update?: SettleSteeringCallbacks['updateUserBubble']) {
  const clear = (message: ChatMessage) => {
    if (!message.deliveryStatus) return message;
    const next = { ...message };
    delete next.deliveryStatus;
    delete next.deliveryError;
    return next;
  };
  updateMessageInCache(sessionId, id, clear);
  update?.(id, clear);
}

/** 消费服务端 steer_result，精确完成 sending -> steered / queued / rejected|failed 状态迁移。 */
export function settleSteeringResult(
  msg: {
    sessionId?: string;
    clientMessageId?: string;
    accepted?: boolean;
    disposition?: SteerDisposition;
    errorKind?: string;
    retryClientMessageId?: string;
    queuedItem?: QueuedFollowUpSummary;
    text?: string;
    message?: string;
  },
  callbacks: SettleSteeringCallbacks,
): { disposition: SteerDisposition; restored: boolean } {
  const clientMessageId = String(msg?.clientMessageId || '').trim();
  const pending = clientMessageId ? pendingSteers.get(clientMessageId) : undefined;
  const sessionId = String(msg?.sessionId || pending?.sessionId || '').trim();
  if (pending && pending.sessionId !== sessionId) return { disposition: 'rejected', restored: false };
  const disposition: SteerDisposition = msg?.disposition
    ?? (msg?.accepted ? 'steered' : 'rejected');
  const removeBubble = callbacks.removeUserBubble ?? removeUserMessageByClientId;
  const updateBubble = callbacks.updateUserBubble ?? updateUserMessageByClientId;

  if (disposition === 'steered') {
    if (clientMessageId) pendingSteers.delete(clientMessageId);
    if (sessionId && clientMessageId) {
      confirmDelivery(sessionId, clientMessageId, callbacks.isCurrentSession ? updateBubble : undefined);
    }
    return { disposition: 'steered', restored: false };
  }

  if (disposition === 'queued') {
    const wasOptimistic = !!pending?.optimisticInChat;
    if (clientMessageId) pendingSteers.delete(clientMessageId);
    if (wasOptimistic && sessionId && clientMessageId) {
      removeMessageFromCache(sessionId, clientMessageId);
      if (callbacks.isCurrentSession) removeBubble(clientMessageId);
    }
    if (sessionId && msg?.queuedItem) {
      upsertQueuedItemOptimistic(sessionId, msg.queuedItem);
    }
    if (wasOptimistic && callbacks.isCurrentSession) {
      callbacks.showToast?.('当前回合暂不可实时追加，已自动排入待发送队列');
    }
    return { disposition: 'queued', restored: false };
  }

  // 已确认或已由快照收敛的身份，迟到拒绝不能删除权威消息或恢复草稿。
  if (clientMessageId && !pending) return { disposition, restored: false };
  // rejected：绝不让未送达消息留在历史中。草稿为空时回填编辑；草稿已有新内容时转为本地可重试失败气泡或明确提示。
  const errorText = msg?.message || '运行中追加消息失败';
  const draftText = typeof msg?.text === 'string' && msg.text ? msg.text : (pending?.text || '');
  const draftAttachments = pending?.attachments || [];
  let restored = false;
  if (callbacks.isCurrentSession && (draftText || draftAttachments.length > 0) && callbacks.canRestoreToInput(draftAttachments)) {
    const restoreResult = callbacks.restoreDraft(draftText, draftAttachments, pending?.skillBindings);
    restored = restoreResult !== false;
  }
  if (callbacks.isCurrentSession && errorText) {
    if (!restored && !pending?.optimisticInChat && (draftText || draftAttachments.length > 0)) {
      const summary = draftText
        ? draftText.replace(/\s+/g, ' ').slice(0, 60)
        : `（${draftAttachments.length} 个附件）`;
      callbacks.appendError(`${errorText}（消息未入队，请手动重发：${summary}）`);
    } else {
      callbacks.appendError(errorText);
    }
  }
  if (restored || !pending?.optimisticInChat) {
    if (clientMessageId) pendingSteers.delete(clientMessageId);
    if (sessionId && clientMessageId) {
      removeMessageFromCache(sessionId, clientMessageId);
      if (callbacks.isCurrentSession) removeBubble(clientMessageId);
    }
  } else if (clientMessageId) {
    // 身份冲突需与原回执及历史脱钩，其余明确拒绝仍复用原身份。
    const retryId = msg.errorKind === 'identity_conflict' && msg.retryClientMessageId
      ? msg.retryClientMessageId : clientMessageId;
    if (retryId !== clientMessageId) {
      pendingSteers.delete(clientMessageId);
      pending.clientMessageId = retryId;
      pendingSteers.set(retryId, pending);
    }
    pending.status = 'failed';
    pending.error = errorText;
    const markFailed = (message: ChatMessage): ChatMessage => ({
      ...message,
      clientMessageId: retryId,
      deliveryStatus: 'failed',
      deliveryError: errorText,
    });
    updateMessageInCache(sessionId, clientMessageId, markFailed);
    if (callbacks.isCurrentSession) updateBubble(clientMessageId, markFailed);
  }
  return { disposition: 'rejected', restored };
}

/** 连接断开时把仍处于 sending 的本地气泡显式标为未确认送达，并保留非乐观排队记录待重连对账。 */
export function markPendingSteersUnconfirmedOnDisconnect(
  currentSessionId: string | null | undefined,
  updateBubble: (clientMessageId: string, updater: (msg: ChatMessage) => ChatMessage) => boolean = updateUserMessageByClientId,
): number {
  let unconfirmedQueueCount = 0;
  // 断线无法证明投递失败，未核实之前不提供重试。
  const markUnknown = (message: ChatMessage): ChatMessage => ({
    ...message, deliveryStatus: 'unconfirmed',
  });
  for (const [id, record] of pendingSteers.entries()) {
    if (record.status !== 'sending') continue;
    record.status = 'unconfirmed';
    if (!record.optimisticInChat) {
      unconfirmedQueueCount += 1;
      continue;
    }
    updateMessageInCache(record.sessionId, id, markUnknown);
    if (record.sessionId === currentSessionId) updateBubble(id, markUnknown);
  }
  return unconfirmedQueueCount;
}

/** 权威快照到达后对账未确认消息：忽略本地临时气泡，命中队列时同步撤除乐观气泡。 */
export function reconcilePendingSteersWithSnapshot(
  sessionId: string | null | undefined,
  snapshot: Partial<WsSessionInfoMessage>,
  callbacks?: { removeUserBubble?: (clientMessageId: string) => boolean },
): void {
  if (!sessionId) return;
  const authoritativeMessageIds = new Set<string>();
  for (const message of Array.isArray(snapshot.messages) ? snapshot.messages : []) {
    // 缓存或未确认状态带有 deliveryStatus，不能误当成服务端已落盘消息。
    if (message?.role === 'user' && message.clientMessageId && !message.deliveryStatus) {
      authoritativeMessageIds.add(message.clientMessageId);
    }
  }
  const queuedIds = new Set<string>();
  for (const item of Array.isArray(snapshot.queuedMessages) ? snapshot.queuedMessages : []) {
    if (item?.clientMessageId) queuedIds.add(item.clientMessageId);
  }
  const removeBubble = callbacks?.removeUserBubble ?? removeUserMessageByClientId;
  for (const [id, record] of pendingSteers.entries()) {
    if (record.sessionId !== sessionId) continue;
    if (authoritativeMessageIds.has(id)) {
      if (record.optimisticInChat) {
        confirmDelivery(sessionId, id, sessionState.currentSessionId === sessionId ? updateUserMessageByClientId : undefined);
      }
      pendingSteers.delete(id);
      continue;
    }
    if (queuedIds.has(id)) {
      pendingSteers.delete(id);
      if (record.optimisticInChat) {
        removeMessageFromCache(sessionId, id);
        if (sessionState.currentSessionId === sessionId) removeBubble(id);
      }
    }
  }
}

/** 删除本地失败气泡（不涉及服务端历史）。 */
export function removeFailedSteeringMessage(
  clientMessageId: string,
  removeBubble: (clientMessageId: string) => boolean = removeUserMessageByClientId,
): PendingSteerRecord | null {
  const record = pendingSteers.get(clientMessageId) ?? null;
  if (record?.status !== 'failed') return null;
  pendingSteers.delete(clientMessageId);
  removeMessageFromCache(record.sessionId, clientMessageId);
  if (record.sessionId === sessionState.currentSessionId) removeBubble(clientMessageId);
  return record;
}

// 兼容已有 Codex 调用方；各 Agent 共用消息身份、两阶段状态机和 DOM 顺序。
export const sendCodexSteeringMessage = sendRuntimeSteeringMessage;
