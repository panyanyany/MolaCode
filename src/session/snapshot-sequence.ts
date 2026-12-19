// 会话快照应用决策：统一序号校验、预览边界与缓存窗口替换规则。
import type { HistoryWindowSnapshot } from './history-window-policy';
import { resolveSnapshotWritePolicy } from './snapshot-write-policy';
import { isSessionBodyNotificationVersionStale } from './session-notification-version';

type SnapshotEnvelope = {
  orderedEvent?: unknown;
  preloadOnly?: unknown;
  eventSequence?: unknown;
};

type CachedSnapshot = {
  snapshot?: HistoryWindowSnapshot;
  version?: unknown;
};

/** 判断旧式快照是否允许推进/校验同步序号；preload 预览必须排除。 */
export function shouldTrackSessionSnapshotSequence(msg: SnapshotEnvelope): boolean {
  return !msg?.orderedEvent && msg?.preloadOnly !== true;
}

/** 统一读取快照版本；服务端使用规范化 UTC 时间，沿用字符串排序契约。 */
function readSnapshotVersion(snapshot: HistoryWindowSnapshot | undefined, fallback?: unknown): string {
  return String(snapshot?.updated || fallback || '').trim();
}

/** 同版本仅接受不缩短窗口的快照；缺少版本时保留既有替换语义。 */
function shouldReplaceCachedSnapshot(cached: CachedSnapshot | undefined, incoming: HistoryWindowSnapshot): boolean {
  if (!cached?.snapshot) return true;
  const cachedUpdated = readSnapshotVersion(cached.snapshot, cached.version);
  const incomingUpdated = readSnapshotVersion(incoming);
  if (!cachedUpdated || !incomingUpdated) return true;
  if (incomingUpdated !== cachedUpdated) return incomingUpdated >= cachedUpdated;
  const cachedCount = Array.isArray(cached.snapshot.messages) ? cached.snapshot.messages.length : 0;
  const incomingCount = Array.isArray(incoming.messages) ? incoming.messages.length : 0;
  return incomingCount >= cachedCount;
}

/** 无序活动刷新可能重复发送完全相同的窗口；相同内容无需再次触发渲染。 */
function isDuplicateUnsequencedSnapshot(message: SnapshotEnvelope, cached: CachedSnapshot | undefined, incoming: HistoryWindowSnapshot): boolean {
  if (message.eventSequence !== undefined || !cached?.snapshot) return false;
  const cachedUpdated = readSnapshotVersion(cached.snapshot, cached.version);
  const incomingUpdated = readSnapshotVersion(incoming);
  if (!cachedUpdated || !incomingUpdated || cachedUpdated !== incomingUpdated) return false;
  const cachedMessages = Array.isArray(cached.snapshot.messages) ? cached.snapshot.messages : [];
  const incomingMessages = Array.isArray(incoming.messages) ? incoming.messages : [];
  return cachedMessages.length === incomingMessages.length
    && JSON.stringify(cachedMessages) === JSON.stringify(incomingMessages);
}

/** 只计算决策，不修改同步器、缓存或 UI；knownSequence 必须取自接收快照之前。 */
export function decideSessionSnapshotApplication(options: {
  message: SnapshotEnvelope;
  snapshot: HistoryWindowSnapshot;
  cached?: CachedSnapshot;
  knownSequence: number;
  isActiveSessionLoadResponse: boolean;
  isSnapshotRecovery?: boolean;
}): { trackSequence: boolean; isStaleSnapshot: boolean; shouldReplaceMessages: boolean; sameSequenceContentRefresh: boolean } {
  const { message, snapshot, cached, knownSequence, isActiveSessionLoadResponse, isSnapshotRecovery } = options;
  // 错误示范：preload 先推进序号，会把随后同序号的权威快照误判为 stale。
  const trackSequence = shouldTrackSessionSnapshotSequence(message);
  const incomingSequence = trackSequence ? Number(message.eventSequence) : Number.NaN;
  const writePolicy = resolveSnapshotWritePolicy(snapshot);
  const cachedUpdated = readSnapshotVersion(cached?.snapshot, cached?.version);
  const incomingUpdated = readSnapshotVersion(snapshot);
  const sameTimeNotificationRefresh = !!cached?.snapshot && incomingUpdated === cachedUpdated
    && isSessionBodyNotificationVersionStale(cached.snapshot.notificationVersion, snapshot.notificationVersion);
  // 错误示范：sessionSeq 相同就跳过权威加载。回合内流式正文更新不一定增加事件序号。
  // 主动加载允许更新版本；显式校正可用同版本正文修复事件写入失败造成的缺口。
  // 错误示范：缓存淘汰后继续要求旧版本存在，会让权威正文永远无法恢复。
  const sameSequenceContentRefresh = trackSequence && incomingSequence === knownSequence
    && isActiveSessionLoadResponse && writePolicy.replaceMessages && !writePolicy.lossyContent
    && (!cached?.snapshot || (!!cachedUpdated && !!incomingUpdated
      && (incomingUpdated > cachedUpdated || sameTimeNotificationRefresh))
      || (isSnapshotRecovery === true && incomingUpdated === cachedUpdated));
  const isStaleSnapshot = trackSequence && Number.isInteger(incomingSequence)
    && incomingSequence > 0 && (incomingSequence < knownSequence
      || (incomingSequence === knownSequence && !sameSequenceContentRefresh));
  // 活动加载首个窗口可替换旧视图；普通预览不能把完整历史缩回短窗口。
  // 活动同步中的 pending 快照只是服务端尾部窗口，不能把客户端已加载的较长历史缩回短窗口。
  // 首次导航仍允许替换；完整快照和显式替换语义也继续优先。
  const cachedHasPendingHistory = cached?.snapshot?.historyPending === true;
  const preservePendingWindow = snapshot.historyPending === true && cachedHasPendingHistory;
  const requiresFullReplace = (isActiveSessionLoadResponse && !preservePendingWindow)
    || shouldReplaceCachedSnapshot(cached, snapshot);
  const isDuplicateSnapshot = isDuplicateUnsequencedSnapshot(message, cached, snapshot);
  // 沿用既有优先级：普通 preview 禁止替换，显式替换标记保留兼容例外。
  // 此例外不参与上面的同序号放行；不要把主动加载身份等同于显式替换标记。
  const lossyContentGuard = !writePolicy.lossyContent || writePolicy.replaceMessages;
  // 重复的无序活动快照即使满足历史窗口替换策略，也不能再次触发整棵消息树渲染。
  const shouldReplaceMessages = lossyContentGuard && !isStaleSnapshot && !isDuplicateSnapshot && (
    writePolicy.replaceMessages
      || (message.preloadOnly !== true && requiresFullReplace)
  );
  return { trackSequence, isStaleSnapshot, shouldReplaceMessages, sameSequenceContentRefresh };
}
