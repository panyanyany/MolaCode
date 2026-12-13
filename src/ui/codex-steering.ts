import type { SkillBinding } from '../shared/skill-menu';
import { sessionState, composeState } from '../state';
import { updateCachedSession } from '../session/cache';
import { logCodexSteeringDebug } from './session-debug';
import type { ChatMessage } from './chat/types';
import type { appendUserMessage } from './chat/message-element';
import { countRenderedMessages, getLastRenderedMessageIdentity } from './chat/dom';
import { recordTraffic } from '../diagnostics/session-recorder';

interface SteeringSnapshot {
  messages: ChatMessage[];
  updated?: string;
  isRunning?: boolean;
  complete?: boolean;
}

interface SteeringOptions {
  skillBindings?: SkillBinding[];
  nextLocalId: (prefix: string) => string;
  appendUserMessage: typeof appendUserMessage;
  send: (message: { type: 'steer'; text: string; sessionId: string; clientMessageId: string; skillBindings?: SkillBinding[] }) => void;
}

/** 统一追加消息身份、时间与插入位置；普通发送不经过此入口。 */
export function sendRuntimeSteeringMessage(sessionId: string, text: string, options: SteeringOptions): void {
  // 捕获先于本地身份与缓存变更，确保回放初态不包含尚未执行的追加。
  recordTraffic('action', { name: 'steer', sessionId, text }, { sessionId });
  const clientMessageId = options.nextLocalId('steer');
  const timestamp = new Date().toISOString();
  let beforeStreaming = false;
  let alreadyCached = false;
  logCodexSteeringDebug('ui:send', {
    sessionId,
    clientMessageId,
    textLength: text.length,
    agent: sessionState.currentAgent,
    isGenerating: composeState.isGenerating,
  });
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
    const userMessage = {
      role: 'user',
      content: text,
      attachments: [],
      timestamp,
      clientMessageId,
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
  if (!alreadyCached) options.appendUserMessage(text, [], { role: 'user', clientMessageId, timestamp }, { beforeStreaming });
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
  options.send({
    type: 'steer',
    ...(options.skillBindings?.length ? { skillBindings: options.skillBindings } : {}),
    text,
    sessionId,
    clientMessageId,
  });
}

// 兼容已有 Codex 调用方；两种 Agent 共用消息身份、缓存和 DOM 顺序。
export const sendCodexSteeringMessage = sendRuntimeSteeringMessage;
