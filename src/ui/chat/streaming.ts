import { replyIso } from '../../session/reply-time';
import { bindReplyClock } from '../reply-clock';
import { composeState, sessionState } from '../../state';
import { setCurrentSessionRunningState } from '../../session/manager';
import { createAssistantMetaBar, updateAssistantMetaLeft } from '../message-meta-bar';
import { focusComposerElement } from '../composer-focus';
import { recordCompletionScrollAfterPaint, recordCompletionScrollStage } from './completion-scroll-debug';
import {
  isRenderPerformanceDebugEnabled,
  isCodexBubbleDebugEnabled,
  logCodexBubbleDebug,
  logRenderPerformanceDebug,
  logSessionDebug,
} from '../session-debug';
import { buildMessageSegmentElement, messageToolGroupId, normalizeSegmentsForDisplay } from './assistant-segments';
import {
  buildStreamingSegmentsRenderDoneDebugPayload,
  buildStreamingSegmentsRenderStartDebugPayload,
  buildTextFlushDebugPayload,
  buildTextRenderScheduleDebugPayload,
} from './streaming-debug';
import type { StreamingDebugTarget } from './streaming-debug';
import { streamingRenderScheduler } from './streaming-render-scheduler';
import { copyText } from './clipboard';
import { getAbortBtn, getMessagesDiv, getMsgInput, getRenderedMessageElementsInOrder, getSendBtn } from './dom';
import { renderComposerRunState } from './composer-run-state';
import { renderMarkdown } from './markdown';
import { createMsgElement, createTextSegmentElement } from './message-element';
import {
  findStableMarkdownPrefixLength,
  getStreamingRenderDelay,
} from './streaming-render-policy';
import {
  isStreamingRenderDelayExcessive,
  shouldLogStreamingFlush,
} from './render-performance-policy';
import { isAutoScrollPinned, scrollToBottom } from './scrollbar';
import { createStreamingDiagnostics } from './streaming-diagnostics';
import { getActiveVirtualMessageList } from './virtual-list-registry';
import type { AssistantSegment, ChatMessage } from './types';

let streamingBubbleSequence = 0;
let lastFinalizedBubbleId: string | null = null;
let lastFinalizedText: string | null = null;
let repeatedFinalizeSkipReported = false;

// 当前会话是 Codex 且诊断开关开启时才构造日志负载，避免关闭开关时的 DOM 扫描开销。
function shouldLogStreamingBubbleDebug(): boolean {
  return sessionState.currentAgent === 'codex' && isCodexBubbleDebugEnabled();
}

// 气泡 ID 把服务端事件与前端气泡串起来；集中一处，避免每个诊断事件各查一次 DOM。
function getStreamingBubbleId(): string | null {
  return document.getElementById('streaming-msg')?.getAttribute('data-bubble-id') || null;
}

// 诊断负载的公共定位字段；所有气泡事件都从这里取，避免会话/气泡 ID 写法漂移。
function streamingDebugTarget(): StreamingDebugTarget {
  return {
    sessionId: sessionState.currentSessionId || null,
    bubbleId: getStreamingBubbleId(),
  };
}

function roundDuration(durationMs: number): number {
  return Math.round(durationMs * 100) / 100;
}

const streamingDiagnostics = createStreamingDiagnostics({
  enabled: isRenderPerformanceDebugEnabled,
  log: logRenderPerformanceDebug,
  pendingTextLength: () => composeState.pendingText.length,
});

/** 快照恢复和正常结束共用同一个流式统计收尾入口。 */
export const finishStreamingPerformanceTurn = streamingDiagnostics.finish;
export const recordStreamingDeltaMetrics = streamingDiagnostics.recordDelta;

function summarizeDomMessages(messagesDiv: HTMLElement | null): unknown[] {
  if (!messagesDiv) return [];
  return getRenderedMessageElementsInOrder(messagesDiv).slice(-12).map((message, index) => ({
    index,
    role: message.classList.contains('assistant') ? 'assistant' : message.classList.contains('user') ? 'user' : 'system',
    identity: message.getAttribute('data-message-identity') || null,
    bubbleId: message.getAttribute('data-bubble-id') || null,
    sessionId: message.getAttribute('data-session-id') || null,
    isStreaming: message.id === 'streaming-msg',
  }));
}

