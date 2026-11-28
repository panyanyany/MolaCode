// 会话消息窗口构建器：初始加载和侧边栏预览只克隆真正要发送的尾部消息。

import { appendRunningAssistantWithoutDuplicate } from './session-message-view';

type SessionLike = {
  messages?: unknown;
};

type BuildOptions = {
  recentCount?: number;
  /** 首屏工具数量软预算；至少保留最后两条完整消息，不能截断最新回复。 */
  toolCountBudget?: number;
  runningAssistant?: unknown;
  projectMessage?: (message: any) => unknown;
  beforeAttach?: (messages: unknown[]) => void;
};

type ResolveHistoryChunkRangeInput = {
  messages: unknown[] | undefined;
  loadedCount: number;
  /** 客户端消息区最旧一条消息的稳定身份；命中时优先按它定位分页边界。 */
  loadedAnchor?: unknown;
  chunkSize: number;
};

export type HistoryChunkRange = {
  start: number;
  end: number;
  /** 命中的锚点下标；未命中时为 null（例如会话被截断或重建后锚点已不存在）。 */
  anchorIndex: number | null;
};

// 稳定身份必须与客户端 `data-message-identity` 一致：clientMessageId 优先，其次 timestamp。
export function resolveMessageIdentity(message: unknown): string {
  const candidate = message as { clientMessageId?: unknown; timestamp?: unknown } | null | undefined;
  const clientMessageId = typeof candidate?.clientMessageId === 'string' ? candidate.clientMessageId.trim() : '';
  if (clientMessageId) return clientMessageId;
  return typeof candidate?.timestamp === 'string' ? candidate.timestamp.trim() : '';
}

/**
 * 计算一次历史分页要返回的半开区间。
 * 命中锚点时以“画面最旧一条消息”为边界，因此客户端上报的 loadedCount 与实际渲染窗口不一致也不会切错；
 * 锚点缺失或未命中（会话被截断/重建）时退回按 loadedCount 推算，保持旧客户端与旧快照的兼容行为。
 */
export function resolveHistoryChunkRange(input: ResolveHistoryChunkRangeInput): HistoryChunkRange {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const total = messages.length;
  const chunkSize = Math.max(0, Number(input.chunkSize) || 0);
  const anchor = typeof input.loadedAnchor === 'string' ? input.loadedAnchor.trim() : '';
  if (anchor) {
    // 身份可能重复（例如同毫秒的消息）；取最后一个匹配，宁可返回重叠让客户端去重，也不要留下空洞。
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (resolveMessageIdentity(messages[index]) !== anchor) continue;
      const end = Math.max(0, index);
      return { start: Math.max(0, end - chunkSize), end, anchorIndex: index };
    }
  }
  const loadedCount = Number.isFinite(input.loadedCount) ? Math.max(0, Number(input.loadedCount)) : 0;
  const end = Math.max(0, total - Math.min(total, loadedCount));
  return { start: Math.max(0, end - chunkSize), end, anchorIndex: null };
}

function normalizeRecentCount(value: number | undefined): number {
  // 只有省略参数或显式正无穷表示全量；非法输入必须暴露配置错误。
  if (value === undefined || value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`recentCount must be a non-negative integer or Infinity; received ${value}`);
  }
  return value;
}

/** 只调整连续尾窗边界，不裁剪消息；超预算的旧轨迹留给按锚点分页。 */
function limitWindowTools(messages: any[], budget: number): any[] {
  if (!Number.isInteger(budget) || budget < 0) throw new RangeError('toolCountBudget must be a non-negative integer');
  let start = messages.length, tools = 0;
  while (start > 0) {
    const message = messages[start - 1];
    const segmentCount = Array.isArray(message?.segments) ? message.segments.reduce((count: number, segment: any) =>
      count + (segment?.type === 'tool_call' ? 1 : segment?.type === 'tool_group' ? segment.items?.length || 0 : 0), 0) : 0;
    const nextTools = Math.max(message?.toolCalls?.length || 0, segmentCount);
    if (messages.length - start >= 2 && tools + nextTools > budget) break;
    tools += nextTools;
    start -= 1;
  }
  return messages.slice(start);
}

export function buildSessionMessageWindow(
  session: SessionLike,
  options: BuildOptions = {},
): { messages: unknown[]; totalCount: number } {
  const stored = Array.isArray(session?.messages) ? session.messages : [];
  const recentCount = normalizeRecentCount(options.recentCount);
  const runningAssistant = options.runningAssistant ?? null;
  const lastStored = stored.length > 0 ? stored[stored.length - 1] : undefined;
  const replaceProbe = appendRunningAssistantWithoutDuplicate(
    lastStored ? [lastStored] : [],
    runningAssistant,
  );
  const willAppend = !!runningAssistant && replaceProbe.length > (lastStored ? 1 : 0);

  // 总数必须和旧的全量 append 语义一致，否则 historyTotal / historyPending 会退化。
  const totalCount = stored.length + (willAppend ? 1 : 0);

  // 错误示范：slice(-0) 等于 slice(0)，会返回所有候选消息，必须提前返回空窗口。
  if (recentCount === 0) return { messages: [], totalCount };

  // 多取一条用于处理“运行中 assistant 替换最后一条历史”的情况，避免边界丢消息。
  const rawCount = Number.isFinite(recentCount)
    ? Math.min(stored.length, recentCount + 1)
    : stored.length;
  const rawWindow = rawCount > 0 ? stored.slice(stored.length - rawCount) : [];
  // 先合并运行态、选定真正发送的窗口，再投影/克隆；错误示范：额外那条巨大旧消息也先做 SHA/JSON。
  const candidates = appendRunningAssistantWithoutDuplicate(rawWindow, runningAssistant);
  const tail = Number.isFinite(recentCount) ? candidates.slice(-recentCount) : candidates;
  const window = options.toolCountBudget === undefined ? tail : limitWindowTools(tail, options.toolCountBudget);
  const projectedWindow = options.projectMessage ? window.map(options.projectMessage) : window;
  const messages = JSON.parse(JSON.stringify(projectedWindow));
  options.beforeAttach?.(messages);

  return {
    messages,
    totalCount,
  };
}
