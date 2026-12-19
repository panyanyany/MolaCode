import { sessionState } from '../../state';
import { logCodexSteeringDebug, logRenderPerformanceDebug, logScrollDebug } from '../session-debug';
import { captureInitialRenderScrollRestoreSnapshot } from '../chat-scroll-restore';
import { buildWelcomeMarkup } from './context';
import { getMessagesDiv, isMessageRenderComplete, isNearBottom, setMessageRenderComplete } from './dom';
import { recordCompletionScrollAfterPaint, recordCompletionScrollStage } from './completion-scroll-debug';
import { clearPreviewCode } from './markdown';
import { createMsgElement } from './message-element';
import { renderAssistantSegments } from './assistant-segments';
import { annotateTurnStartedAtMessages } from '../message-meta-bar';
import { nextRenderEpoch } from './render-epoch';
import {
  createMessageFingerprints,
  decideMessageRender,
  shouldLogSlowMessageRender,
} from './render-performance-policy';
import {
  beginProgressiveScrollFollow,
  hasUserScrollIntent,
  isAutoScrollPinned,
  logScrollLandingDebug,
  updateScrollbar,
} from './scrollbar';
import { registerVirtualMessageList } from './virtual-list-registry';
import { VirtualMessageList } from './virtual-message-list';
import type { ChatMessage, RenderMessagesOptions } from './types';

const REPEATED_RENDER_WINDOW_MS = 1000;

const recentRenderStarts = new Map<string, {
  startedAt: number;
  epoch: number;
  snapshotKey: string;
  reported: boolean;
}>();

function roundDuration(durationMs: number): number {
  return Math.round(durationMs * 100) / 100;
}

function resolveMessageFingerprints(
  messages: ChatMessage[],
  options: RenderMessagesOptions,
): { snapshotKey: string; itemFingerprints: readonly string[] } {
  // 优先复用上游（manager）已算好的指纹，避免同一次快照反复遍历巨型 tool log。
  if (typeof options.snapshotKey === 'string' && options.snapshotKey
    && Array.isArray(options.itemFingerprints) && options.itemFingerprints.length === messages.length) {
    return {
      snapshotKey: options.snapshotKey,
      itemFingerprints: options.itemFingerprints,
    };
  }
  return createMessageFingerprints(messages);
}

function recordMessageRenderStart(
  sessionId: string | null,
  epoch: number,
  snapshotKey: string,
  messageCount: number,
  options: RenderMessagesOptions,
): void {
  const now = performance.now();
  const key = sessionId || '__no_session__';
  const previous = recentRenderStarts.get(key);
  const isRepeated = previous
    && now - previous.startedAt < REPEATED_RENDER_WINDOW_MS;

  if (isRepeated && !previous.reported) {
    previous.reported = true;
    logRenderPerformanceDebug('messages-render-repeat', {
      sessionId,
      epoch,
      previousEpoch: previous.epoch,
      messageCount,
      intervalMs: roundDuration(now - previous.startedAt),
      sameSnapshot: previous.snapshotKey === snapshotKey,
      source: options.source || null,
      loadContextReason: options.loadContextReason || null,
      immediate: options.immediate === true,
      progressive: options.progressive === true,
      preserveViewport: options.preserveViewport === true,
      isGenerating: sessionState.currentSessionRunning,
    });
  }

  recentRenderStarts.set(key, {
    startedAt: now,
    epoch,
    snapshotKey,
    reported: isRepeated ? previous?.reported === true : false,
  });
}

export function buildMsgElement(m: ChatMessage): HTMLElement {
  if (m.role !== 'assistant') return createMsgElement(m.role || 'system', m.content || '', m.attachments || [], m);
  const message = {
    ...m,
    model: m.model || '',
    displayModel: m.displayModel
      || m.model
      || '',
  };
  const el = createMsgElement('assistant', '', [], message);
  if (typeof m.messageId === 'string' && m.messageId) el.dataset.assistantMessageId = m.messageId;
  if (typeof m.assistantItemId === 'string' && m.assistantItemId) el.dataset.assistantItemId = m.assistantItemId;
  const identity = String(m.clientMessageId || m.timestamp || '').trim();
  if (identity) el.dataset.messageIdentity = identity;
  renderAssistantSegments(el.querySelector('.msg-bubble'), message);
  return el;
}