export function createStreamingPlaceholder(): HTMLDivElement {
  const placeholder = document.createElement('div');
  placeholder.className = 'msg-segment msg-segment-pending';
  placeholder.innerHTML = '<div class="typing-indicator"><span></span><span></span><span></span></div>';
  return placeholder;
}

export function getStreamingBubble(): Element | null {
  return document.querySelector('#streaming-msg .msg-bubble');
}

export function clearStreamingPlaceholder(bubble: Element | null): void {
  const placeholder = bubble?.querySelector('.msg-segment-pending');
  if (placeholder) placeholder.remove();
}

export function getStreamingContentTail(bubble: HTMLElement | null): Element | null {
  if (!bubble) return null;
  let node = bubble.lastElementChild;
  while (node && node.classList.contains('msg-meta-bar')) {
    node = node.previousElementSibling;
  }
  return node;
}

function ensureStreamingTextSegment(): HTMLElement | null {
  const bubble = getStreamingBubble();
  if (!(bubble instanceof HTMLElement)) return null;
  clearStreamingPlaceholder(bubble);
  const last = getStreamingContentTail(bubble);
  if (last && last.classList.contains('msg-segment-text')) return last as HTMLElement;
  const textDiv = createTextSegmentElement('', { phase: 'final' });
  const meta = bubble.querySelector('.msg-meta-bar');
  if (meta) bubble.insertBefore(textDiv, meta);
  else bubble.appendChild(textDiv);
  return textDiv;
}

function ensureBubbleHasPlaceholder(bubble: Element | null): void {
  if (!(bubble instanceof HTMLElement) || getStreamingContentTail(bubble)) return;
  bubble.insertBefore(createStreamingPlaceholder(), bubble.querySelector('.msg-meta-bar'));
}

/** 释放活气泡时冻结最后读数，避免已封存的分段继续走时。 */
function stopBubbleClock(row: HTMLElement): void {
  const left = row.querySelector<HTMLElement>('.msg-meta-left');
  if (left) bindReplyClock(left, null);
}

function appendNewStreamingMessage(
  messagesDiv: HTMLElement,
  assistantMessageId?: string,
  followBottom = isAutoScrollPinned(),
  assistantItemId?: string,
): void {
  const msgEl = createMsgElement('assistant', '');
  msgEl.id = 'streaming-msg';
  // 只有本轮新建节点可以从权威快照补身份。
  msgEl.dataset.freshStreamingPlaceholder = 'true';
  msgEl.dataset.bubbleId = `bubble-${++streamingBubbleSequence}`;
  if (assistantMessageId) msgEl.dataset.assistantMessageId = assistantMessageId;
  if (assistantItemId) msgEl.dataset.assistantItemId = assistantItemId;
  if (sessionState.currentSessionId) msgEl.dataset.sessionId = sessionState.currentSessionId;
  const bubble = msgEl.querySelector('.msg-bubble');
  ensureBubbleHasPlaceholder(bubble);
  const messages = sessionState.sessionCache.get(sessionState.currentSessionId || '')?.snapshot.messages;
  const tail = messages?.[messages.length - 1];
  const message: ChatMessage = {
    role: 'assistant',
    content: '',
    status: 'streaming',
    turnStartedAt: (tail?.role === 'user' ? tail.timestamp : tail?.turnStartedAt) || replyIso(),
    ...(assistantMessageId ? { messageId: assistantMessageId } : {}),
    ...(sessionState.currentSessionId ? { sessionId: sessionState.currentSessionId } : {}),
  };
  bubble?.appendChild(createAssistantMetaBar({ message, copyText }));
  const list = getActiveVirtualMessageList();
  if (list) {
    list.appendLiveMessage(sessionState.currentSessionId || null, message, msgEl, { followBottom });
  } else {
    // 未装配虚拟列表的独立 DOM 场景保留兼容入口。
    messagesDiv.appendChild(msgEl);
  }
}

