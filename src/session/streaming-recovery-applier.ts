/**
 * 运行中流式气泡原地对账应用层：
 * 将 #streaming-msg DOM 探测、多子回合切片、空占位保护与渲染/缓存同步从 ws/handlers.ts 抽离，
 * 使传输层只负责分发，渲染与状态同步边界内聚且可独立单测。
 */

import { deepClone } from '../utils';
import { markStreamingAssistantMessage } from './streaming-placeholder';
import type { StreamingTurnReconciler } from './streaming-reconciler';
import { streamingRenderScheduler } from '../ui/chat/streaming-render-scheduler';

export interface StreamingRecoveryApplierDeps {
  reconciler: StreamingTurnReconciler;
  sessionState: { currentSessionId?: string | null };
  composeState: {
    isGenerating: boolean;
    pendingText: string;
    activeToolCalls: Map<string, any>;
  };
  sendBtn?: { hidden?: boolean } | null;
  abortBtn?: { hidden?: boolean } | null;
  setCurrentSessionRunningState?: (running: boolean) => void;
  startGenerating: (source?: string) => void;
  renderComposerRunState: (running: boolean) => void;
  renderStreamingSegments: (segments: any[]) => void;
  flushRender: () => void;
  appendToolCall: (id: string, name: string, input: any, done: boolean, kind?: string | null, meta?: any) => void;
  updateToolCall: (id: string, result: any) => void;
  stampStreamingAssistantIdentity: (frame: { sessionId?: unknown; messageId?: unknown; assistantItemId?: unknown }) => void;
  syncCachedStreamingState: (
    sessionId: string | null | undefined,
    updater: (snapshot: any, message: any) => void,
    rebuildTools?: boolean,
  ) => any;
  logSessionFlow: (event: string, payload: Record<string, unknown>) => void;
  logSessionDebug: (event: string, payload: Record<string, unknown>) => void;
}

/** 查找归属于指定会话的 #streaming-msg 节点；若节点属于其他会话则返回 null，避免跨会话误判。 */
export function findSessionStreamingElement(sessionId: string): HTMLElement | null {
  const streamEl = document.getElementById('streaming-msg');
  if (!streamEl) return null;
  const mountedSessionId = streamEl.dataset?.sessionId;
  if (mountedSessionId && sessionId && mountedSessionId !== sessionId) return null;
  return streamEl;
}

/** 判断指定会话的 #streaming-msg 是否已有真实内容（排除仅含加载占位点的空泡）。 */
export function hasRenderedStreamingContent(sessionId: string): boolean {
  const streamEl = findSessionStreamingElement(sessionId);
  if (!streamEl) return false;
  const bubble = typeof streamEl.querySelector === 'function'
    ? streamEl.querySelector('.msg-bubble')
    : document.querySelector('#streaming-msg .msg-bubble');
  if (!bubble) return false;
  if (typeof (bubble as Element).querySelectorAll === 'function') {
    if ((bubble as Element).querySelector('.tool-call, .tool-group, [data-question-batch-id], .runtime-activity-card')) {
      return true;
    }
    const segments = Array.from((bubble as Element).querySelectorAll('.msg-segment:not(.msg-segment-pending)'));
    return segments.some((seg) => {
      const rawText = (seg as HTMLElement).dataset?.rawText;
      if (typeof rawText === 'string' && rawText.trim().length > 0) return true;
      if ((seg.textContent || '').trim().length > 0) return true;
      return typeof seg.querySelector === 'function' && !!seg.querySelector('img, svg, pre, table, details');
    });
  }
  // 兼容极简单测 DOM 桩：没有 querySelectorAll 时按 innerHTML 是否非空且非占位判断。
  const html = typeof (bubble as HTMLElement).innerHTML === 'string' ? (bubble as HTMLElement).innerHTML.trim() : '';
  return html.length > 0 && !html.includes('msg-segment-pending') && !html.includes('typing-indicator');
}

