import { deepClone } from '../utils';
import { resolveSnapshotWritePolicy, type SnapshotWriteSnapshot } from './snapshot-write-policy';

// 历史窗口快照只声明合并逻辑实际消费的字段，避免把 WebSocket 消息全量锁死在策略层。
export type HistoryWindowSnapshot = SnapshotWriteSnapshot
  & Pick<import('./session-cache-types').CachedSessionSnapshot, 'notificationVersion' | 'readVersion' | 'hasUnread'>;
export type SnapshotBodyPreservationReason = 'lossy_preview' | 'history_window';
const snapshotBodyPreservationReasons = new WeakMap<object, SnapshotBodyPreservationReason>();

/** 规范化阶段可能先合并消息窗口；用弱引用把来源证明带到紧随其后的缓存写入，不污染协议或落盘对象。 */
export function markSnapshotBodyPreservationReason<T extends object>(
  snapshot: T,
  reason: SnapshotBodyPreservationReason | null,
): T {
  if (reason) snapshotBodyPreservationReasons.set(snapshot, reason);
  return snapshot;
}

export function getMarkedSnapshotBodyPreservationReason(
  snapshot: object,
): SnapshotBodyPreservationReason | null {
  return snapshotBodyPreservationReasons.get(snapshot) ?? null;
}

/** 保留旧正文时同步保留其可确认的版本，不能把新窗口的版本贴上去。 */
export function retainedBodyReadState(previous: HistoryWindowSnapshot, incoming: HistoryWindowSnapshot) {
  if (previous.notificationVersion == null && incoming.notificationVersion == null) return {};
  return { notificationVersion: previous.notificationVersion, readVersion: previous.readVersion, hasUnread: previous.hasUnread };
}

/** 正文被保留时，其资格投影和版本必须与正文同源。 */
function retainedBodyProjection(previous: HistoryWindowSnapshot) {
  return {
    projection: previous.projection,
    authoritative: previous.authoritative,
    preloadOnly: previous.preloadOnly,
    replaceMessages: previous.replaceMessages,
    updated: previous.updated,
    eventSequence: previous.eventSequence,
  };
}

function messageCount(snapshot: HistoryWindowSnapshot | null | undefined): number {
  return Array.isArray(snapshot?.messages) ? snapshot.messages.length : 0;
}

function finiteNumber(value: unknown): number | null {
  return Number.isFinite(value) ? Number(value) : null;
}

// authoritative 与 replaceMessages 表示服务端要求替换客户端窗口，禁止再用旧缓存回填。
export function shouldReplaceHistoryWindow(snapshot: HistoryWindowSnapshot | null | undefined): boolean {
  return resolveSnapshotWritePolicy(snapshot).replaceMessages;
}

/** 更新 preview 可替换旧 preview；仅当版本倒退时才保留旧投影。 */
export function shouldUpdateCachedPreview(
  previousSnapshot: HistoryWindowSnapshot | null | undefined,
  incomingSnapshot: HistoryWindowSnapshot,
): boolean {
  if (!previousSnapshot || !resolveSnapshotWritePolicy(previousSnapshot).lossyContent
    || !resolveSnapshotWritePolicy(incomingSnapshot).lossyContent) return false;
  const previousUpdated = typeof previousSnapshot.updated === 'string' ? previousSnapshot.updated : '';
  const incomingUpdated = typeof incomingSnapshot.updated === 'string' ? incomingSnapshot.updated : '';
  if (previousUpdated && incomingUpdated) return incomingUpdated >= previousUpdated;
  const previousSequence = finiteNumber(previousSnapshot.eventSequence);
  const incomingSequence = finiteNumber(incomingSnapshot.eventSequence);
  if (previousSequence !== null && incomingSequence !== null) return incomingSequence >= previousSequence;
  return false;
}