function adoptLastAssistantAsStreaming(messagesDiv: HTMLElement): boolean {
  let target: HTMLElement | null = null;
  const list = getActiveVirtualMessageList();
  if (list) {
    // 虚拟列表原位接管尾部运行中助手，不把节点搬出舞台，也不减少列表条数。
    target = list.adoptStreamingTail(sessionState.currentSessionId || null);
  } else {
    const lastChild = messagesDiv.lastElementChild;
    if (lastChild instanceof HTMLElement && lastChild.classList.contains('assistant')) target = lastChild;
  }
  if (!target) return false;
  target.id = 'streaming-msg';
  delete target.dataset.freshStreamingPlaceholder;
  if (!target.dataset.bubbleId) {
    target.dataset.bubbleId = `bubble-${++streamingBubbleSequence}`;
  }
  if (sessionState.currentSessionId) target.dataset.sessionId = sessionState.currentSessionId;
  ensureBubbleHasPlaceholder(target.querySelector('.msg-bubble'));
  return true;
}

export function startGenerating(source = 'unknown'): void {
  const messagesDiv = getMessagesDiv();
  const sendBtn = getSendBtn();
  const abortBtn = getAbortBtn();
  // 上一轮遗留 timer 不能进入新一轮；若还有旧 pending，先写入旧气泡再封存。
  if (composeState.pendingText) flushRender();
  streamingRenderScheduler.cancel();
  composeState.isGenerating = true;
  setCurrentSessionRunningState(true);
  composeState.pendingText = '';
  composeState.activeToolCalls.clear();
  lastFinalizedBubbleId = null;
  lastFinalizedText = null;
  repeatedFinalizeSkipReported = false;
  streamingDiagnostics.start(sessionState.currentSessionId || null);
  logSessionDebug('stop-debug:start-generating', {
    sessionId: sessionState.currentSessionId || null,
    source,
    currentSessionRunning: !!sessionState.currentSessionRunning,
    sendHidden: !!sendBtn?.hidden,
    abortHidden: !!abortBtn?.hidden,
    pendingTextLength: composeState.pendingText.length,
  });

  const welcome = messagesDiv?.querySelector('.welcome-msg');
  if (welcome) welcome.remove();

  const existing = document.getElementById('streaming-msg');
  if (existing && sessionState.currentSessionId && existing.dataset.sessionId
    && existing.dataset.sessionId !== sessionState.currentSessionId) {
    logCodexBubbleDebug('remove-stale-streaming-message', {
      source,
      sessionId: sessionState.currentSessionId,
      staleSessionId: existing.dataset.sessionId,
    });
    const list = getActiveVirtualMessageList();
    if (!list?.releaseLiveMessage(existing, true)) existing.remove();
  }
  const activeStreaming = document.getElementById('streaming-msg');
  if (sessionState.currentAgent === 'codex') {
    logCodexBubbleDebug('start-generating', {
      source,
      sessionId: sessionState.currentSessionId || null,
      assistantCount: messagesDiv?.querySelectorAll('.msg.assistant').length || 0,
      hasStreamingMessage: !!activeStreaming,
      lastChildClass: messagesDiv?.lastElementChild?.className || null,
      activeBubbleId: activeStreaming?.getAttribute('data-bubble-id') || null,
      domMessages: summarizeDomMessages(messagesDiv),
    });
  }
  // 用户刚发送新消息启动的新回合绝不能接管历史助手气泡，必须在新用户气泡之后新建 #streaming-msg。
  const allowAdoptTail = source !== 'user_send';
  if (!activeStreaming && messagesDiv && allowAdoptTail && adoptLastAssistantAsStreaming(messagesDiv)) {
    // 已复用尾部运行中助手消息作为 #streaming-msg；虚拟列表中的节点保持原位。
  } else if (!activeStreaming) {
    if (messagesDiv) appendNewStreamingMessage(messagesDiv, undefined, source === 'user_send' || isAutoScrollPinned());
  }
  // 用户发送的贴底授权由 appendUserMessage 发出；流式启动本身不重复制造滚动意图。
  scrollToBottom();
}

