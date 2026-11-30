import { sessionState } from '../../state';
import { logCodexSteeringDebug, logRenderPerformanceDebug, logScrollDebug } from '../session-debug';
import { captureInitialRenderScrollRestoreSnapshot, restoreInitialRenderScrollPosition } from '../chat-scroll-restore';
import { buildWelcomeMarkup } from './context';
import { AUTO_SCROLL_THRESHOLD_PX, getMessagesDiv, isMessageRenderComplete, isNearBottom, setMessageRenderComplete } from './dom';
import { DeferredMessageHydrationController } from './deferred-message-hydration';
import { isCompletionScrollTracing, recordCompletionBatchWrite, recordCompletionScrollAfterPaint, recordCompletionScrollStage } from './completion-scroll-debug';
import { clearPreviewCode } from './markdown';
import { createMsgElement } from './message-element';
import { renderAssistantSegments } from './assistant-segments';
import { annotateTurnStartedAtMessages } from '../message-meta-bar';
import { getRenderEpoch, nextRenderEpoch } from './render-epoch';
import { shouldUseImmediateMessageRender } from './message-render-policy';
import {
  createMessageRenderFingerprint,
  decideMessageRender,
  getMessageRenderBatchTuning,
  resolveProgressiveRenderScrollTarget,
  shouldLogSlowMessageRender,
} from './render-performance-policy';
import {
  beginProgressiveScrollFollow,
  isAutoScrollPinned,
  logScrollLandingDebug,
  scrollToBottom,
  updateScrollbar,
} from './scrollbar';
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

function getMessageSnapshotKey(messages: ChatMessage[]): string {
  // 唯一计算点：调用方必须复用返回值，禁止为重复日志再次遍历巨型 tool log。
  return createMessageRenderFingerprint(messages);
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
  const identity = String(m.clientMessageId || m.timestamp || '').trim();
  if (identity) el.dataset.messageIdentity = identity;
  renderAssistantSegments(el.querySelector('.msg-bubble'), message);
  return el;
}

const deferredHydration = new DeferredMessageHydrationController({
  buildFullMessageElement: buildMsgElement,
  getContainer: getMessagesDiv,
  getSessionId: () => sessionState.currentSessionId || null,
});

