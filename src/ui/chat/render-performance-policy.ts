export const RENDER_FRAME_BUDGET_MS = 16;
export const STREAMING_FLUSH_LOG_THRESHOLD_MS = 8;
export const STREAMING_RENDER_DELAY_TOLERANCE_MS = 50;
const FOREGROUND_RESYNC_BATCH_SIZE = 5;
const FOREGROUND_RESYNC_BATCH_DELAY_MS = 16;
const LARGE_RENDER_BATCH_SIZE = 15;
const MEDIUM_RENDER_BATCH_SIZE = 12;
const SMALL_RENDER_BATCH_SIZE = 10;
const LARGE_RENDER_BATCH_DELAY_MS = 24;
const MEDIUM_RENDER_BATCH_DELAY_MS = 20;
const SMALL_RENDER_BATCH_DELAY_MS = 16;

export interface MessageRenderBatchTuning {
  batchSize: number;
  batchDelay: number;
}

export function shouldLogSlowMessageRender(durationMs: number): boolean {
  return durationMs >= RENDER_FRAME_BUDGET_MS;
}

export function getMessageRenderBatchTuning(
  messageCount: number,
  loadContextReason: string | null | undefined,
): MessageRenderBatchTuning {
  // 前台会话恢复和活动会话刷新都直接影响交互，宁可多帧补齐，也不要单批长期占用主线程。
  if (loadContextReason === 'foreground_resync' || loadContextReason === 'active_session_refresh') {
    return {
      batchSize: FOREGROUND_RESYNC_BATCH_SIZE,
      batchDelay: FOREGROUND_RESYNC_BATCH_DELAY_MS,
    };
  }
  if (messageCount > 100) {
    return { batchSize: LARGE_RENDER_BATCH_SIZE, batchDelay: LARGE_RENDER_BATCH_DELAY_MS };
  }
  if (messageCount > 50) {
    return { batchSize: MEDIUM_RENDER_BATCH_SIZE, batchDelay: MEDIUM_RENDER_BATCH_DELAY_MS };
  }
  return { batchSize: SMALL_RENDER_BATCH_SIZE, batchDelay: SMALL_RENDER_BATCH_DELAY_MS };
}

/** 首批渲染的滚动模式：跟随最新消息贴底，或按记录的距底偏移保护阅读位置。 */
export type InitialRenderScrollMode = 'follow-bottom' | 'preserve-bottom-offset';

export interface ProgressiveRenderScrollTarget {
  /** 本批次插入前置历史后是否直接贴底；false 表示保持用户当前锚点。 */
  anchorToBottom: boolean;
  /** 本批次应写入的 scrollTop。 */
  scrollTop: number;
}

/** 重绘决策的输入：调用方只负责在清空 DOM 前采集一次现场状态。 */
export interface MessageRenderDecisionInput {
  /** 已确认消息区缺口时覆盖等价快照跳过；普通同步不设置。 */
  forceRender?: boolean;
  /** 消息区现有内容是否属于当前会话。 */
  sameSession: boolean;
  /** 消息区现有内容的指纹是否与本次快照一致。 */
  sameSnapshotKey: boolean;
  /** 消息区是否已经有渲染出来的消息节点。 */
  hasChildren: boolean;
  /** 消息区现有分批消息树是否已经渲染完成，取值见 `isMessageRenderComplete()`。 */
  renderComplete: boolean;
  /** 调用方是否要求保护用户阅读位置（completion/背景同步等）。 */
  preserveViewport: boolean;
  /** 应用统一的自动贴底意图，随用户滚动实时更新。 */
  autoScrollPinned: boolean;
  /** 几何近底兜底判定，阈值见 `AUTO_SCROLL_THRESHOLD_PX`。 */
  nearBottom: boolean;
  /** 明确上滚/定位后即使几何仍近底，也应保留当前视口。 */
  hasUserScrollIntent?: boolean;
}

export interface MessageRenderDecision {
  /** 同会话、同指纹且整棵树已渲染完成时才允许跳过重绘；分批中途必须继续渲染。 */
  skipRender: boolean;
  /** 用户是否仍在跟随最新消息。 */
  followBottom: boolean;
  /** 首批渲染的滚动模式。 */
  scrollMode: InitialRenderScrollMode;
}