// 独立 Codex turn 开始时封存当前回复，并创建新的流式回复气泡。
export function startNextStreamingTurn(): void {
  // 先封存旧 turn 的 pending，再取消 timer；即使消息区暂时不存在也不能留下旧调度。
  if (composeState.pendingText) flushRender();
  streamingRenderScheduler.cancel();
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return;
  logCodexBubbleDebug('before-bubble-switch', {
    assistantCount: messagesDiv.querySelectorAll('.msg.assistant').length,
    hasStreamingMessage: !!document.getElementById('streaming-msg'),
    pendingTextLength: composeState.pendingText.length,
    activeToolCallCount: composeState.activeToolCalls.size,
    activeBubbleId: getStreamingBubbleId(),
    domMessages: summarizeDomMessages(messagesDiv),
  });
  finishStreamingPerformanceTurn('turn_boundary');
  streamingDiagnostics.start(sessionState.currentSessionId || null);
  const current = document.getElementById('streaming-msg');
  const assistantMessageId = current?.dataset.sessionId === sessionState.currentSessionId
    ? current?.dataset.assistantMessageId : undefined;
  if (current) {
    getActiveVirtualMessageList()?.releaseLiveMessage(current, false);
    stopBubbleClock(current);
    current.removeAttribute('id');
    delete current.dataset.freshStreamingPlaceholder;
    // 一个运行条目可分出多个流式气泡；助手运行身份只留在当前活气泡。
    delete current.dataset.assistantMessageId;
  }
  composeState.pendingText = '';
  composeState.activeToolCalls.clear();
  lastFinalizedBubbleId = null;
  lastFinalizedText = null;
  repeatedFinalizeSkipReported = false;
  appendNewStreamingMessage(messagesDiv, assistantMessageId, isAutoScrollPinned(), assistantMessageId ? current?.dataset.assistantItemId : undefined);
  logCodexBubbleDebug('after-bubble-switch', {
    assistantCount: messagesDiv.querySelectorAll('.msg.assistant').length,
    hasStreamingMessage: !!document.getElementById('streaming-msg'),
    activeBubbleId: getStreamingBubbleId(),
    domMessages: summarizeDomMessages(messagesDiv),
  });
  scrollToBottom();
}

export function ensureStreamingPlaceholderVisible(): void {
  const messagesDiv = getMessagesDiv();
  const sendBtn = getSendBtn();
  const abortBtn = getAbortBtn();
  if (!messagesDiv) return;
  composeState.isGenerating = true;
  renderComposerRunState(true);
  logSessionDebug('stop-debug:ensure-placeholder', {
    sessionId: sessionState.currentSessionId || null,
    hasStreamingMessage: !!document.getElementById('streaming-msg'),
    sendHidden: !!sendBtn?.hidden,
    abortHidden: !!abortBtn?.hidden,
  });
  let existing = document.getElementById('streaming-msg');
  if (existing && sessionState.currentSessionId && existing.dataset.sessionId
    && existing.dataset.sessionId !== sessionState.currentSessionId) {
    const list = getActiveVirtualMessageList();
    if (!list?.releaseLiveMessage(existing, true)) existing.remove();
    existing = null;
  }
  if (existing) {
    ensureBubbleHasPlaceholder(existing.querySelector('.msg-bubble'));
    return;
  }
  if (adoptLastAssistantAsStreaming(messagesDiv)) {
    // 诊断：把「上一轮 assistant 气泡改名为流式气泡」这一合并路径显式记下来。
    logSessionDebug('stop-debug:ensure-placeholder-adopt', {
      sessionId: sessionState.currentSessionId || null,
      adopted: true,
      lastChildClass: messagesDiv.lastElementChild?.className || null,
      childCount: messagesDiv.children?.length ?? null,
    });
    return;
  }
  // 诊断：没有可吸收的 assistant 时新建气泡，附带末尾子节点信息以区分「合并」还是「新建」。
  logSessionDebug('stop-debug:ensure-placeholder-append', {
    sessionId: sessionState.currentSessionId || null,
    adopted: false,
    lastChildClass: messagesDiv.lastElementChild?.className || null,
    childCount: messagesDiv.children?.length ?? null,
  });
  appendNewStreamingMessage(messagesDiv);
}