// 只有非替换语义、且保留缓存不会丢内容时，才考虑保留客户端已渲染/缓存过的消息。
export function shouldPreserveCachedMessages(
  previousSnapshot: HistoryWindowSnapshot | null | undefined,
  incomingSnapshot: HistoryWindowSnapshot,
): boolean {
  if (!previousSnapshot) return false;
  const policy = resolveSnapshotWritePolicy(incomingSnapshot);
  if (policy.replaceMessages) return false;
  if (String(previousSnapshot.sessionId || '') !== String(incomingSnapshot.sessionId || '')) return false;
  const previousCount = messageCount(previousSnapshot);
  // 权威正文不被 preview 覆盖；但 lossy preview 之间允许推进到更新版本，不能把旧 preview 当权威正文。
  if (policy.lossyContent && previousCount > 0) {
    const previousIsLossy = resolveSnapshotWritePolicy(previousSnapshot).lossyContent;
    if (!previousIsLossy) return true;
    return !shouldUpdateCachedPreview(previousSnapshot, incomingSnapshot);
  }
  const incomingCount = messageCount(incomingSnapshot);
  if (incomingCount < previousCount) return true;

  // ❌ 错误示范：仅比较 messageCount 会导致 preload(3条) 覆盖完整历史(100条)
  // normalize 阶段用旧消息补齐窗口后数量可能相等，但 preload 声明的 historyBuffered 仍为 3，
  // 此时不能让其覆盖已加载的完整历史，需比较 historyBuffered 判断真实进度。
  const previousBuffered = finiteNumber(previousSnapshot.historyBuffered) ?? previousCount;
  const incomingBuffered = finiteNumber(incomingSnapshot.historyBuffered) ?? incomingCount;
  return incomingBuffered < previousBuffered;
}

/** 给缓存写入层保留来源证明；merged projection 还原后仅凭快照自身已无法判断它来自 preview。 */
export function getSnapshotBodyPreservationReason(
  previousSnapshot: HistoryWindowSnapshot | null | undefined,
  incomingSnapshot: HistoryWindowSnapshot,
): SnapshotBodyPreservationReason | null {
  if (!shouldPreserveCachedMessages(previousSnapshot, incomingSnapshot)) return null;
  return resolveSnapshotWritePolicy(incomingSnapshot).lossyContent ? 'lossy_preview' : 'history_window';
}

function mergeHistoryProgress(
  previousSnapshot: HistoryWindowSnapshot,
  incomingSnapshot: HistoryWindowSnapshot,
): Pick<HistoryWindowSnapshot, 'historyBuffered' | 'historyTotal' | 'historyRemaining'> {
  const previousCount = messageCount(previousSnapshot);
  const previousBuffered = finiteNumber(previousSnapshot.historyBuffered) ?? previousCount;
  const previousTotal = finiteNumber(previousSnapshot.historyTotal) ?? 0;
  const historyBuffered = Math.max(finiteNumber(incomingSnapshot.historyBuffered) ?? 0, previousBuffered, previousCount);
  const historyTotal = Math.max(finiteNumber(incomingSnapshot.historyTotal) ?? 0, previousTotal, historyBuffered);
  return {
    historyBuffered,
    historyTotal,
    historyRemaining: Math.max(0, historyTotal - historyBuffered),
  };
}

// pending 快照只是短窗口；普通缓存允许保留更长历史，替换语义则必须原样写入。
export function preserveLoadedHistory<T extends HistoryWindowSnapshot>(
  previousSnapshot: HistoryWindowSnapshot | null | undefined,
  incomingSnapshot: T,
): T {
  const nextSnapshot = deepClone(incomingSnapshot);
  // lossy 投影即使自称“无 pending”也不能当真：它必须走保留缓存正文的路径。
  const lossyContent = resolveSnapshotWritePolicy(incomingSnapshot).lossyContent;
  const previous = incomingSnapshot.historyPending === true
    || previousSnapshot?.historyPending === true
    || lossyContent
    ? previousSnapshot
    : undefined;
  if (!previous || !shouldPreserveCachedMessages(previous, incomingSnapshot)) return nextSnapshot;

  return {
    ...nextSnapshot,
    messages: deepClone(previous.messages),
    ...retainedBodyProjection(previous),
    ...retainedBodyReadState(previous, incomingSnapshot),
    ...mergeHistoryProgress(previous, incomingSnapshot),
  };
}