const virtualMessageList = new VirtualMessageList({
  getScrollElement: getMessagesDiv,
  buildMessageElement: buildMsgElement,
  onLayoutChanged: () => {
    updateScrollbar();
  },
});
registerVirtualMessageList(virtualMessageList);

export function renderMessages(messages: ChatMessage[], options: RenderMessagesOptions = {}): void {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return;
  const sessionId = sessionState.currentSessionId || null;
  // 旧消息缺 turnStartedAt（服务端字段是后加的）：先补齐再取指纹，确保上下游与虚拟列表指纹口径一致。
  annotateTurnStartedAtMessages(messages);
  const { snapshotKey, itemFingerprints } = resolveMessageFingerprints(messages, options);

  const sameSession = messagesDiv.dataset.renderSessionId === (sessionId || '');
  const hasContent = virtualMessageList.isActive()
    ? virtualMessageList.getMessageCount() > 0
    : messagesDiv.children.length > 0;
  // 现场状态只采集一次，跳过重绘与滚动模式的判定都由同一个决策入口产出，避免规则出现两份真相。
  const readingHistory = sameSession && hasUserScrollIntent();
  const renderDecision = decideMessageRender({
    forceRender: options.forceRender === true,
    sameSession,
    sameSnapshotKey: messagesDiv.dataset.renderSnapshotKey === snapshotKey,
    hasChildren: hasContent,
    renderComplete: isMessageRenderComplete(sessionId),
    preserveViewport: options.preserveViewport === true,
    autoScrollPinned: isAutoScrollPinned(),
    hasUserScrollIntent: readingHistory,
    nearBottom: isNearBottom(messagesDiv),
  });
  if (renderDecision.skipRender) {
    recordCompletionScrollStage(sessionId, 'render-skipped', { reason: options.loadContextReason ?? null });
    logRenderPerformanceDebug('messages-render-equivalent-skip', {
      sessionId,
      messageCount: messages.length,
      source: options.source || null,
      loadContextReason: options.loadContextReason || null,
      immediate: options.immediate === true,
      progressive: options.progressive === true,
      preserveViewport: options.preserveViewport === true,
    });
    return;
  }

  const followsBottomBeforeRender = renderDecision.followBottom;
  const initialScrollMode = renderDecision.scrollMode;
  // 同会话永不销毁重建虚拟器（含 recover-missing-user 触发的 forceRender）：始终走 Keyed 增量协调，
  // 保留已测行高缓存与阅读锚点，避免重建估值高度差把视口夹断到 0。
  const reuseSession = sameSession && virtualMessageList.isActive();
  // 仅同会话重建时采集旧 DOM 的阅读锚点；跨会话切入绝不能把上一个会话的锚点/偏移套到新会话上。
  const canCaptureSameSessionAnchor = sameSession && !reuseSession && initialScrollMode === 'preserve-bottom-offset';
  const scrollRestoreAnchor = canCaptureSameSessionAnchor
    ? virtualMessageList.getScrollAnchor(messagesDiv)
    : null;
  const scrollRestoreSnapshot = canCaptureSameSessionAnchor
    ? captureInitialRenderScrollRestoreSnapshot(messagesDiv, options.preserveViewport === true)
    : null;
  if (initialScrollMode === 'follow-bottom') {
    logScrollDebug('capture-scroll-snapshot:follow-bottom', {
      sessionId,
      preserveViewport: options.preserveViewport === true,
      followsBottomBeforeRender,
      scrollTop: messagesDiv.scrollTop,
      scrollHeight: messagesDiv.scrollHeight,
      clientHeight: messagesDiv.clientHeight,
    });
  }

  const epoch = nextRenderEpoch();
  const startedAt = performance.now();
  logCodexSteeringDebug('render-start', {
    sessionId: sessionState.currentSessionId || null,
    epoch,
    messageCount: messages.length,
    reuseSession,
    messageOrder: messages.slice(-12).map((message) => ({
      role: message?.role || null,
      identity: message?.clientMessageId || message?.timestamp || null,
      contentLength: String(message?.content || '').length,
      segmentCount: Array.isArray(message?.segments) ? message.segments.length : 0,
    })),
    preserveViewport: options.preserveViewport === true,
    immediate: options.immediate === true,
  });
  recordMessageRenderStart(sessionId, epoch, snapshotKey, messages.length, options);
  clearPreviewCode();

  if (messages.length === 0) {
    virtualMessageList.reset();
    messagesDiv.innerHTML = buildWelcomeMarkup(sessionState.currentAgent);
    messagesDiv.dataset.renderSessionId = sessionId || '';
    messagesDiv.dataset.renderSnapshotKey = snapshotKey;
    messagesDiv.dataset.renderMessageCount = '0';
    messagesDiv.dataset.renderLastIdentity = '';
    setMessageRenderComplete(true);
    requestAnimationFrame(() => messagesDiv.classList.remove('messages-switching'));
    return;
  }

  if (!reuseSession) {
    messagesDiv.classList.add('messages-switching');
  }
  recordCompletionScrollStage(sessionId, 'before-rebuild', {
    epoch,
    scrollMode: initialScrollMode,
    followsBottomBeforeRender,
    reuseSession,
  }, true);

  messagesDiv.dataset.renderSessionId = sessionId || '';
  messagesDiv.dataset.renderSnapshotKey = snapshotKey;

  virtualMessageList.setMessages(sessionId, messages, {
    reuseSession,
    scrollToEnd: initialScrollMode === 'follow-bottom',
    preserveAnchor: scrollRestoreAnchor,
    preserveBottomOffset: scrollRestoreSnapshot?.bottomOffset ?? null,
    followOnAppend: initialScrollMode === 'follow-bottom',
    itemFingerprints,
  });

  messagesDiv.dataset.renderMessageCount = String(virtualMessageList.getMessageCount());
  messagesDiv.dataset.renderLastIdentity = virtualMessageList.getLastMessageIdentity();
  setMessageRenderComplete(true);

  beginProgressiveScrollFollow(epoch, initialScrollMode === 'follow-bottom', readingHistory);
  updateScrollbar();
  recordCompletionScrollStage(sessionId, 'virtual-render', {
    epoch,
    reuseSession,
    totalCount: virtualMessageList.getMessageCount(),
    mountedCount: virtualMessageList.getMountedItemCount(),
  }, true);
  recordCompletionScrollAfterPaint(sessionId, 'virtual-after-paint');
  logScrollLandingDebug(reuseSession ? 'virtual-keyed-update' : 'virtual-initial');

  const durationMs = performance.now() - startedAt;
  if (shouldLogSlowMessageRender(durationMs)) {
    logRenderPerformanceDebug('messages-render-slow', {
      sessionId: sessionState.currentSessionId || null,
      epoch,
      messageCount: messages.length,
      mountedCount: virtualMessageList.getMountedItemCount(),
      phase: reuseSession ? 'virtual-keyed' : 'virtual-initial',
      source: options.source || null,
      loadContextReason: options.loadContextReason || null,
      durationMs: roundDuration(durationMs),
    });
  }

  if (!reuseSession) {
    requestAnimationFrame(() => messagesDiv.classList.remove('messages-switching'));
  }
}

/** 供历史 prepend 兼容降级路径直接构建完整消息节点；虚拟列表激活时由 VirtualMessageList 按需挂载。 */
export function createMessageElementForRender(message: ChatMessage): HTMLElement {
  return buildMsgElement(message);
}