export function finishGenerating(sessionId?: string, source = 'unknown'): void {
  const sendBtn = getSendBtn();
  const abortBtn = getAbortBtn();
  const msgInput = getMsgInput();
  composeState.isGenerating = false;
  setCurrentSessionRunningState(false);
  logSessionDebug('stop-debug:finish-generating', {
    sessionId: sessionId || sessionState.currentSessionId || null,
    source,
    pendingTextLength: composeState.pendingText.length,
    activeToolCallCount: composeState.activeToolCalls.size,
    sendHidden: !!sendBtn?.hidden,
    abortHidden: !!abortBtn?.hidden,
    activeBubbleId: getStreamingBubbleId(),
    domMessages: summarizeDomMessages(getMessagesDiv()),
  });
  recordCompletionScrollStage(sessionState.currentSessionId, 'before-composer-focus', { source }, true);
  const focused = focusComposerElement(msgInput);
  recordCompletionScrollStage(sessionState.currentSessionId, 'after-composer-focus', { source, focused }, true);
  if (focused) recordCompletionScrollAfterPaint(sessionState.currentSessionId, 'composer-focus-after-paint');

  if (composeState.pendingText) flushRender();
  streamingRenderScheduler.cancel();
  finishStreamingPerformanceTurn(source);

  const streamEl = document.getElementById('streaming-msg');
  if (streamEl) {
    stopBubbleClock(streamEl);
    const bubble = streamEl.querySelector<HTMLElement>('.msg-bubble');
    // 只清理本轮创建且仍只有等待标记的节点。复用的历史气泡不在这里删除。
    const removeEmptyPlaceholder = streamEl.dataset.freshStreamingPlaceholder === 'true' && !!bubble
      && Array.from(bubble.children).every(child => child.classList.contains('msg-segment-pending') || child.classList.contains('msg-meta-bar'));
    if (removeEmptyPlaceholder) {
      logSessionDebug('stop-debug:remove-empty-placeholder', { ...streamingDebugTarget(), source });
      const list = getActiveVirtualMessageList();
      if (!list?.releaseLiveMessage(streamEl, true)) streamEl.remove();
    } else {
      getActiveVirtualMessageList()?.releaseLiveMessage(streamEl, false);
      streamEl.removeAttribute('id');
      delete streamEl.dataset.freshStreamingPlaceholder;
    }
  }

  if (sessionId && (!sessionState.currentSessionId || sessionState.currentSessionId === sessionId)) {
    sessionState.currentSessionId = sessionId;
  }
  composeState.pendingText = '';
  composeState.activeToolCalls.clear();
}

export function scheduleRender(): void {
  const textDiv = document.querySelector('#streaming-msg .msg-segment-text');
  const existingLength = textDiv instanceof HTMLElement ? (textDiv.dataset.rawText || '').length : 0;
  const delay = getStreamingRenderDelay(existingLength + composeState.pendingText.length);
  // 已有 timer 时调度器返回 false；turn 边界已负责取消，不在这里静默替换。
  const scheduled = streamingRenderScheduler.schedule(delay, (timing) => {
    const actualDelayMs = timing.actualDelayMs;
    streamingDiagnostics.recordRenderDelay(actualDelayMs);
    if (isStreamingRenderDelayExcessive(actualDelayMs, timing.requestedDelayMs)) {
      logRenderPerformanceDebug('streaming-render-delay', {
        sessionId: sessionState.currentSessionId || null,
        streamSequence: streamingDiagnostics.sequence(),
        requestedDelayMs: timing.requestedDelayMs,
        actualDelayMs: roundDuration(actualDelayMs),
        pendingTextLength: composeState.pendingText.length,
      });
    }
    flushStreamingMarkdown(false);
  });
  if (!scheduled) {
    if (shouldLogStreamingBubbleDebug()) {
      logCodexBubbleDebug('text-render-schedule-skipped', buildTextRenderScheduleDebugPayload({
        ...streamingDebugTarget(),
        hasTextSegment: textDiv instanceof HTMLElement,
        existingTextLength: existingLength,
        pendingTextLength: composeState.pendingText.length,
      }));
    }
    return;
  }
  if (shouldLogStreamingBubbleDebug()) {
    logCodexBubbleDebug('text-render-scheduled', buildTextRenderScheduleDebugPayload({
      ...streamingDebugTarget(),
      hasTextSegment: textDiv instanceof HTMLElement,
      existingTextLength: existingLength,
      pendingTextLength: composeState.pendingText.length,
      delayMs: delay,
    }));
  }
}

