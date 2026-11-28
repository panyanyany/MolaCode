// 流式气泡诊断专用摘要与负载构造：只输出计数与状态，不输出任何消息原文。
import type { AssistantSegment } from './types';

export type StreamingSegmentDebugSummary = {
  /** 顶层段数量（工具组按 1 段计），可与气泡 DOM 的 `.msg-segment` 数量直接对齐。 */
  segmentCount: number;
  /** 展开后的文字段数量：工具组内部的文字段也会计入。 */
  textSegmentCount: number;
  /** 展开后的文字字符总数；只取长度，原文不进入日志。 */
  textCharacterCount: number;
  /** 展开后的工具调用数量：工具组按实际工具条目统计，不按 1 个组计。 */
  toolCallCount: number;
  /** 展开后的 runtime activity 数量。 */
  runtimeActivityCount: number;
};

export type StreamingBubbleDebugSummary = StreamingSegmentDebugSummary & {
  hasTextSegment: boolean;
};

/** 流式调试负载的公共定位字段：会话与当前气泡 ID，用于把同一轮事件串起来。 */
export type StreamingDebugTarget = {
  sessionId: string | null;
  bubbleId: string | null;
};

/** 全零摘要工厂：避免各处手写零值对象，也避免用“汇总空数组”这种隐式写法取值。 */
export function createEmptyStreamingSegmentDebugSummary(): StreamingSegmentDebugSummary {
  return {
    segmentCount: 0,
    textSegmentCount: 0,
    textCharacterCount: 0,
    toolCallCount: 0,
    runtimeActivityCount: 0,
  };
}

// 汇总待渲染 segments，工具组折叠仍按实际工具数量统计，便于定位文字被工具段覆盖。
export function summarizeStreamingSegmentsForDebug(
  segments: AssistantSegment[] | null | undefined,
): StreamingSegmentDebugSummary {
  const summary = createEmptyStreamingSegmentDebugSummary();
  if (!Array.isArray(segments)) return summary;
  segments.forEach((segment) => {
    summary.segmentCount += 1;
    if (segment?.type === 'text') {
      summary.textSegmentCount += 1;
      summary.textCharacterCount += String(segment.text || '').length;
    }
    if (segment?.type === 'tool_call') summary.toolCallCount += 1;
    if (segment?.type === 'runtime_activity') summary.runtimeActivityCount += 1;
    // 工具组沿用既有口径：组内文字、工具和 runtime 段展开累计，只有 segmentCount 记顶层数量。
    const items = (segment as { items?: AssistantSegment[] } | undefined)?.items;
    if (Array.isArray(items)) {
      const groupSummary = summarizeStreamingSegmentsForDebug(items);
      summary.textSegmentCount += groupSummary.textSegmentCount;
      summary.textCharacterCount += groupSummary.textCharacterCount;
      summary.toolCallCount += groupSummary.toolCallCount;
      summary.runtimeActivityCount += groupSummary.runtimeActivityCount;
    }
  });
  return summary;
}

// 读取当前流式气泡 DOM 的段数量；rawText 只取长度，不进入日志内容。
export function summarizeStreamingBubbleForDebug(bubble: Element | null | undefined): StreamingBubbleDebugSummary {
  const nodes = (selector: string): Element[] => Array.from(bubble?.querySelectorAll(selector) || []);
  const textNodes = nodes('.msg-segment-text') as HTMLElement[];
  const textCharacterCount = textNodes.reduce((total, node) => {
    return total + String(node?.dataset?.rawText ?? node?.textContent ?? '').length;
  }, 0);
  const summary = createEmptyStreamingSegmentDebugSummary();
  summary.segmentCount = nodes('.msg-segment').length;
  summary.textSegmentCount = textNodes.length;
  summary.textCharacterCount = textCharacterCount;
  summary.toolCallCount = nodes('.tool-call').length;
  summary.runtimeActivityCount = nodes('.runtime-activity').length;
  return { ...summary, hasTextSegment: textNodes.length > 0 };
}

/** 文字进队事件负载：`text-render-scheduled` 与 `text-render-schedule-skipped` 共用同一形状便于对比。 */
export function buildTextRenderScheduleDebugPayload(input: StreamingDebugTarget & {
  hasTextSegment: boolean;
  existingTextLength: number;
  pendingTextLength: number;
  delayMs?: number | null;
}): Record<string, unknown> {
  return {
    sessionId: input.sessionId,
    bubbleId: input.bubbleId,
    hasTextSegment: input.hasTextSegment,
    existingTextLength: input.existingTextLength,
    pendingTextLength: input.pendingTextLength,
    delayMs: input.delayMs ?? null,
  };
}

/** 文字 flush 事件负载：start 传 `pendingTextLength`，done 传 `textLength`，另一个字段为 null。 */
export function buildTextFlushDebugPayload(input: StreamingDebugTarget & {
  finalize: boolean;
  bubble: Element | null;
  pendingTextLength?: number | null;
  textLength?: number | null;
}): Record<string, unknown> {
  return {
    sessionId: input.sessionId,
    bubbleId: input.bubbleId,
    finalize: input.finalize,
    pendingTextLength: input.pendingTextLength ?? null,
    textLength: input.textLength ?? null,
    bubble: summarizeStreamingBubbleForDebug(input.bubble),
  };
}

/** 气泡全量重建开始负载：记录重建前的 DOM 与即将写入的 segments。 */
export function buildStreamingSegmentsRenderStartDebugPayload(input: StreamingDebugTarget & {
  pendingTextLength: number;
  bubble: Element | null;
  nextSegments: AssistantSegment[] | null;
}): Record<string, unknown> {
  return {
    sessionId: input.sessionId,
    bubbleId: input.bubbleId,
    pendingTextLength: input.pendingTextLength,
    before: summarizeStreamingBubbleForDebug(input.bubble),
    next: summarizeStreamingSegmentsForDebug(input.nextSegments),
  };
}

/** 气泡全量重建完成负载：与 start 的 `before` 对比即可判断文字是否被清空。 */
export function buildStreamingSegmentsRenderDoneDebugPayload(input: StreamingDebugTarget & {
  bubble: Element | null;
}): Record<string, unknown> {
  return {
    sessionId: input.sessionId,
    bubbleId: input.bubbleId,
    after: summarizeStreamingBubbleForDebug(input.bubble),
  };
}