/** Codex / Relay 多子回合场景下，仅切取本地未封存的当前子回合分段，避免 Turn 1 重复渲染进 Turn 2。 */
function sliceActiveTurnContent(
  rawText: string,
  rawSegments: any[],
  rawToolCalls: any[],
  turnSegmentStart: number,
): { text: string; segments: any[]; toolCalls: any[] } {
  if (turnSegmentStart <= 0 || rawSegments.length === 0) {
    return { text: rawText, segments: rawSegments, toolCalls: rawToolCalls };
  }
  const safeStart = Math.min(turnSegmentStart, rawSegments.length);
  const segments = rawSegments.slice(safeStart);
  const toolIds = new Set(
    segments
      .filter((segment: any) => segment?.type === 'tool_call' && segment.id)
      .map((segment: any) => segment.id),
  );
  const toolCalls = rawToolCalls.filter((tc: any) => toolIds.has(tc?.id));
  const text = segments
    .filter((segment: any) => segment?.type === 'text' && segment.phase !== 'process')
    .map((segment: any) => String(segment.text || ''))
    .join('');
  return { text, segments, toolCalls };
}

/**
 * 统一的运行中流式气泡原地对账入口：
 * HTTP 快照 runningAssistant 与 WS resume_generating 共用同一套 (runtimeId, streamSeq) 单调判定与渲染逻辑。
 */