/** 失败说明独立解析，即使当前会话没有缓存也能显示在同一流式气泡末尾。 */
export function appendStreamingTextSegment(text: string): void {
  const bubble = getStreamingBubble();
  if (!bubble || !text) return;
  if (composeState.pendingText) flushRender();
  clearStreamingPlaceholder(bubble);
  bubble.insertBefore(createTextSegmentElement(text, { format: 'user-input-failure' }), bubble.querySelector('.msg-meta-bar'));
  scrollToBottom();
}

export function flushRender(): void {
  flushStreamingMarkdown(true);
}

function flushStreamingMarkdown(finalize: boolean): void {
  if (!composeState.pendingText && !finalize) return;
  const bubbleDebugEnabled = shouldLogStreamingBubbleDebug();
  if (bubbleDebugEnabled) {
    logCodexBubbleDebug('text-flush-start', buildTextFlushDebugPayload({
      ...streamingDebugTarget(),
      finalize,
      bubble: getStreamingBubble() as HTMLElement | null,
      pendingTextLength: composeState.pendingText.length,
    }));
  }
  // 内容增长后的滚动仍通过公共接口消费已有用户意图，不在流式增量中重新授权贴底。
  const ensureStartedAt = performance.now();
  const textDiv = ensureStreamingTextSegment();
  if (!textDiv) {
    if (bubbleDebugEnabled) {
      logCodexBubbleDebug('text-flush-missing-text-node', {
        ...streamingDebugTarget(),
        finalize,
        pendingTextLength: composeState.pendingText.length,
        hasStreamingMessage: !!document.getElementById('streaming-msg'),
      });
    }
    return;
  }
  const pendingTextLength = composeState.pendingText.length;
  const nextText = `${textDiv.dataset.rawText || ''}${composeState.pendingText}`;
  const bubbleId = getStreamingBubbleId();
  if (finalize && !composeState.pendingText
    && bubbleId === lastFinalizedBubbleId
    && nextText === lastFinalizedText) {
    if (!repeatedFinalizeSkipReported) {
      repeatedFinalizeSkipReported = true;
      logRenderPerformanceDebug('streaming-finalize-skip', {
        sessionId: sessionState.currentSessionId || null,
        streamSequence: streamingDiagnostics.sequence(),
        bubbleId,
        textLength: nextText.length,
      });
    }
    return;
  }
  const renderStartedAt = performance.now();
  textDiv.dataset.rawText = nextText;
  if (finalize) {
    textDiv.innerHTML = renderMarkdown(nextText);
    delete textDiv.dataset.renderedPrefixLength;
    lastFinalizedBubbleId = bubbleId;
    lastFinalizedText = nextText;
    repeatedFinalizeSkipReported = false;
  } else {
    renderStreamingMarkdownParts(textDiv, nextText);
  }
  const markdownRenderMs = performance.now() - renderStartedAt;
  composeState.pendingText = '';
  scrollToBottom();
  const totalDurationMs = performance.now() - ensureStartedAt;
  const flushCount = streamingDiagnostics.recordFlush(totalDurationMs);
  if (shouldLogStreamingFlush(totalDurationMs, finalize, flushCount)) {
    logRenderPerformanceDebug('streaming-markdown-flush', {
      sessionId: sessionState.currentSessionId || null,
      streamSequence: streamingDiagnostics.sequence(),
      textLength: nextText.length,
      pendingTextLength,
      finalize,
      ensureSegmentMs: roundDuration(renderStartedAt - ensureStartedAt),
      markdownRenderMs: roundDuration(markdownRenderMs),
      durationMs: roundDuration(totalDurationMs),
    });
  }
  if (bubbleDebugEnabled) {
    logCodexBubbleDebug('text-flush-done', buildTextFlushDebugPayload({
      ...streamingDebugTarget(),
      finalize,
      bubble: getStreamingBubble() as HTMLElement | null,
      textLength: nextText.length,
    }));
  }
}

