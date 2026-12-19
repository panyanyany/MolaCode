import { deepClone } from '../utils';

import type { AssistantSegment, ChatMessage } from '../ui/chat/types';

interface HistoryWindowPayload {
  sessionId?: string;
  isRunning?: boolean;
  historyPending?: boolean;
  historyTotal?: number;
  historyBuffered?: number;
  historyRemaining?: number;
}

type MergeAssistantMessageFields = (target: ChatMessage, incoming: ChatMessage) => void;

export function stringifyAssistantSegments(message: ChatMessage | null | undefined): string {
  if (Array.isArray(message?.segments) && message.segments.length > 0) {
    return message.segments
      .map((segment: AssistantSegment) => {
        if (segment?.type === 'text') return segment.text || '';
        if (segment?.type === 'tool_call') return JSON.stringify({
          id: segment.id || '',
          name: segment.name || '',
          input: segment.input ?? null,
          result: segment.result ?? null,
        });
        return JSON.stringify(segment || null);
      })
      .join('\n');
  }
  return String(message?.content || '');
}

function summarizeMessage(message: ChatMessage | null): Record<string, unknown> | null {
  if (!message) return null;
  const text = stringifyAssistantSegments(message);
  return {
    role: message.role || null,
    contentLength: String(message.content || '').length,
    segmentCount: Array.isArray(message.segments) ? message.segments.length : 0,
    toolCallCount: Array.isArray(message.toolCalls) ? message.toolCalls.length : 0,
    textHash: `${text.length}:${text.slice(0, 24)}:${text.slice(-24)}`,
    timestamp: message.timestamp || null,
    firstResponseAt: message.firstResponseAt || null,
    lastAppendedAt: message.lastAppendedAt || null,
  };
}

export function summarizeHistoryCriticalMessages(messages: ChatMessage[]): Record<string, unknown> {
  const normalized = Array.isArray(messages) ? messages : [];
  const assistantMessages = normalized.filter((message) => message?.role === 'assistant');
  const userMessages = normalized.filter((message) => message?.role === 'user');
  const lastMessage = normalized.length > 0 ? normalized[normalized.length - 1] : null;
  const lastAssistant = assistantMessages.length > 0 ? assistantMessages[assistantMessages.length - 1] : null;
  return {
    messageCount: normalized.length,
    assistantCount: assistantMessages.length,
    userCount: userMessages.length,
    lastMessage: summarizeMessage(lastMessage),
    lastAssistant: summarizeMessage(lastAssistant),
  };
}

export function assistantMessagesLookSame(a: ChatMessage | null | undefined, b: ChatMessage | null | undefined): boolean {
  if (!a || !b || a.role !== 'assistant' || b.role !== 'assistant') return false;
  const aText = stringifyAssistantSegments(a).trim();
  const bText = stringifyAssistantSegments(b).trim();
  if (!aText || !bText) return false;
  return aText === bText || aText.startsWith(bText) || bText.startsWith(aText);
}

function messagesHaveSameIdentity(a: ChatMessage | null | undefined, b: ChatMessage | null | undefined): boolean {
  if (!a || !b || a.role !== b.role) return false;
  if (a.messageId && b.messageId) return a.messageId === b.messageId;
  if (a.clientMessageId && b.clientMessageId) return a.clientMessageId === b.clientMessageId;
  if (a.timestamp && b.timestamp && a.timestamp === b.timestamp) return true;
  if (a.role === 'assistant') return assistantMessagesLookSame(a, b);
  return String(a.content || '') === String(b.content || '');
}

/**
 * 合并重叠窗口内的单条消息：始终以服务端新到达的 `incoming` 为权威基准，再用本地 `cached` 补齐缺失字段。
 * 反例（F-01）：曾以 `(cached, incoming)` 反向调用 `mergeAssistantMessageFields`，导致终态尾窗合入含
 * `status: 'streaming'` 的本地缓存后永久卡在 `streaming` 并丢失 `modelSource`/`usage`/`error`/`meta`。
 */
