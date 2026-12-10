/**
 * 虚拟化聊天列表的纯辅助函数：稳定业务身份、全局唯一 Key、视口间距与冷开总高度估值。
 * 拆出纯函数以保持 VirtualMessageList 类职责单一、行数可控。
 */

import { estimateDeferredMessageHeight } from './deferred-message-policy';
import type { ChatMessage } from './types';

/** 提取单条消息的稳定业务身份（与 data-message-identity 及服务端分页锚点口径一致）。 */
export function resolveLogicalMessageIdentity(message: ChatMessage | null | undefined): string {
  const clientId = typeof message?.clientMessageId === 'string' ? message.clientMessageId.trim() : '';
  if (clientId) return clientId;
  const timestamp = typeof message?.timestamp === 'string' ? message.timestamp.trim() : '';
  if (timestamp) return timestamp;
  return '';
}

/** 为整份消息数组生成确定性且全局唯一的虚拟行 key（重复毫秒时间戳自动追加序号后缀）。 */
export function buildMessageKeys(messages: readonly ChatMessage[]): string[] {
  const seen = new Map<string, number>();
  return messages.map((message, index) => {
    const role = String(message?.role || 'msg');
    const messageId = typeof message?.messageId === 'string' ? message.messageId.trim() : '';
    const identity = resolveLogicalMessageIdentity(message);
    const base = messageId
      ? `mid:${messageId}`
      : identity
        ? `id:${role}:${identity}`
        : `idx:${role}:${index}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}#${count}`;
  });
}

/** 视口断点对应的行间距（px），与 CSS 保持一致。 */
export function defaultGapForViewport(): number {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(max-width: 768px)').matches) {
    return 8;
  }
  return 10;
}

/** 估算冷开阶段列表总高度，用于提前设定 initialOffset 与舞台高度，避免首帧白白渲染并立即卸载顶部旧消息。 */
export function estimateInitialVirtualTotalHeight(messages: readonly ChatMessage[], gap: number): number {
  if (messages.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < messages.length; i += 1) {
    total += estimateDeferredMessageHeight(messages[i]);
    if (i > 0) total += gap;
  }
  return total;
}

/** 计算首次创建虚拟器时的估算初始滚动偏移（优先逻辑锚点，其次距底偏移，最后滚到底部）。 */
export function computeInitialVirtualScrollOffset(params: {
  messages: readonly ChatMessage[];
  itemKeys: readonly string[];
  gap: number;
  viewportHeight: number;
  estimatedTotal: number;
  preserveAnchor?: { key: string; offsetTop: number } | null;
  preserveBottomOffset?: number | null;
  scrollToEnd?: boolean;
}): number {
  const {
    messages,
    itemKeys,
    gap,
    viewportHeight,
    estimatedTotal,
    preserveAnchor,
    preserveBottomOffset,
    scrollToEnd,
  } = params;
  const anchorIndex = preserveAnchor?.key ? itemKeys.indexOf(preserveAnchor.key) : -1;
  if (anchorIndex >= 0 && preserveAnchor) {
    const beforeAnchorHeight = anchorIndex > 0
      ? estimateInitialVirtualTotalHeight(messages.slice(0, anchorIndex), gap) + gap
      : 0;
    return Math.max(0, Math.round(beforeAnchorHeight - preserveAnchor.offsetTop));
  }
  if (typeof preserveBottomOffset === 'number' && Number.isFinite(preserveBottomOffset)) {
    return Math.max(0, Math.round(estimatedTotal - preserveBottomOffset));
  }
  if (scrollToEnd !== false && messages.length > 0) {
    return Math.max(0, Math.round(estimatedTotal - viewportHeight));
  }
  return 0;
}

/** 过滤待前置插入的历史消息（按稳定业务身份去重），返回真正需要插入的数组与跳过条数。 */
export function filterPrependMessages(
  olderMessages: readonly ChatMessage[],
  existingIdentities: Iterable<string>,
): { toPrepend: ChatMessage[]; skippedCount: number } {
  const existing = new Set(existingIdentities);
  const toPrepend: ChatMessage[] = [];
  let skippedCount = 0;
  for (const message of olderMessages) {
    const identity = resolveLogicalMessageIdentity(message);
    if (identity && existing.has(identity)) {
      skippedCount += 1;
      continue;
    }
    if (identity) existing.add(identity);
    toPrepend.push(message);
  }
  return { toPrepend, skippedCount };
}

/** 将需要保活的活跃问答助手消息索引并入当前视口渲染索引集合。 */
export function mergePinnedAssistantIndexes(
  baseIndexes: readonly number[],
  messages: readonly ChatMessage[],
  pinnedAssistantIds: ReadonlySet<string>,
): number[] {
  if (pinnedAssistantIds.size === 0) return [...baseIndexes];
  const merged = new Set(baseIndexes);
  for (let index = 0; index < messages.length; index += 1) {
    const messageId = typeof messages[index]?.messageId === 'string'
      ? String(messages[index].messageId).trim()
      : '';
    if (messageId && pinnedAssistantIds.has(messageId)) {
      merged.add(index);
    }
  }
  return [...merged].sort((a, b) => a - b);
}
