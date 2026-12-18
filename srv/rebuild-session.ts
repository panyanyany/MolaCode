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
  sourceMessageId?: string;
  // 原始前缀仅供校验回答所依赖的题目，不能直接作为模型输入。
  rawPrefix: RebuildMessage[];
  // carryoverHistory 只能从 modelHistory 继续派生。
  carryoverHistory: RebuildMessage[];
};

type RebuildPlanOptions = {
  messages: RebuildMessage[];
  rebuildAnchor?: unknown;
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
  // 显式 ID 类型错误时不能降级为同时间戳匹配，避免选中另一条用户消息。
  if (candidate.clientMessageId != null && typeof candidate.clientMessageId !== 'string') return null;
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

/** 先定位原始用户消息，再投影历史，避免缺少时间戳或正文相同的消息被重复发送。 */
export function planRebuildSession(options: RebuildPlanOptions): RebuildPlan {
  const sourceHistory = Array.isArray(options.messages) ? options.messages.slice() : [];
  const rebuildAnchor = normalizeRebuildAnchor(options.rebuildAnchor);
  let target = -1;
  for (let index = sourceHistory.length - 1; index >= 0; index--) {
    const message = sourceHistory[index];
    if (message?.role !== 'user') continue;
    // 只有省略或 null 才能默认取末条用户消息，空对象和空白字段均属于失效的显式选择。
    if (options.rebuildAnchor != null && !messageMatchesRebuildAnchor(message, rebuildAnchor)) continue;
    // 旧消息的时间戳或异常重复的客户端 ID 无法唯一定位时，不替用户挑选其中一条。
    if (target >= 0) {
      target = -1;
      break;
    }
    target = index;
    if (options.rebuildAnchor == null) break;
  }

  // 显式锚点失效时返回空计划。调用方会在关闭旧线程、修改网站历史之前终止操作。
  const anchoredHistory = rebuildAnchor && target >= 0 ? sourceHistory.slice(0, target + 1) : sourceHistory.slice();
  const projected = target < 0 ? null : options.stripToolDataForRetry(sourceHistory[target]);
  const retryInput = projected && (options.messageTextForCarryover(projected)
    || (Array.isArray(projected.attachments) && projected.attachments.length)) ? projected : null;
  if (!retryInput) return { sourceHistory, rebuildAnchor, anchoredHistory, retryInput, rawPrefix: [], modelHistory: [], carryoverHistory: [] };

  // 清理规则由共享投影维护。即使同条消息含工具，也必须先提取其中的正文和已结束的问答。
  const sourceMessageId = normalizeAnchorValue(sourceHistory[target].messageId) ?? undefined;
  const rawPrefix = sourceHistory.slice(0, target);
  const history = rawPrefix
    .map(message => options.stripToolDataForRetry(message))
    .filter((message): message is RebuildMessage => !!message);
  // 兼容显式限制条数的调用方，生产入口由统一的 token 预算决定窗口。
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.floor(Number(options.limit))) : history.length + 1;
  const carryoverHistory = history.slice(Math.max(0, history.length + 1 - limit));
  return { sourceHistory, rebuildAnchor, anchoredHistory, retryInput, sourceMessageId, rawPrefix, modelHistory: [...carryoverHistory, retryInput], carryoverHistory };
}