export function reconcileRunningAssistantState(
  deps: StreamingRecoveryApplierDeps,
  sessionId: string,
  payload: any,
  source: 'snapshot' | 'resume_generating',
): boolean {
  const normalizedSessionId = String(sessionId || deps.sessionState.currentSessionId || '').trim();
  const runtimeId = String(payload?.runtimeId || '').trim();
  const streamSeq = typeof payload?.streamSeq === 'number' && Number.isFinite(payload.streamSeq)
    ? payload.streamSeq
    : null;
  const rawText = typeof payload?.text === 'string'
    ? payload.text
    : typeof payload?.content === 'string' ? payload.content : '';
  const rawSegments = Array.isArray(payload?.segments) ? payload.segments : [];
  const rawToolCalls = Array.isArray(payload?.toolCalls) ? payload.toolCalls : [];

  const turnSegmentStart = deps.reconciler.getTurnSegmentStart(normalizedSessionId, runtimeId || null);
  const { text, segments, toolCalls } = sliceActiveTurnContent(rawText, rawSegments, rawToolCalls, turnSegmentStart);
  const hasContent = text.trim().length > 0 || segments.length > 0 || toolCalls.length > 0;
  const activeStreamEl = findSessionStreamingElement(normalizedSessionId);
  const hasStreamingElement = !!activeStreamEl;
  const hasRenderedContent = hasRenderedStreamingContent(normalizedSessionId);

  const decision = deps.reconciler.decideRecovery(
    normalizedSessionId,
    { runtimeId: runtimeId || null, streamSeq, hasContent },
    { hasStreamingElement, hasRenderedContent },
  );
  if (decision.action === 'ignore') {
    deps.logSessionFlow('streaming-reconcile:ignored', {
      sessionId: normalizedSessionId || null,
      source,
      reason: decision.reason,
      runtimeId: runtimeId || null,
      streamSeq,
      previousCursor: decision.previousCursor,
      isGenerating: !!deps.composeState.isGenerating,
      hasStreamingMessage: hasStreamingElement,
      hasRenderedContent,
    });
    return false;
  }

  deps.logSessionFlow(source === 'resume_generating' ? 'ws:resume-generating' : 'snapshot:reconcile-streaming', {
    sessionId: normalizedSessionId || null,
    source,
    reason: decision.reason,
    runtimeId: runtimeId || null,
    streamSeq,
    currentSessionId: deps.sessionState.currentSessionId || null,
    textLength: text.length,
    toolCallCount: toolCalls.length,
    segmentCount: segments.length,
    ...(turnSegmentStart > 0 ? { turnSegmentStart } : {}),
  });

  // 关键不变量：原地重写 #streaming-msg 前必须先取消延迟 Markdown 定时器并清空 pendingText，
  // 防止旧定时器在重绘完成后把过期的 pendingText 二次拼到新内容末尾。
  streamingRenderScheduler.cancel();
  deps.composeState.pendingText = '';
  deps.setCurrentSessionRunningState?.(true);

  if (!deps.composeState.isGenerating || !activeStreamEl) {
    deps.logSessionDebug('stop-debug:resume-streaming-start', {
      sessionId: normalizedSessionId || null,
      source,
      isGenerating: !!deps.composeState.isGenerating,
      hasStreamingMessage: hasStreamingElement,
    });
    deps.startGenerating(source === 'snapshot' ? 'snapshot_reconcile' : 'resume_streaming');
  } else {
    deps.renderComposerRunState(true);
    deps.logSessionDebug('stop-debug:resume-streaming-reuse', {
      sessionId: normalizedSessionId || null,
      source,
      isGenerating: !!deps.composeState.isGenerating,
      sendHidden: !!deps.sendBtn?.hidden,
      abortHidden: !!deps.abortBtn?.hidden,
    });
    // 首字未到达（hasContent=false）时绝不清空泡内加载占位，避免把等待动画抹成空白气泡。
    if (hasContent) {
      deps.composeState.activeToolCalls.clear();
      if (segments.length === 0) {
        const bubble = typeof activeStreamEl.querySelector === 'function'
          ? activeStreamEl.querySelector('.msg-bubble')
          : document.querySelector('#streaming-msg .msg-bubble');
        if (bubble) (bubble as HTMLElement).innerHTML = '';
      }
    }
  }

  // 重连可能漏掉 assistant_started；恢复快照必须把两种服务端身份都绑定到原活气泡。
  deps.stampStreamingAssistantIdentity({
    sessionId: normalizedSessionId,
    messageId: payload?.messageId,
    assistantItemId: payload?.assistantItemId,
  });
  deps.syncCachedStreamingState(normalizedSessionId, (snapshot, message) => {
    snapshot.isRunning = true;
    snapshot.complete = false;
    if (typeof payload?.messageId === 'string' && payload.messageId) message.messageId = payload.messageId;
    if (typeof payload?.assistantItemId === 'string' && payload.assistantItemId) message.assistantItemId = payload.assistantItemId;
    if (typeof payload?.turnId === 'string' && payload.turnId) message.turnId = payload.turnId;
    if (runtimeId) message.runtimeId = runtimeId;
    if (streamSeq !== null) message.streamSeq = streamSeq;
    if (!message.firstResponseAt && (payload?.firstResponseAt || payload?.timestamp)) {
      message.firstResponseAt = payload.firstResponseAt || payload.timestamp;
    }
    // 服务端恢复载荷带 turnStartedAt 时用它校正起点（更早的值才覆盖，避免等待时长被算短）。
    const resumedTurnStartedAt = String(payload?.turnStartedAt || '').trim();
    if (resumedTurnStartedAt) markStreamingAssistantMessage(message, resumedTurnStartedAt);
    if (payload?.lastAppendedAt) {
      message.lastAppendedAt = payload.lastAppendedAt;
    } else if (!message.lastAppendedAt) {
      message.lastAppendedAt = message.firstResponseAt || message.timestamp || new Date().toISOString();
    }
    if (!hasContent) return;
    if (segments.length > 0) {
      message.segments = deepClone(segments);
    } else {
      const rebuiltSegments = [];
      if (text) rebuiltSegments.push({ type: 'text', text });
      for (const toolCall of toolCalls) {
        rebuiltSegments.push({
          type: 'tool_call',
          id: toolCall.id,
          name: toolCall.name,
          input: deepClone(toolCall.input),
          result: deepClone(toolCall.result),
          kind: toolCall.kind || null,
          meta: toolCall.meta ? deepClone(toolCall.meta) : null,
          done: toolCall.done !== false,
        });
      }
      message.segments = rebuiltSegments;
    }
  }, hasContent);

  if (hasContent) {
    if (segments.length > 0) {
      deps.renderStreamingSegments(segments);
      for (const segment of segments) {
        if (segment?.type !== 'tool_call' || !segment.id) continue;
        deps.composeState.activeToolCalls.set(segment.id, {
          id: segment.id,
          name: segment.name,
          input: segment.input,
          result: segment.result,
          kind: segment.kind || null,
          meta: segment.meta || null,
          done: segment.done !== false,
        });
      }
      deps.composeState.pendingText = '';
    } else {
      deps.composeState.pendingText = text;
      deps.flushRender();
      for (const tc of toolCalls) {
        deps.composeState.activeToolCalls.set(tc.id, {
          id: tc.id,
          name: tc.name,
          input: tc.input,
          result: tc.result,
          kind: tc.kind || null,
          meta: tc.meta || null,
          done: tc.done,
        });
        deps.appendToolCall(tc.id, tc.name, tc.input, tc.done, tc.kind || null, tc.meta || null);
        if (tc.done && tc.result) {
          deps.updateToolCall(tc.id, tc.result);
        }
      }
    }
  }

  deps.reconciler.recordCursor(normalizedSessionId, runtimeId || null, streamSeq);
  return true;
}