// 后台/预加载小窗口用于元数据同步时，保留已缓存消息；替换语义直接透传。
export function mergeSnapshotHistoryWindow(
  previousSnapshot: HistoryWindowSnapshot | null | undefined,
  incomingSnapshot: HistoryWindowSnapshot,
): HistoryWindowSnapshot {
  const nextSnapshot = deepClone(incomingSnapshot);
  const previous = shouldPreserveCachedMessages(previousSnapshot, incomingSnapshot) ? previousSnapshot : undefined;
  if (!previous) return nextSnapshot;

  const cachedBuffered = finiteNumber(previous.historyBuffered) ?? messageCount(previous);
  const historyTotal = finiteNumber(incomingSnapshot.historyTotal)
    ?? finiteNumber(previous.historyTotal)
    ?? 0;
  const nextHistoryRemaining = finiteNumber(incomingSnapshot.historyRemaining) !== null
    ? Math.max(0, historyTotal - cachedBuffered)
    : previous.historyRemaining;

  return {
    ...nextSnapshot,
    messages: deepClone(previous.messages),
    ...retainedBodyProjection(previous),
    ...retainedBodyReadState(previous, incomingSnapshot),
    historyBuffered: cachedBuffered,
    historyRemaining: nextHistoryRemaining,
    historyTotal: Math.max(historyTotal, messageCount(previous)),
  };
}

/**
 * 分页基准（historyBuffered）与实际渲染窗口的缺口。
 * 分页请求只带 loadedCount，服务端据此假定“客户端持有末尾 loadedCount 条”并按此范围切块；
 * 声明条数一旦大于消息区真正渲染出来的条数，返回的历史块就会与画面之间留下空洞。
 * 返回缺口条数；一致或数据不可判定时返回 null。
 */
export function detectHistoryWindowGap(input: {
  declaredBuffered: unknown;
  renderedMessageCount: unknown;
}): number | null {
  const declaredBuffered = finiteNumber(input.declaredBuffered);
  const renderedMessageCount = finiteNumber(input.renderedMessageCount);
  if (declaredBuffered === null || renderedMessageCount === null) return null;
  if (declaredBuffered < 0 || renderedMessageCount < 0) return null;
  const gapCount = declaredBuffered - renderedMessageCount;
  return gapCount > 0 ? gapCount : null;
}

// 与消息元素 `data-message-identity` 使用同一套身份：clientMessageId 优先，其次 timestamp。
function messageIdentity(message: unknown): string {
  const candidate = message as { clientMessageId?: unknown; timestamp?: unknown } | null | undefined;
  const clientMessageId = typeof candidate?.clientMessageId === 'string' ? candidate.clientMessageId.trim() : '';
  if (clientMessageId) return clientMessageId;
  return typeof candidate?.timestamp === 'string' ? candidate.timestamp.trim() : '';
}

/**
 * 插入视图前剔除已经渲染过的历史块消息。
 * 服务端按画面锚点切块后仍可能与画面重叠（身份重复、会话在请求期间增长），
 * 重复插入会让消息在视口里出现两次，这里按稳定身份保底去重。
 */
export function filterUnrenderedHistoryMessages<T>(
  messages: T[],
  renderedIdentities: Iterable<string>,
): { messages: T[]; skippedCount: number } {
  const incoming = Array.isArray(messages) ? messages : [];
  const seen = new Set<string>();
  for (const identity of renderedIdentities) {
    if (identity) seen.add(identity);
  }
  const kept: T[] = [];
  let skippedCount = 0;
  incoming.forEach((message) => {
    const identity = messageIdentity(message);
    if (identity && seen.has(identity)) {
      skippedCount += 1;
      return;
    }
    if (identity) seen.add(identity);
    kept.push(message);
  });
  return { messages: kept, skippedCount };
}