export function renderMessages(messages: ChatMessage[], options: RenderMessagesOptions = {}): void {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return;
  const sessionId = sessionState.currentSessionId || null;
  const snapshotKey = getMessageSnapshotKey(messages);
  // 旧消息缺 turnStartedAt（服务端字段是后加的）：按列表补齐，等待时长才不会显示成 0。
  annotateTurnStartedAtMessages(messages);
  // 现场状态只采集一次，跳过重绘与滚动模式的判定都由同一个决策入口产出，避免规则出现两份真相。
  const renderDecision = decideMessageRender({
    forceRender: options.forceRender === true,
    sameSession: messagesDiv.dataset.renderSessionId === (sessionId || ''),
    sameSnapshotKey: messagesDiv.dataset.renderSnapshotKey === snapshotKey,
    hasChildren: messagesDiv.children.length > 0,
    renderComplete: isMessageRenderComplete(),
    preserveViewport: options.preserveViewport === true,
    autoScrollPinned: isAutoScrollPinned(),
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
  // 渐进渲染可能被会话同步取消；同指纹后续快照必须知道这棵树尚未补齐。
  setMessageRenderComplete(false);
  // 保留视口只保护阅读位置，不表示放弃贴底，因此跟随意图在清空 DOM 前就已采样（见下方决策输入）。
  const followsBottomBeforeRender = renderDecision.followBottom;
  const initialScrollMode = renderDecision.scrollMode;
  // 跟随最新消息时首批直接贴底，不能沿用重建前 DOM 的距底偏移（两棵树的高度不可比）。
  const scrollRestoreSnapshot = initialScrollMode === 'preserve-bottom-offset'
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
  deferredHydration.reset();
  messagesDiv.classList.add('messages-switching');
  recordCompletionScrollStage(sessionId, 'before-rebuild', { epoch, scrollMode: initialScrollMode, followsBottomBeforeRender }, true);
  messagesDiv.innerHTML = '';
  messagesDiv.dataset.renderSessionId = sessionId || '';
  messagesDiv.dataset.renderSnapshotKey = snapshotKey;
  const { deferredCount: plannedDeferredCount, fallbackReason: deferredFallbackReason } = deferredHydration.getRenderPlan(messages);
  if (plannedDeferredCount > 0 || deferredFallbackReason) {
    // 先输出计划值；渐进批次可能跨越多帧，运行中累加值不能代表最终渲染计划。
    logRenderPerformanceDebug('messages-render-deferred', {
      sessionId,
      epoch,
      messageCount: messages.length,
      deferredCount: plannedDeferredCount,
      fullCount: messages.length - plannedDeferredCount,
      fallbackReason: deferredFallbackReason,
    });
  }
  // 错误示范：这里不要再次 getMessageSnapshotKey(messages)；
  // 巨型 tool log 会被结构化指纹重复遍历两次。
  const createMessageElement = (message: ChatMessage, index: number) => (
    deferredHydration.create(message, index, messages.length)
  );
  if (messages.length === 0) {
    messagesDiv.innerHTML = buildWelcomeMarkup(sessionState.currentAgent);
    setMessageRenderComplete(true);
    requestAnimationFrame(() => messagesDiv.classList.remove('messages-switching'));
    return;
  }
  if (shouldUseImmediateMessageRender(
    messages.length,
    options.immediate === true,
    options.progressive === true,
    options.historyPending === true,
  )) {
    const frag = document.createDocumentFragment();
    messages.forEach((message, index) => frag.appendChild(createMessageElement(message, index)));
    messagesDiv.appendChild(frag);
    setMessageRenderComplete(true);
    scrollToBottom();
    recordCompletionScrollStage(sessionId, 'immediate-render', { epoch }, true);
    recordCompletionScrollAfterPaint(sessionId, 'immediate-after-paint');
    // 首屏同步渲染落点复核：观测 content-visibility 占位高度是否把落点顶离最新消息。
    logScrollLandingDebug('initial-immediate');
    const durationMs = performance.now() - startedAt;
    if (shouldLogSlowMessageRender(durationMs)) {
      logRenderPerformanceDebug('messages-render-slow', {
        sessionId: sessionState.currentSessionId || null,
        epoch,
        messageCount: messages.length,
        phase: 'immediate',
        source: options.source || null,
        loadContextReason: options.loadContextReason || null,
        durationMs: roundDuration(durationMs),
      });
    }
    requestAnimationFrame(() => messagesDiv.classList.remove('messages-switching'));
    return;
  }

  const len = messages.length;
  const { batchSize, batchDelay } = getMessageRenderBatchTuning(len, options.loadContextReason);

  const batches: number[][] = [];
  const firstBatchEnd = Math.min(batchSize, len);
  batches.push([len - firstBatchEnd, len]);

  let currentStart = len - firstBatchEnd;
  while (currentStart > 0) {
    const batchEnd = currentStart;
    const batchStart = Math.max(0, currentStart - batchSize);
    batches.push([batchStart, batchEnd]);
    currentStart = batchStart;
  }

  const firstBatchStartedAt = performance.now();
  const frag0 = document.createDocumentFragment();
  for (let i = batches[0][0]; i < batches[0][1]; i += 1) frag0.appendChild(createMessageElement(messages[i], i));
  const firstBatchBuildDurationMs = performance.now() - firstBatchStartedAt;
  const firstBatchAppendStartedAt = performance.now();
  messagesDiv.appendChild(frag0);
  const firstBatchAppendDurationMs = performance.now() - firstBatchAppendStartedAt;
  const firstBatchScrollRestoreStartedAt = performance.now();
  restoreInitialRenderScrollPosition(messagesDiv, scrollRestoreSnapshot);
  const follow = beginProgressiveScrollFollow(epoch, initialScrollMode === 'follow-bottom');
  recordCompletionScrollStage(sessionId, 'first-batch', { epoch, totalBatches: batches.length }, true);
  recordCompletionScrollAfterPaint(sessionId, 'first-batch-after-paint');
  // 首批渐进渲染落点复核：与 immediate 路径同一套观测口径。
  logScrollLandingDebug('initial-first-batch');
  const firstBatchScrollRestoreDurationMs = performance.now() - firstBatchScrollRestoreStartedAt;
  const firstBatchScrollbarStartedAt = performance.now();
  updateScrollbar();
  const firstBatchScrollbarDurationMs = performance.now() - firstBatchScrollbarStartedAt;
  const firstBatchDurationMs = performance.now() - firstBatchStartedAt;
  if (shouldLogSlowMessageRender(firstBatchDurationMs)) {
    logRenderPerformanceDebug('messages-render-slow', {
      sessionId: sessionState.currentSessionId || null,
      epoch,
      messageCount: messages.length,
      start: batches[0][0],
      end: batches[0][1],
      phase: 'first-batch',
      source: options.source || null,
      loadContextReason: options.loadContextReason || null,
      batchSize,
      buildDurationMs: roundDuration(firstBatchBuildDurationMs),
      appendDurationMs: roundDuration(firstBatchAppendDurationMs),
      scrollRestoreDurationMs: roundDuration(firstBatchScrollRestoreDurationMs),
      scrollbarDurationMs: roundDuration(firstBatchScrollbarDurationMs),
      durationMs: roundDuration(firstBatchDurationMs),
    });
  }
  requestAnimationFrame(() => messagesDiv.classList.remove('messages-switching'));

  let batchIndex = 1;

  function renderNextBatch(): void {
    if (getRenderEpoch() !== epoch) {
      recordCompletionScrollStage(sessionId, 'render-superseded', { epoch, replacementEpoch: getRenderEpoch(), batchIndex });
      logRenderPerformanceDebug('messages-render-superseded', {
        sessionId: sessionState.currentSessionId || null,
        epoch,
        replacementEpoch: getRenderEpoch(),
        messageCount: messages.length,
        batchIndex,
        source: options.source || null,
        loadContextReason: options.loadContextReason || null,
      });
      return;
    }
    if (batchIndex >= batches.length) return;

    const [start, end] = batches[batchIndex];
    const batchStartedAt = performance.now();
    const layoutReadStartedAt = performance.now();
    const prevHeight = messagesDiv.scrollHeight;
    const prevScrollTop = messagesDiv.scrollTop;
    const clientHeight = messagesDiv.clientHeight;
    // 错误示范：按批次重新用距底判断跟随。晚到图片抬高列表后，会把正在跟随的用户留在旧消息。
    const followBottom = follow.following;
    const layoutReadDurationMs = performance.now() - layoutReadStartedAt;

    const frag = document.createDocumentFragment();
    for (let i = start; i < end; i += 1) frag.appendChild(createMessageElement(messages[i], i));
    const buildDurationMs = performance.now() - batchStartedAt - layoutReadDurationMs;
    const insertStartedAt = performance.now();
    messagesDiv.insertBefore(frag, messagesDiv.firstChild);
    const insertDurationMs = performance.now() - insertStartedAt;

    const scrollRestoreStartedAt = performance.now();
    // 每个前置批次都必须修正滚动位置：插入在视口上方的内容会整体推移视口，任何一批不修正都会让
    // 视口向上漂移，直到下一次修正才被拉回（用户感知为内容“回滚”）。
    const scrollHeight = messagesDiv.scrollHeight;
    const nextClientHeight = messagesDiv.clientHeight;
    const scrollTarget = resolveProgressiveRenderScrollTarget({
      followBottom,
      prevScrollTop,
      prevHeight,
      scrollHeight,
      clientHeight: nextClientHeight,
    });
    const beforeScrollWrite = isCompletionScrollTracing(sessionId) ? messagesDiv.scrollTop : null;
    messagesDiv.scrollTop = scrollTarget.scrollTop;
    const scrollTop = messagesDiv.scrollTop;
    follow.onBatchScrollRestore(scrollTop);
    if (beforeScrollWrite !== null) {
      recordCompletionBatchWrite(sessionId, epoch, prevScrollTop, beforeScrollWrite, scrollTop, {
        batchIndex, followBottom, intentSource: follow.intentSource,
        distanceBefore: prevHeight - clientHeight - prevScrollTop,
        distanceAfter: scrollHeight - nextClientHeight - scrollTop,
      });
    }
    logScrollDebug('scroll-write:message-render', {
      sessionId: sessionState.currentSessionId || null,
      batchIndex,
      wasAtBottom: prevHeight - clientHeight - prevScrollTop <= AUTO_SCROLL_THRESHOLD_PX,
      anchorToBottom: scrollTarget.anchorToBottom,
      before: prevScrollTop,
      after: scrollTop,
      previousHeight: prevHeight,
      scrollHeight,
    });
    const scrollRestoreDurationMs = performance.now() - scrollRestoreStartedAt;
    const batchDurationMs = performance.now() - batchStartedAt;
    if (shouldLogSlowMessageRender(batchDurationMs)) {
      logRenderPerformanceDebug('messages-render-slow', {
        sessionId: sessionState.currentSessionId || null,
        epoch,
        start,
        end,
        batchIndex,
        totalBatches: batches.length,
        phase: 'background-batch',
        source: options.source || null,
        loadContextReason: options.loadContextReason || null,
        batchSize,
        layoutReadDurationMs: roundDuration(layoutReadDurationMs),
        buildDurationMs: roundDuration(buildDurationMs),
        insertDurationMs: roundDuration(insertDurationMs),
        scrollRestoreDurationMs: roundDuration(scrollRestoreDurationMs),
        durationMs: roundDuration(batchDurationMs),
        totalElapsedMs: roundDuration(performance.now() - startedAt),
      });
    }

    batchIndex += 1;
    if (batchIndex < batches.length) {
      requestAnimationFrame(renderNextBatch);
    } else {
      // 批量补齐后统一刷新滚动条，避免每批都重复读取布局。
      updateScrollbar();
      setMessageRenderComplete(true);
      recordCompletionScrollStage(sessionId, 'all-batches', { epoch }, true);
      recordCompletionScrollAfterPaint(sessionId, 'all-batches-after-paint');
      // 全部批次补齐后的最终落点：距离底部不为零即视口漂移（占位替换或修正不足）。
      logScrollLandingDebug('render-complete');
    }
  }

  if (batches.length > 1) {
    setTimeout(() => requestAnimationFrame(renderNextBatch), batchDelay);
  } else {
    // 首批就是全部内容时没有后续回调；不能永远留下未完成标记，阻止恢复与等价跳过。
    setMessageRenderComplete(true);
  }
}

/** 供历史 prepend 复用同一水合策略；index/total 必须是插入后的全局位置。 */
export function createMessageElementForRender(message: ChatMessage, index: number, total: number): HTMLElement {
  return deferredHydration.create(message, index, total);
}