/**
 * 重绘决策唯一入口：一次算出“是否跳过重绘 / 是否跟随最新消息 / 首批如何定位滚动”。
 * 发消息和流式增量会先把消息区撑高，滚动回调还没执行时几何位置就已经“不贴底”，
 * 所以跟随判断优先信任应用统一的自动贴底意图（`autoScrollPinned`），几何位置只作兜底。
 * 错误示范：在调用方重新比较 dataset 字段或各自判断一次贴底，会让同一规则出现两份真相，
 * 改动跳过条件时容易漏改一处，导致分批消息树被误跳过或被重复全量重绘。
 */
export function decideMessageRender(input: MessageRenderDecisionInput): MessageRenderDecision {
  // 已确认 DOM 缺口时，即使快照指纹没变，也必须允许重建消息树。
  const skipRender = !input.forceRender && input.sameSession
    && input.sameSnapshotKey
    && input.hasChildren
    && input.renderComplete;
  const followBottom = input.autoScrollPinned || (input.nearBottom && !input.hasUserScrollIntent);
  // 重建前后的 DOM 不是同一棵树，距底偏移无法表达“跟随最新消息”，必须在首批直接贴底。
  const scrollMode: InitialRenderScrollMode = (!input.preserveViewport || followBottom)
    ? 'follow-bottom'
    : 'preserve-bottom-offset';
  return { skipRender, followBottom, scrollMode };
}

/** 等价快照重绘跳过的判定输入；调用方负责在清空 DOM 前采集消息区 dataset 与会话归属。 */
export interface EquivalentSnapshotRenderInput {
  /** 快照目标会话是否就是当前会话。 */
  isCurrentSession: boolean;
  /** 消息区 DOM 归属会话是否与快照会话一致。 */
  sameRenderSession: boolean;
  /** 消息区 DOM 指纹是否与快照消息指纹一致。 */
  sameRenderKey: boolean;
  /** 快照消息条数；空快照需要走欢迎页/占位逻辑，不允许参与等价跳过。 */
  messageCount: number;
}

/**
 * 同会话且消息区 DOM 指纹与快照一致时允许跳过重绘，即使分批渲染尚未补齐：
 * 进行中的渐进渲染正在构建同一棵树，此时再启动全量重绘只会作废已有进度，
 * 并在队列尾部成倍放大数据集（典型现场见 foreground_resync 与 ws session-info 并发落地）。
 */
export function isEquivalentSnapshotRender(input: EquivalentSnapshotRenderInput): boolean {
  return input.isCurrentSession
    && input.sameRenderSession
    && input.sameRenderKey
    && input.messageCount > 0;
}

/**
 * 计算前置历史批次插入后的滚动目标。
 * 插入点位于视口上方，每批都必须修正滚动位置；跟随意图来自同一渲染轮次的用户操作。
 * 错误示范：按 `batchIndex % 10` 跳过分批修正以节省强制布局，会让连续多批视口向上漂移，
 * 再被下一次修正拉回，用户看到内容“回滚”到历史区域。
 */
export function resolveProgressiveRenderScrollTarget(input: {
  followBottom: boolean;
  prevScrollTop: number;
  prevHeight: number;
  scrollHeight: number;
  clientHeight: number;
}): ProgressiveRenderScrollTarget {
  if (input.followBottom) {
    return { anchorToBottom: true, scrollTop: input.scrollHeight - input.clientHeight };
  }
  return {
    anchorToBottom: false,
    scrollTop: input.prevScrollTop + (input.scrollHeight - input.prevHeight),
  };
}

export function shouldLogStreamingFlush(
  durationMs: number,
  finalize: boolean,
  flushCount: number,
): boolean {
  return finalize || flushCount === 1 || durationMs >= STREAMING_FLUSH_LOG_THRESHOLD_MS;
}

export function isStreamingRenderDelayExcessive(
  actualDelayMs: number,
  requestedDelayMs: number,
): boolean {
  return actualDelayMs - requestedDelayMs >= STREAMING_RENDER_DELAY_TOLERANCE_MS;
}

export interface FingerprintableMessage {
  role?: unknown;
  status?: unknown;
  format?: unknown;
  messageId?: unknown;
  content?: unknown;
  clientMessageId?: unknown;
  deliveryStatus?: unknown;
  deliveryError?: unknown;
  timestamp?: unknown;
  segments?: unknown;
  attachments?: unknown;
  toolCalls?: unknown;
  retryAction?: unknown;
  turnStartedAt?: unknown;
  firstResponseAt?: unknown;
  lastAppendedAt?: unknown;
  completedAt?: unknown;
  model?: unknown;
  displayModel?: unknown;
  agent?: unknown;
}

