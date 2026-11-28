// 将 /rebuild 的历史裁剪与回放规划提取到独立模块，避免继续堆积在 process-runner.ts。

export type RebuildAnchor = {
  clientMessageId: string | null;
  timestamp: string | null;
};

export type RebuildMessage = {
  role?: string;
  content?: unknown;
  retryAction?: unknown;
  toolCalls?: unknown;
  segments?: unknown;
  attachments?: unknown;
  clientMessageId?: unknown;
  timestamp?: unknown;
  [key: string]: unknown;
};

export type RebuildPlan = {
  rebuildAnchor: RebuildAnchor | null;
  // sourceHistory 对应本次规划读取到的 session.messages 浅拷贝。
  sourceHistory: RebuildMessage[];
  // anchoredHistory 既是 anchor 截断后的原始历史，也是当前实现里的 displayHistory。
  anchoredHistory: RebuildMessage[];
  // modelHistory 是给模型使用的过滤历史，不得回写污染 session.messages。
  modelHistory: RebuildMessage[];
  // retryInput 表示本次真正要重发给模型的 user turn。
  retryInput: RebuildMessage | null;
  // carryoverHistory 只能从 modelHistory 继续派生。
  carryoverHistory: RebuildMessage[];
};

type RebuildPlanOptions = {
  messages: RebuildMessage[];
  rebuildAnchor?: RebuildAnchor | null;
  limit?: number;
  messageTextForCarryover: (message: RebuildMessage | null | undefined) => string;
  stripToolDataForRetry: (message: RebuildMessage | null | undefined) => RebuildMessage | null;
};

function normalizeAnchorValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function normalizeRebuildAnchor(anchor: unknown): RebuildAnchor | null {
  if (!anchor || typeof anchor !== 'object') return null;
  const candidate = anchor as { clientMessageId?: unknown; timestamp?: unknown };
  const normalized = {
    clientMessageId: normalizeAnchorValue(candidate.clientMessageId),
    timestamp: normalizeAnchorValue(candidate.timestamp),
  };
  return normalized.clientMessageId || normalized.timestamp ? normalized : null;
}

// anchor 匹配优先 clientMessageId，回退 timestamp；这样能最大程度避免同秒多消息时的误匹配。
export function messageMatchesRebuildAnchor(message: RebuildMessage | null | undefined, rebuildAnchor: RebuildAnchor | null): boolean {
  if (!message || !rebuildAnchor) return false;
  // 一旦 anchor 自身带有 clientMessageId，就只按 clientMessageId 精确匹配，不能再回退 timestamp，
  // 否则同一时间戳下的其它消息会被误判为目标消息。
  if (rebuildAnchor.clientMessageId) {
    return normalizeAnchorValue(message.clientMessageId) === rebuildAnchor.clientMessageId;
  }
  if (rebuildAnchor.timestamp && normalizeAnchorValue(message.timestamp) === rebuildAnchor.timestamp) return true;
  return false;
}

function isRebuildVisibleHistoryMessage(
  message: RebuildMessage | null | undefined,
  messageTextForCarryover: (message: RebuildMessage | null | undefined) => string,
): boolean {
  if (!message || typeof message !== 'object') return false;
  if (message.role !== 'user' && message.role !== 'assistant') return false;
  if (message.retryAction) return false;
  const hasToolCalls = Array.isArray(message.toolCalls) && message.toolCalls.length > 0;
  if (hasToolCalls) return false;
  const segments = Array.isArray(message.segments) ? message.segments : [];
  if (segments.some((segment) => segment?.type && segment.type !== 'text')) return false;
  const text = messageTextForCarryover(message);
  const hasAttachments = Array.isArray(message.attachments) && message.attachments.length > 0;
  return !!text || hasAttachments;
}

function buildRebuildModelHistory(
  messages: RebuildMessage[],
  messageTextForCarryover: (message: RebuildMessage | null | undefined) => string,
  stripToolDataForRetry: (message: RebuildMessage | null | undefined) => RebuildMessage | null,
): RebuildMessage[] {
  return messages
    .filter((message) => isRebuildVisibleHistoryMessage(message, messageTextForCarryover))
    .map((message) => stripToolDataForRetry(message))
    .filter(Boolean) as RebuildMessage[];
}

function sliceHistoryThroughRebuildAnchor(messages: RebuildMessage[], rebuildAnchor: RebuildAnchor | null): RebuildMessage[] {
  if (!rebuildAnchor) return messages.slice();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (!messageMatchesRebuildAnchor(messages[index], rebuildAnchor)) continue;
    return messages.slice(0, index + 1);
  }
  // anchor 丢失时回退到完整历史，保证行为可继续，同时由上层日志记录这一事实。
  return messages.slice();
}

function buildCarryoverHistoryBeforeMessage(messages: RebuildMessage[], selectedMessage: RebuildMessage | null): RebuildMessage[] {
  if (!selectedMessage) return messages.slice();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const sameClientMessageId = normalizeAnchorValue(selectedMessage.clientMessageId)
      && normalizeAnchorValue(message?.clientMessageId)
      && normalizeAnchorValue(selectedMessage.clientMessageId) === normalizeAnchorValue(message.clientMessageId);
    const sameTimestamp = normalizeAnchorValue(selectedMessage.timestamp)
      && normalizeAnchorValue(message?.timestamp)
      && normalizeAnchorValue(selectedMessage.timestamp) === normalizeAnchorValue(message.timestamp);
    if (!sameClientMessageId && !sameTimestamp) continue;
    // carryoverHistory 只保留 anchor 之前的上下文，避免当前 user turn 被重复发送两次。
    return messages.slice(0, index);
  }
  return messages.slice();
}

export function planRebuildSession(options: RebuildPlanOptions): RebuildPlan {
  // sourceHistory 的唯一真源是 session.messages；这里仅做浅拷贝，避免后续派生误修改真源。
  const sourceHistory = Array.isArray(options.messages) ? options.messages.slice() : [];
  const rebuildAnchor = normalizeRebuildAnchor(options.rebuildAnchor);
  // anchoredHistory 同时承担当前实现里的 displayHistory：UI 回写必须保留原始回合顺序，不能退化成模型过滤视图。
  const anchoredHistory = sliceHistoryThroughRebuildAnchor(sourceHistory, rebuildAnchor);
  const historyLimit = Number.isFinite(options.limit) ? Number(options.limit) : 50;
  const modelHistory = buildRebuildModelHistory(
    anchoredHistory,
    options.messageTextForCarryover,
    options.stripToolDataForRetry,
  ).slice(-historyLimit);
  // retryInput 必须只从 modelHistory 中选择一次最终 user turn。
  const retryInput = modelHistory.length > 0
    ? [...modelHistory].reverse().find((message) => message?.role === 'user' && String(message?.content || '').trim()) || null
    : null;
  // carryoverHistory 必须基于 limit 截断后的 modelHistory 继续派生，避免上下文窗口与最终重试输入脱节。
  const carryoverHistory = buildCarryoverHistoryBeforeMessage(modelHistory, retryInput);
  return {
    rebuildAnchor,
    sourceHistory,
    anchoredHistory,
    modelHistory,
    retryInput,
    carryoverHistory,
  };
}