function renderStreamingMarkdownParts(textDiv: HTMLElement, text: string): void {
  let stablePart = textDiv.querySelector<HTMLElement>('[data-streaming-markdown="stable"]');
  let tailPart = textDiv.querySelector<HTMLElement>('[data-streaming-markdown="tail"]');
  if (!stablePart || !tailPart) {
    textDiv.innerHTML = '';
    stablePart = document.createElement('div');
    stablePart.dataset.streamingMarkdown = 'stable';
    tailPart = document.createElement('div');
    tailPart.dataset.streamingMarkdown = 'tail';
    textDiv.append(stablePart, tailPart);
  }

  const renderedPrefixLength = Number(textDiv.dataset.renderedPrefixLength || 0);
  const stablePrefixLength = Math.max(renderedPrefixLength, findStableMarkdownPrefixLength(text));
  if (stablePrefixLength > renderedPrefixLength) {
    // 稳定边界推进时重新渲染完整前缀，避免把列表、引用、强调等 Markdown
    // 结构拆成多个独立 HTML 片段后产生错误的中间 DOM。
    stablePart.innerHTML = renderMarkdown(text.slice(0, stablePrefixLength));
    textDiv.dataset.renderedPrefixLength = String(stablePrefixLength);
  }
  tailPart.innerHTML = renderMarkdown(text.slice(stablePrefixLength));
}

export function renderStreamingSegments(segments: AssistantSegment[]): void {
  const bubble = getStreamingBubble();
  if (!bubble) return;
  const metaEl = bubble.querySelector('.msg-meta-bar');
  const normalizedSegments = normalizeSegmentsForDisplay(segments);
  // 只读过渡属于当前气泡；同题组的权威分段一到，就由权威分段接管。
  const authoritativeQuestions = new Set(normalizedSegments.flatMap(segment =>
    segment.type === 'question_history' && segment.status !== 'pending' ? [segment.questionBatchId] : []));
  const confirmedQuestions = Array.from(bubble.querySelectorAll<HTMLElement>('[data-question-status="answered-preview"]'))
    .filter(node => !authoritativeQuestions.has(node.dataset.questionBatchId || ''));
  const previews = new Map(confirmedQuestions.map(node => [node.dataset.questionBatchId, node]));
  const bubbleDebugEnabled = shouldLogStreamingBubbleDebug();
  if (bubbleDebugEnabled) {
    logCodexBubbleDebug('stream-render-start', buildStreamingSegmentsRenderStartDebugPayload({
      ...streamingDebugTarget(),
      pendingTextLength: composeState.pendingText.length,
      bubble: bubble as HTMLElement,
      nextSegments: normalizedSegments,
    }));
  }
  const startedAt = performance.now();
  bubble.innerHTML = '';
  const messages = sessionState.sessionCache.get(sessionState.currentSessionId || '')?.snapshot.messages;
  const message = messages?.[messages.length - 1];
  normalizedSegments.forEach((segment, index) => {
    // 权威状态仍为 pending 时，原位保留已确认的题面，后续文字和工具按原序追加。
    if (segment.type === 'question_history') {
      const preview = previews.get(segment.questionBatchId);
      if (preview) {
        bubble.appendChild(preview);
        previews.delete(segment.questionBatchId);
        return;
      }
    }
    const segmentEl = buildMessageSegmentElement(segment, messageToolGroupId(message, index));
    if (segmentEl) bubble.appendChild(segmentEl);
  });
  for (const question of previews.values()) bubble.appendChild(question);
  if (metaEl) bubble.appendChild(metaEl);
  if (bubbleDebugEnabled) {
    logCodexBubbleDebug('stream-render-done', buildStreamingSegmentsRenderDoneDebugPayload({
      ...streamingDebugTarget(),
      bubble: bubble as HTMLElement,
    }));
  }
  logRenderPerformanceDebug('streaming-segments-render', {
    sessionId: sessionState.currentSessionId || null,
    segmentCount: segments.length,
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
  });
}

export function updateStreamingAssistantMeta(message: ChatMessage): void {
  const bubble = getStreamingBubble();
  if (!(bubble instanceof HTMLElement)) return;
  if (!bubble.querySelector('.msg-meta-bar')) {
    bubble.appendChild(createAssistantMetaBar({ message, copyText }));
    return;
  }
  updateAssistantMetaLeft(bubble, message);
}

export function markStreamingProcessTextSegments(): void {
  const bubble = getStreamingBubble();
  if (!bubble) return;
  bubble.querySelectorAll('.msg-segment-text').forEach((segment) => {
    segment.classList.remove('msg-segment-final');
    segment.classList.add('msg-segment-process');
    (segment as HTMLElement).dataset.phase = 'process';
  });
}