function mergeMessageFields(
  cached: ChatMessage | null | undefined,
  incoming: ChatMessage | null | undefined,
  mergeAssistantMessageFields: MergeAssistantMessageFields,
  isTerminalSnapshot: boolean,
): ChatMessage {
  if (!incoming || typeof incoming !== 'object') return deepClone(cached);
  if (!cached || typeof cached !== 'object') return deepClone(incoming);
  if (cached.role === 'assistant' && incoming.role === 'assistant') {
    const merged = deepClone(incoming);
    // 终态快照遇到本地旧 streaming 占位时，只继承缺失的计时戳，绝不让未完成流式正文/工具覆盖权威终态内容。
    if (isTerminalSnapshot && incoming.status !== 'streaming' && cached.status === 'streaming') {
      if (!merged.turnStartedAt && cached.turnStartedAt) merged.turnStartedAt = cached.turnStartedAt;
      if (!merged.firstResponseAt && cached.firstResponseAt) merged.firstResponseAt = cached.firstResponseAt;
      if (!merged.lastAppendedAt && cached.lastAppendedAt) merged.lastAppendedAt = cached.lastAppendedAt;
      return merged;
    }
    mergeAssistantMessageFields(merged, cached);
    return merged;
  }
  return {
    ...cached,
    ...deepClone(incoming),
    role: incoming.role ?? cached.role,
    content: incoming.content ?? cached.content,
    attachments: Array.isArray(incoming.attachments) ? deepClone(incoming.attachments) : cached.attachments,
    timestamp: incoming.timestamp || cached.timestamp,
    clientMessageId: incoming.clientMessageId || cached.clientMessageId,
  };
}

function findHistoryWindowOverlap(cachedMessages: ChatMessage[], incomingMessages: ChatMessage[]): number {
  const max = Math.min(cachedMessages.length, incomingMessages.length);
  // Server windows are small recent-message slices, so this backtracking match stays cheap and simple.
  for (let size = max; size > 0; size -= 1) {
    let matched = true;
    for (let offset = 0; offset < size; offset += 1) {
      if (!messagesHaveSameIdentity(cachedMessages[cachedMessages.length - size + offset], incomingMessages[offset])) {
        matched = false;
        break;
      }
    }
    if (matched) return size;
  }
  return 0;
}

export type CachedHistoryMergeResult = { messages: ChatMessage[]; bodySource: 'incoming' | 'cached' };

/** 正文来源随合并结果显式返回，调用方不应依赖数组引用来推断来源。 */
export function mergeCachedHistoryWindowResult(
  payload: HistoryWindowPayload,
  messages: ChatMessage[],
  cachedMessages: ChatMessage[],
  mergeAssistantMessageFields: MergeAssistantMessageFields,
): CachedHistoryMergeResult {
  if (!payload?.sessionId || !payload?.historyPending) return { messages, bodySource: 'incoming' };
  const incomingMessages = Array.isArray(messages) ? messages : [];
  const normalizedCachedMessages = Array.isArray(cachedMessages) ? cachedMessages : [];
  if (normalizedCachedMessages.length < incomingMessages.length) {
    return { messages: incomingMessages, bodySource: 'incoming' };
  }

  let baseCached = normalizedCachedMessages;
  let overlap = findHistoryWindowOverlap(baseCached, incomingMessages);
  // 若本地缓存末尾是尚未落盘的流式占位助手消息（身份与终态不同），剥离该尾部流式占位后再做重叠对齐，
  // 避免终态尾窗因占位不匹配而无法合入长缓存。
  if (!overlap && baseCached.length > 1) {
    const tail = baseCached[baseCached.length - 1];
    if (tail?.role === 'assistant' && tail.status === 'streaming') {
      const withoutStreamingTail = baseCached.slice(0, -1);
      const retryOverlap = findHistoryWindowOverlap(withoutStreamingTail, incomingMessages);
      if (retryOverlap > 0) {
        baseCached = withoutStreamingTail;
        overlap = retryOverlap;
      }
    }
  }
  if (!overlap) {
    // 历史仍在分页时，无法对齐的短窗口不能抹掉已经加载的较长历史。
    return { messages: normalizedCachedMessages, bodySource: 'cached' };
  }

  const isTerminalSnapshot = payload.isRunning === false;
  const prefix = baseCached.slice(0, baseCached.length - overlap);
  const mergedOverlap = incomingMessages.slice(0, overlap).map((incoming, index) => (
    mergeMessageFields(
      baseCached[baseCached.length - overlap + index],
      incoming,
      mergeAssistantMessageFields,
      isTerminalSnapshot,
    )
  ));
  const appended = incomingMessages.slice(overlap);
  const merged = prefix.concat(mergedOverlap, appended);
  return { messages: merged, bodySource: 'incoming' };
}

export function mergeCachedHistoryWindow(
  payload: HistoryWindowPayload,
  messages: ChatMessage[],
  cachedMessages: ChatMessage[],
  mergeAssistantMessageFields: MergeAssistantMessageFields,
): ChatMessage[] {
  return mergeCachedHistoryWindowResult(payload, messages, cachedMessages, mergeAssistantMessageFields).messages;
}
