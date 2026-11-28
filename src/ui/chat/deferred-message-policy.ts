import type { ChatMessage } from './types';

/** 超过该数量才启用轻量占位；小会话保持一次性同步渲染，避免额外机制拖慢常见路径。 */
export const DEFERRED_RENDER_MESSAGE_THRESHOLD = 48;
/** 最新消息始终完整渲染，保证发消息、贴底和流式更新走既有稳定路径。 */
export const DEFERRED_RENDER_FULL_TAIL_COUNT = 24;

export interface DeferredMessageRenderInput {
  index: number;
  total: number;
}

/**
 * 判断旧消息是否先渲染成占位。
 * 这不是删除消息：占位仍保留稳定身份和估算高度，滚动接近时再替换为完整 DOM。
 */
export function shouldDeferMessageRender({ index, total }: DeferredMessageRenderInput): boolean {
  return total >= DEFERRED_RENDER_MESSAGE_THRESHOLD
    && index < total - DEFERRED_RENDER_FULL_TAIL_COUNT;
}

/**
 * 统计本轮计划占位的消息数。
 * 统计必须是渲染前的计划值；边渲染边累加会在渐进补齐中途输出误导性的中间值。
 */
export function countDeferredMessageRender(messages: ChatMessage[]): number {
  const total = Array.isArray(messages) ? messages.length : 0;
  return messages.reduce((count, _message, index) => (
    shouldDeferMessageRender({ index, total }) ? count + 1 : count
  ), 0);
}

/** 估算占位高度，让滚动条和锚点在完整 DOM 替换前后保持在同一数量级。 */
export function estimateDeferredMessageHeight(message: ChatMessage | null | undefined): number {
  const contentLength = String(message?.content || '').length;
  const segmentCount = Array.isArray(message?.segments)
    ? message.segments.length
    : Array.isArray(message?.toolCalls)
      ? message.toolCalls.length
      : 0;
  const attachmentCount = Array.isArray(message?.attachments) ? message.attachments.length : 0;
  const estimated = 96
    + Math.ceil(contentLength / 72) * 22
    + segmentCount * 88
    + attachmentCount * 120;
  return Math.max(96, Math.min(6000, estimated));
}