function appendStructuredFnv(initialHash: number, value: unknown): number {
  let hash = initialHash;
  const appendText = (text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
  };
  /** 带类型标记的结构化 FNV；类型/长度边界可避免 "a,b" 与 ["a,b"] 碰撞。 */
  const appendValue = (current: unknown, depth = 0): void => {
    if (current == null) {
      appendText(current === null ? 'n' : 'u');
      return;
    }
    if (typeof current === 'string') {
      appendText(`s${current.length}:`);
      appendText(current);
      return;
    }
    if (typeof current === 'number' || typeof current === 'boolean' || typeof current === 'bigint') {
      appendText(`${typeof current}:${String(current)};`);
      return;
    }
    if (depth >= 8) {
      // 会话消息不会合法出现更深结构；兜底序列化只保护极端旧数据，正常路径不分配大字符串。
      appendText(`deep:${JSON.stringify(current)}`);
      return;
    }
    if (Array.isArray(current)) {
      appendText(`a${current.length}[`);
      current.forEach((item) => appendValue(item, depth + 1));
      appendText(']');
      return;
    }
    if (typeof current !== 'object') {
      appendText(`x${String(current)};`);
      return;
    }
    // 错误示范：localeCompare 会受 ICU/locale 影响；指纹排序必须跨环境稳定。
    const entries = Object.entries(current as Record<string, unknown>).sort(([left], [right]) => (
      left < right ? -1 : left > right ? 1 : 0
    ));
    appendText(`o${entries.length}{`);
    entries.forEach(([key, item]) => {
      appendText(`k${key}:`);
      appendValue(item, depth + 1);
    });
    appendText('}');
  };
  appendValue(value, 0);
  return hash;
}

/** 计算单条消息的结构化 FNV 指纹（含 status/messageId/turnStartedAt/format，避免终态切换被误判等价）。 */
export function createSingleMessageFingerprint(message: FingerprintableMessage): string {
  let hash = 2166136261;
  hash = appendStructuredFnv(hash, message.role);
  hash = appendStructuredFnv(hash, message.status);
  hash = appendStructuredFnv(hash, message.format);
  hash = appendStructuredFnv(hash, message.messageId);
  hash = appendStructuredFnv(hash, message.clientMessageId || message.timestamp);
  hash = appendStructuredFnv(hash, message.deliveryStatus);
  hash = appendStructuredFnv(hash, message.deliveryError);
  hash = appendStructuredFnv(hash, message.content);
  hash = appendStructuredFnv(hash, message.segments || []);
  hash = appendStructuredFnv(hash, message.attachments || []);
  hash = appendStructuredFnv(hash, message.toolCalls || []);
  hash = appendStructuredFnv(hash, message.retryAction || null);
  hash = appendStructuredFnv(hash, message.turnStartedAt);
  hash = appendStructuredFnv(hash, message.firstResponseAt);
  hash = appendStructuredFnv(hash, message.lastAppendedAt);
  hash = appendStructuredFnv(hash, message.completedAt);
  hash = appendStructuredFnv(hash, message.model);
  hash = appendStructuredFnv(hash, message.displayModel);
  hash = appendStructuredFnv(hash, message.agent);
  return String(hash >>> 0);
}

/** 由单条消息指纹 O(N) 聚合整表快照指纹，避免调用链多次重算大工具正文。 */
export function combineMessageFingerprints(itemFingerprints: readonly string[]): string {
  let hash = 2166136261;
  for (let i = 0; i < itemFingerprints.length; i += 1) {
    hash = appendStructuredFnv(hash, itemFingerprints[i]);
  }
  return `${itemFingerprints.length}:${hash >>> 0}`;
}

/** 单次遍历同时产出逐条指纹与整表快照指纹，供 manager -> message-renderer -> VirtualMessageList 共享复用。 */
export function createMessageFingerprints(messages: readonly FingerprintableMessage[]): {
  snapshotKey: string;
  itemFingerprints: string[];
} {
  const itemFingerprints = messages.map((message) => createSingleMessageFingerprint(message));
  return {
    snapshotKey: combineMessageFingerprints(itemFingerprints),
    itemFingerprints,
  };
}

export function createMessageRenderFingerprint(messages: readonly FingerprintableMessage[]): string {
  // 指纹只留在内存中，用于避免等价快照重复清空并重绘消息列表。
  // 直接遍历结构而不是 JSON.stringify：巨型 tool log 每次 stringify 都会产生数 MB 临时字符串并阻塞主线程。
  return createMessageFingerprints(messages).snapshotKey;
}
