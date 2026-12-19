import { rememberSessionPermissionMode, resolveSessionPermissionMode } from './session-permission-mode';
// === Session Utilities & Cache ===
// normalizeAgent, getSessionMeta, session cache CRUD

import { alignCachedToolDetails } from './tool-detail-merge';
import { deepClone } from '../utils';
import { Immer } from 'immer';
import { sessionState } from '../state';

import { mergeCachedHistoryWindowResult } from './history-window-merge';
import {
  getMarkedSnapshotBodyPreservationReason, markSnapshotBodyPreservationReason, preserveLoadedHistory,
  shouldUpdateCachedPreview, getSnapshotBodyPreservationReason,
  type SnapshotBodyPreservationReason,
} from './history-window-policy';
import { isTailWindowProjection, normalizeSnapshotProjection } from './snapshot-projection';
import { resolveSnapshotWritePolicy, resolveContentAuthority, type ContentAuthority } from './snapshot-write-policy';
import { cachedStreamingAssistantMatchesSnapshotMessage } from './streaming-assistant-match';
import {
  AGENT_LABELS, DEFAULT_AGENT,
} from '../constants';

import { logSessionLoadDebug } from '../ui/session-debug';
import { pruneSessionMemoryCache } from './session-cache-budget';
import { invalidateSnapshotRequest, retainSnapshotRequests } from './http-session-lifecycle';
import { persistSessionCache, readPersistedSessionCache, removePersistedSessionCache } from './session-cache-persistence';
import type { SettingsRuntime } from './settings-query';
import type { SessionCacheEntry, CachedSessionSnapshot } from './session-cache-types';
import { mergeSettings, sessionSettings, type SessionSettings } from '../shared/session-settings';
import { resolveSessionDisplayModel } from '../shared/turn-model';
import type { ChatMessage } from '../ui/chat/types';
import { assessSessionCache } from './session-cache-read-policy';
import { estimateSessionSnapshotWeight } from './session-cache-weight';
export { estimateSessionSnapshotWeight, estimateSessionMessageWeight } from './session-cache-weight';

// 使用局部实例，不改变其他模块配置；禁止每次更新递归冻结整个历史工具树。
const cacheUpdates = new Immer({ autoFreeze: false });

// ---------------------------------------------------------------------------
// Agent helpers
// ---------------------------------------------------------------------------

export function normalizeAgent(agent: unknown): string {
  return AGENT_LABELS[agent as string] ? (agent as string) : DEFAULT_AGENT;
}

export function getAgentSessionStorageKey(agent: string): string {
  return `webcoding-session-${normalizeAgent(agent)}`;
}

export function getAgentModeStorageKey(agent: string): string {
  return `webcoding-mode-${normalizeAgent(agent)}`;
}

export function getLastSessionForAgent(agent: string): string | null {
  return localStorage.getItem(getAgentSessionStorageKey(agent));
}

export function setLastSessionForAgent(agent: string, sessionId: string): void {
  localStorage.setItem(getAgentSessionStorageKey(agent), sessionId);
  localStorage.setItem('webcoding-session', sessionId);
}

export function getSessionMeta(sessionId: string) {
  return sessionState.sessions.find((s) => s.id === sessionId) ?? null;
}

// ---------------------------------------------------------------------------
// Message / snapshot utilities
// ---------------------------------------------------------------------------

export function cloneMessages(messages: unknown): ChatMessage[] {
  return Array.isArray(messages) ? deepClone(messages) : [];
}

function findCachedStreamingAssistantMessage(sessionId: string): any {
  const cached = sessionState.sessionCache.get(sessionId)?.snapshot;
  const messages = Array.isArray(cached?.messages) ? cached.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'assistant') continue;
    const hasStreamingMeta = !!(message.firstResponseAt || message.lastAppendedAt);
    const hasStreamingContent = !!(
      String(message.content || '').trim() ||
      (Array.isArray(message.segments) && message.segments.length > 0) ||
      (Array.isArray(message.toolCalls) && message.toolCalls.length > 0)
    );
    if (hasStreamingMeta || hasStreamingContent) return deepClone(message);
  }
  return null;
}

function findCachedSessionMessages(sessionId: string): any[] {
  const cached = sessionState.sessionCache.get(sessionId)?.snapshot;
  return Array.isArray(cached?.messages) ? deepClone(cached.messages) : [];
}

/** 读取长缓存的权威历史进度；tail projection 合并长缓存时必须同步推进进度。 */
function findCachedSessionProgress(sessionId: string): {
  historyBuffered: number;
  historyTotal: number;
  historyPending: boolean;
} | null {
  const cached = sessionState.sessionCache.get(sessionId)?.snapshot;
  if (!cached) return null;
  const messageCount = Array.isArray(cached.messages) ? cached.messages.length : 0;
  return {
    historyBuffered: Number.isFinite(cached.historyBuffered) ? Number(cached.historyBuffered) : messageCount,
    historyTotal: Number.isFinite(cached.historyTotal) ? Number(cached.historyTotal) : messageCount,
    historyPending: !!cached.historyPending,
  };
}

function mergeAssistantMessageFields(target: any, cachedAssistant: any): void {
  if (!target.status && cachedAssistant.status) {
    target.status = cachedAssistant.status;
  }
  if (!target.turnStartedAt && cachedAssistant.turnStartedAt) {
    target.turnStartedAt = cachedAssistant.turnStartedAt;
  }
  if (!target.firstResponseAt && cachedAssistant.firstResponseAt) {
    target.firstResponseAt = cachedAssistant.firstResponseAt;
  }
  if (!target.lastAppendedAt && cachedAssistant.lastAppendedAt) {
    target.lastAppendedAt = cachedAssistant.lastAppendedAt;
  }
  if (!target.timestamp && cachedAssistant.timestamp) {
    target.timestamp = cachedAssistant.timestamp;
  }
  // 新快照有明确归属时，以这一组元数据为准，即使模型尚未确认。
  if (!target.modelSource && !cachedAssistant.modelSource) {
    if (!target.model && cachedAssistant.model) target.model = cachedAssistant.model;
    if (!target.displayModel && cachedAssistant.displayModel) target.displayModel = cachedAssistant.displayModel;
  }

  const targetText = String(target.content || '');
  const cachedText = String(cachedAssistant.content || '');
  if ((!targetText.trim() || cachedText.length > targetText.length) && cachedText.trim()) {
    target.content = cachedText;
  }

  // 比较体积前先对齐详情表示；既不恢复旧大树，也不丢掉较新的流式文字/工具。
  cachedAssistant = alignCachedToolDetails(target, cachedAssistant);
  const targetSegmentsSize = Array.isArray(target.segments) ? JSON.stringify(target.segments).length : 0;
  const cachedSegmentsSize = Array.isArray(cachedAssistant.segments) ? JSON.stringify(cachedAssistant.segments).length : 0;
  if (cachedSegmentsSize > targetSegmentsSize) {
    target.segments = deepClone(cachedAssistant.segments);
  }

  const targetToolCallsSize = Array.isArray(target.toolCalls) ? JSON.stringify(target.toolCalls).length : 0;
  const cachedToolCallsSize = Array.isArray(cachedAssistant.toolCalls) ? JSON.stringify(cachedAssistant.toolCalls).length : 0;
  if (cachedToolCallsSize > targetToolCallsSize) {
    target.toolCalls = deepClone(cachedAssistant.toolCalls);
  }
}

function mergeCachedStreamingAssistantMessage(payload: any, messages: any[]): any[] {
  if (!payload?.isRunning || !payload?.sessionId) return messages;
  const cachedAssistant = findCachedStreamingAssistantMessage(payload.sessionId);
  if (!cachedAssistant) return messages;

  const nextMessages = Array.isArray(messages) ? messages : [];
  for (let index = nextMessages.length - 1; index >= 0; index -= 1) {
    const message = nextMessages[index];
    const same = cachedStreamingAssistantMatchesSnapshotMessage(cachedAssistant, message);
    if (!same) continue;
    mergeAssistantMessageFields(message, cachedAssistant);
    return nextMessages;
  }

  const lastMessage = nextMessages[nextMessages.length - 1];
  if (cachedStreamingAssistantMatchesSnapshotMessage(cachedAssistant, lastMessage)) {
    mergeAssistantMessageFields(lastMessage, cachedAssistant);
    return nextMessages;
  }
  return nextMessages;
}

export function normalizeActiveRuntime(runtime: any, fallbackAgent: string, fallbackModel = ''): any {
  if (!runtime || typeof runtime !== 'object') return null;
  const agent = normalizeAgent(runtime.agent || fallbackAgent);
  return {
    agent,
    channelKey: runtime.channelKey ?? null,
    channelLabel: runtime.channelLabel ?? null,
    mode: runtime.mode ?? null,
    model: runtime.model || '',
    displayModel: runtime.displayModel || runtime.model || fallbackModel || '',
    explicitModel: runtime.explicitModel || '',
    defaultModel: runtime.defaultModel || '',
    runtimeIdPresent: !!runtime.runtimeIdPresent,
    runtimeId: runtime.runtimeId ?? null,
    runtimeCount: Number.isFinite(runtime.runtimeCount) ? runtime.runtimeCount : 0,
  };
}

export function normalizeSessionSnapshot(payload: any, options: { complete?: boolean; preferIncomingMessages?: boolean } = {}): CachedSessionSnapshot {
  const payloadDisplayModel = typeof payload?.displayModel === 'string' ? payload.displayModel.trim() : '';
  const payloadModel = typeof payload?.model === 'string' ? payload.model.trim() : '';
  const normalizedRuntime = normalizeActiveRuntime(payload.activeRuntime, payload.agent, payloadModel || payloadDisplayModel || '');
  const incomingMessages = cloneMessages(payload.messages || []);
  const cachedMessages = options.preferIncomingMessages ? [] : findCachedSessionMessages(payload.sessionId);
  const previousSnapshot = options.preferIncomingMessages ? undefined : sessionState.sessionCache.get(payload.sessionId)?.snapshot;
  const mergeResult = options.preferIncomingMessages
    ? { messages: incomingMessages, bodySource: 'incoming' as const }
    : mergeCachedHistoryWindowResult(
      payload,
      mergeCachedStreamingAssistantMessage(payload, incomingMessages),
      cachedMessages,
      mergeAssistantMessageFields,
    );
  // 无重叠时历史窗口算法默认保留长缓存；若旧条目本身只是 preview，更新 preview 仍应推进到新版本。
  const resolvedMerge = mergeResult.bodySource === 'cached' && previousSnapshot
    && shouldUpdateCachedPreview(previousSnapshot, payload)
    ? { messages: incomingMessages, bodySource: 'incoming' as const }
    : mergeResult;
  const messages = resolvedMerge.messages;
  const body = resolvedMerge.bodySource === 'cached' ? previousSnapshot : payload;
  const incomingMessageCount = incomingMessages.length;
  const cachedProgress = mergeResult.bodySource === 'incoming' && !options.preferIncomingMessages
    && isTailWindowProjection(normalizeSnapshotProjection(payload.projection))
    ? findCachedSessionProgress(payload.sessionId)
    : null;
  // tail projection 只是窗口；若长缓存能对齐合并，历史进度必须跟着长缓存走。
  const historyProgress = cachedProgress && messages.length > incomingMessageCount
    ? {
      historyBuffered: Math.max(
        Number.isFinite(payload.historyBuffered) ? Number(payload.historyBuffered) : 0,
        messages.length,
        cachedProgress.historyBuffered,
      ),
      historyTotal: Math.max(
        Number.isFinite(payload.historyTotal) ? Number(payload.historyTotal) : 0,
        messages.length,
        cachedProgress.historyTotal,
      ),
    }
    : null;
  const historyBuffered = historyProgress?.historyBuffered
    ?? (Number.isFinite((body || payload).historyBuffered) ? Number((body || payload).historyBuffered) : (messages.length || 0));
  const historyTotal = historyProgress?.historyTotal
    ?? (Number.isFinite((body || payload).historyTotal) ? Number((body || payload).historyTotal) : (messages.length || 0));
  const contentSource = body || payload;
  const rawProjection = normalizeSnapshotProjection(contentSource.projection);
  // complete 由唯一权威策略决定：lossy 投影（preview）即使窗口看似齐全也不能冒充完整权威快照，
  // 否则弱会话缓存会被判 strong，打开会话时直接用被截断的预览正文且不再拉权威快照。
  const writePolicy = resolveSnapshotWritePolicy(contentSource);
  const historyPending = !!contentSource.historyPending && historyBuffered < historyTotal;
  const complete = options.complete !== undefined
    ? !!options.complete
    : writePolicy.completeCandidate && !historyPending;
  // turn_terminal_tail 与长缓存对齐合并后若已涵盖全部历史，则升级为完整权威快照（清除 projection），
  // 避免导出链路因 projection 标记拒收最新终态回合；运行启动通知 turn_start_tail 保持原 projection 语义。
  const projection = rawProjection === 'turn_terminal_tail' && complete && !historyPending
    ? null
    : rawProjection;
  const historyRemaining = historyProgress
    ? Math.max(0, historyTotal - historyBuffered)
    : Number.isFinite(contentSource.historyRemaining)
      ? Number(contentSource.historyRemaining)
      : Math.max(0, historyTotal - historyBuffered);
  const agent = normalizeAgent(payload.agent);
  const mode = payload.mode || (agent === 'agy' ? 'default' : 'yolo');
  if (agent === 'agy') rememberSessionPermissionMode(payload.sessionId, mode, payload.permissionModeRevision);
  const normalizedSnapshot: CachedSessionSnapshot = {
    sessionId: payload.sessionId,
    messages,
    title: payload.title || '新会话',
    mode,
    ...(typeof payload.permissionModeRevision === 'number' ? { permissionModeRevision: payload.permissionModeRevision } : {}),
    settingsRevision: payload.settingsRevision ?? 0,
    model: payloadModel,
    ...(payload.turnModel ? { turnModel: payload.turnModel } : {}),
    reasoningEffort: payload.reasoningEffort ?? null,
    codexProviderOverride: payload.codexProviderOverride ?? null,
    claudeProviderOverride: payload.claudeProviderOverride ?? null,
    ...(agent === 'agy' && payload.agyOptions && typeof payload.agyOptions === 'object' ? { agyOptions: deepClone(payload.agyOptions) } : {}),
    displayModel: resolveSessionDisplayModel({
      model: payloadModel,
      displayModel: payloadDisplayModel,
      activeRuntime: normalizedRuntime,
    }),
    activeRuntime: normalizedRuntime,
    activeChannelKey: payload.activeChannelKey || normalizedRuntime?.channelKey || null,
    runtimeCount: Number.isFinite(payload.runtimeCount)
      ? payload.runtimeCount
      : (normalizedRuntime?.runtimeCount || 0),
    agent,
    hasUnread: !!body?.hasUnread,
    ...(Number.isSafeInteger(body?.notificationVersion) ? { notificationVersion: body.notificationVersion } : {}),
    ...(Number.isSafeInteger(body?.readVersion) ? { readVersion: body.readVersion } : {}),
    cwd: payload.cwd ?? null,
    projectId: payload.projectId ?? null,
    totalCost: typeof payload.totalCost === 'number' ? payload.totalCost : 0,
    totalUsage: payload.totalUsage ? deepClone(payload.totalUsage) : null,
    updated: contentSource.updated ?? null,
    eventSequence: Number.isInteger(contentSource.eventSequence) ? contentSource.eventSequence : undefined,
    isRunning: !!payload.isRunning,
    historyPending,
    historyTotal,
    historyBuffered,
    historyRemaining,
    complete,
    replaceMessages: contentSource.replaceMessages === true,
    authoritative: contentSource.authoritative === true,
    projection,
  };
  const bodyPreservationReason = resolvedMerge.bodySource === 'cached' && previousSnapshot
    ? getSnapshotBodyPreservationReason(previousSnapshot, payload)
    : null;
  return markSnapshotBodyPreservationReason(normalizedSnapshot, bodyPreservationReason);
}

/**
 * 缓存条目的内容权威判定（唯一实现）：正文被裁剪的 preview 条目不能充当权威内容。
 * 缺失 `contentAuthority` 的旧条目按 authoritative 兼容。disposition / 条件请求 / 304 都消费它。
 */
function isLossyEntry(entry: SessionCacheEntry | undefined): boolean {
  return entry?.contentAuthority === 'lossy';
}

// ---------------------------------------------------------------------------
// Session cache CRUD
// ---------------------------------------------------------------------------
const invalidatedSessions = new Map<string, number>();
// 磁盘恢复的正文需逐项核对服务端版本；身份跟随实际内存条目，避免异步恢复误标新网络正文。
const pendingRestoredCacheFocus = new WeakSet<SessionCacheEntry>();

export function isSessionCacheAwaitingRestoredFocus(sessionId: string): boolean {
  // 只依据当前条目身份判断，避免把磁盘读取期间写入的新网络正文误判为待确认。
  const entry = sessionState.sessionCache.get(sessionId);
  return !!entry && pendingRestoredCacheFocus.has(entry);
}

export function clearSessionCacheRestoredFocus(sessionId: string): void {
  // 确认收尾只解除当前正文的门槛，后续替换正文不受影响。
  const entry = sessionState.sessionCache.get(sessionId);
  if (entry) pendingRestoredCacheFocus.delete(entry);
}

export function touchSessionCache(sessionId: string): void {
  const entry = sessionState.sessionCache.get(sessionId);
  if (entry) entry.lastUsed = Date.now();
}

export function invalidateSessionCache(sessionId: string): void {
  if (!sessionId) return;
  // 错误示范：只删两级缓存，删除之后返回的 HTTP 预取仍能把旧正文写回来。
  invalidateSnapshotRequest(sessionId);
  invalidatedSessions.set(sessionId, (invalidatedSessions.get(sessionId) || 0) + 1);
  sessionState.sessionCache.delete(sessionId);
  removePersistedSessionCache(new Set([sessionId]));
  logSessionLoadDebug('session-cache:invalidate', { sessionId });
}

/** 普通 LRU 与当前正文工作集分开计费，不能因大正文超限而立即删除当前会话。 */
export function pruneSessionCache(): void { pruneSessionMemoryCache(); }

export function cacheSessionSnapshot(snapshot: CachedSessionSnapshot, options: {
  etag?: string | null;
  bodyPreservationReason?: SnapshotBodyPreservationReason | null;
} = {}): void {
  if (!snapshot?.sessionId) {
    return;
  }
  const previousEntry = sessionState.sessionCache.get(cachedSnapshotId(snapshot));
  const previousSnapshot = previousEntry?.snapshot;
  const cachedSnapshot = preserveLoadedHistory(previousSnapshot, snapshot);
  // 设置版本独立于正文，保留先到达的新设置及增量通知未携带的原生选项。
  if (previousSnapshot && previousSnapshot.agent === cachedSnapshot.agent) {
    const incoming = sessionSettings(cachedSnapshot);
    const merged = mergeSettings(sessionSettings(previousSnapshot), incoming, true);
    if (merged.settingsRevision > incoming.settingsRevision || cachedSnapshot.agent === 'agy') {
      applySessionSettingsDraft(cachedSnapshot, merged);
    }
  }
  // 内容权威随条目固化：只有「本次是 lossy 且没有可保留的权威正文」时，正文才降级为 lossy。
  // 错误示范：只看 projection 不看是否保留了旧权威正文——preview 覆盖长缓存时会把权威正文误标 lossy。
  const previousAuthoritativeBody = !!previousSnapshot
    && !isLossyEntry(previousEntry)
    && (Array.isArray(previousSnapshot.messages) ? previousSnapshot.messages.length : 0) > 0;
  const bodyPreservationReason = options.bodyPreservationReason || getMarkedSnapshotBodyPreservationReason(snapshot);
  const preservationConfirmed = !!bodyPreservationReason
    && cachedSnapshot.updated === previousSnapshot?.updated
    && cachedSnapshot.eventSequence === previousSnapshot?.eventSequence;
  const preservingAuthoritativeBody = previousAuthoritativeBody
    && (resolveContentAuthority(snapshot) === 'lossy' || preservationConfirmed);
  const contentAuthority: ContentAuthority = resolveContentAuthority(snapshot) === 'lossy' && !previousAuthoritativeBody
    ? 'lossy'
    : 'authoritative';
  const weight = estimateSessionSnapshotWeight(cachedSnapshot);
  const meta = getSessionMeta(cachedSnapshot.sessionId);
  const entry: SessionCacheEntry = {
    snapshot: cachedSnapshot,
    version: preservingAuthoritativeBody ? previousEntry.version : cachedSnapshot.updated ?? null,
    contentAuthority,
    meta: meta ? deepClone(meta) : null,
    weight,
    lastUsed: Date.now(),
    etag: preservingAuthoritativeBody ? previousEntry.etag : options.etag || undefined,
  };
  // preview 等元数据更新若保留了同一份旧正文，也必须继承其待确认状态。
  if (preservingAuthoritativeBody && previousEntry && pendingRestoredCacheFocus.has(previousEntry)) {
    pendingRestoredCacheFocus.add(entry);
  }
  if (preservingAuthoritativeBody) {
    cachedSnapshot.updated = previousSnapshot.updated;
    // preview 的未读版本也不能嫁接到被保留的旧权威正文。
    // preview 只更新元数据，已保留正文的窗口资格和序号也必须跟随该正文，不能被投影降级。
    cachedSnapshot.authoritative = previousSnapshot.authoritative;
    cachedSnapshot.eventSequence = previousSnapshot.eventSequence;
  }
  // 错误示范：先按 5M 单条上限 return，会让大会话每次切回都重新下载并阻塞。
  sessionState.sessionCache.set(cachedSnapshot.sessionId, entry);
  persistSessionCache(cachedSnapshot.sessionId, entry);
  pruneSessionCache();
}

function cachedSnapshotId(snapshot: any): string {
  return String(snapshot?.sessionId || '').trim();
}

export function updateCachedSession(sessionId: string, updater: (snapshot: CachedSessionSnapshot) => void): CachedSessionSnapshot | undefined {
  const entry = sessionState.sessionCache.get(sessionId);
  if (!entry) return;
  // 错误示范：structuredClone 整个快照再全量 JSON 计重，会让每个 delta 重扫全部历史。
  const nextSnapshot = cacheUpdates.produce(entry.snapshot, draft => { updater(draft); });
  entry.snapshot = nextSnapshot;
  entry.weight = estimateSessionSnapshotWeight(nextSnapshot);
  entry.lastUsed = Date.now();
  if (nextSnapshot.updated) entry.version = nextSnapshot.updated;
  delete entry.etag;
  // 流式 delta 高频更新只留内存；终态或权威快照再落盘，不能每个 token 都克隆大正文到 IDB。
  if (!nextSnapshot.isRunning) persistSessionCache(sessionId, entry);
  pruneSessionCache();
  return nextSnapshot;
}

/**
 * 统一的会话模型/设置归约写入口：
 * 保证 `displayModel` 始终从规范真源 `model` 与最新 `activeRuntime` 派生，
 * 并在空闲状态下清理上一回合遗留的 `turnModel`，避免旧模型泄漏到下一轮流式气泡。
 */
function applySessionSettingsDraft(
  draft: CachedSessionSnapshot,
  patch: Partial<SessionSettings>,
  runtime?: SettingsRuntime,
): void {
  const previousModel = typeof draft.model === 'string' ? draft.model.trim() : '';
  Object.assign(draft, patch, runtime);
  const nextModel = typeof draft.model === 'string' ? draft.model.trim() : '';
  if (runtime?.activeRuntime) {
    draft.activeRuntime = deepClone(runtime.activeRuntime);
  } else if (draft.activeRuntime && previousModel !== nextModel) {
    // 乐观更新尚未返回新 runtime 时，同步当前 runtime 的模型派生值，防止旧 runtime.displayModel 反向覆盖新 model。
    draft.activeRuntime = {
      ...draft.activeRuntime,
      model: nextModel,
      explicitModel: nextModel,
      displayModel: nextModel || draft.activeRuntime.defaultModel || '',
    };
  }
  draft.displayModel = resolveSessionDisplayModel({
    model: nextModel,
    displayModel: previousModel !== nextModel ? '' : draft.displayModel,
    activeRuntime: draft.activeRuntime,
  });
  // 运行中切换设置不得改写当前回合的 turnModel；仅在非运行态清除已过期的 turnModel。
  if (!draft.isRunning && draft.turnModel) {
    delete draft.turnModel;
  }
}

/** 单独同步设置，不推进正文版本或清除 HTTP ETag。 */
export function cacheSessionSettings(settings: SessionSettings, runtime?: SettingsRuntime): void {
  const { sessionId } = settings;
  const entry = sessionState.sessionCache.get(sessionId);
  if (!entry || entry.snapshot.agent !== settings.agent) return;
  const previous = sessionSettings(entry.snapshot);
  const next = mergeSettings(previous, settings);
  if (previous.settingsRevision > settings.settingsRevision) return;
  if (!runtime && JSON.stringify(previous) === JSON.stringify(next)) return;
  entry.snapshot = cacheUpdates.produce(entry.snapshot, (draft) => {
    applySessionSettingsDraft(draft, next, runtime);
  });
  entry.weight = estimateSessionSnapshotWeight(entry.snapshot);
  if (!entry.snapshot.isRunning) persistSessionCache(sessionId, entry);
}

/** WS `model_changed` 旁路统一收口到同一设置归约逻辑，避免多处手写快照字段导致派生值失步。 */
export function cacheSessionModelChange(sessionId: string, model: string, runtime?: SettingsRuntime): void {
  const entry = sessionState.sessionCache.get(sessionId);
  if (!entry) return;
  entry.snapshot = cacheUpdates.produce(entry.snapshot, (draft) => {
    applySessionSettingsDraft(draft, { model: model || '' }, runtime);
  });
  entry.weight = estimateSessionSnapshotWeight(entry.snapshot);
  if (!entry.snapshot.isRunning) persistSessionCache(sessionId, entry);
}

export function reconcileSessionCacheWithSessions(): void {
  const knownIds = new Set(sessionState.sessions.map((s) => s.id));
  retainSnapshotRequests(knownIds);
  removePersistedSessionCache(knownIds, true);
  for (const [sessionId, entry] of sessionState.sessionCache) {
    if (!knownIds.has(sessionId)) {
      sessionState.sessionCache.delete(sessionId);
      continue;
    }
    const meta = getSessionMeta(sessionId);
    entry.meta = meta ? deepClone(meta) : null;
  }
}

export function getSessionCacheDisposition(sessionId: string): 'strong' | 'weak' | 'miss' {
  return getSessionCacheAssessment(sessionId).disposition;
}

/** 导航日志与缓存复用共用原因判定，避免日志仍把缺少旧历史解释为正文无效。 */
export function getSessionCacheAssessment(sessionId: string) {
  return assessSessionCache(sessionState.sessionCache.get(sessionId), getSessionMeta(sessionId));
}

/**
 * 读取会话缓存的内容权威：`authoritative` 表示正文可作完整事实，`lossy` 只持有被裁剪的预览。
 * 条件请求（If-None-Match）与 304 信任都必须以它为门槛——手里（客户端持有的）表示与 ETag 描述不一致时不能发校验头。
 */
export function getSessionContentAuthority(sessionId: string): 'authoritative' | 'lossy' | 'missing' {
  const entry = sessionState.sessionCache.get(sessionId);
  if (!entry?.snapshot) return 'missing';
  return isLossyEntry(entry) ? 'lossy' : 'authoritative';
}

export function buildCachedSessionSnapshot(sessionId: string): CachedSessionSnapshot | null {
  const entry = sessionState.sessionCache.get(sessionId);
  if (!entry?.snapshot) return null;
  const snapshot = deepClone(entry.snapshot);
  const meta = getSessionMeta(sessionId) || entry.meta;
  if (meta) {
    snapshot.title = meta.title || snapshot.title;
    snapshot.agent = normalizeAgent(meta.agent || snapshot.agent);
    // 通知版本属于列表/快照各自的原始响应，不能将较新列表元数据复制到旧正文。
    // 其他设备可能刚改过模式，旧正文只能合并更高版本的权限。
    if (snapshot.agent === 'agy' && meta.mode && (meta.permissionModeRevision ?? -1) > (snapshot.permissionModeRevision ?? -1)) {
      rememberSessionPermissionMode(sessionId, meta.mode, meta.permissionModeRevision);
    }
    // 正文版本不能被较新的侧边栏元数据冒领；后台校验仍按条目真实版本进行。
    snapshot.isRunning = !!meta.isRunning;
  }
  return { ...snapshot, ...resolveSessionPermissionMode(snapshot) };
}

/** 本地读取后复查导航归属和条目身份；迟到读取不能覆盖更新的网络正文。 */
export async function restoreSessionCache(sessionId: string, isCurrent: () => boolean): Promise<boolean> {
  const before = sessionState.sessionCache.get(sessionId);
  const revision = invalidatedSessions.get(sessionId);
  const entry = await readPersistedSessionCache(sessionId);
  const rejected = !isCurrent() ? 'navigation-or-auth-changed'
    : !getSessionMeta(sessionId) ? 'session-missing'
      : revision !== invalidatedSessions.get(sessionId) ? 'invalidated' : null;
  if (rejected) {
    logSessionLoadDebug('session-cache:restore-rejected', { sessionId, reason: rejected });
    return false;
  }
  // preview 只改变列表投影，不能否决磁盘权威正文；新的网络正文则优先保留。
  if (sessionState.sessionCache.get(sessionId) !== before && getSessionContentAuthority(sessionId) === 'authoritative') return true;
  if (!entry || entry.contentAuthority !== 'authoritative') {
    logSessionLoadDebug('session-cache:disk-miss', { sessionId, reason: entry ? 'non-authoritative' : 'missing' });
    return false;
  }
  sessionState.sessionCache.set(sessionId, entry);
  pendingRestoredCacheFocus.add(entry);
  pruneSessionMemoryCache(sessionId);
  logSessionLoadDebug('session-cache:disk-hit', { sessionId, weight: entry.weight, version: entry.version,
    messageCount: entry.snapshot.messages.length, historyPending: !!entry.snapshot.historyPending });
  return true;
}

/** validator 与正文一起保存；正文变更时即失效，禁止把旧 ETag 绑定到另一份正文。 */
export function setSessionCacheValidator(sessionId: string, etag: string): void {
  const entry = sessionState.sessionCache.get(sessionId);
  if (!entry || entry.contentAuthority !== 'authoritative') return;
  entry.etag = etag;
  persistSessionCache(sessionId, entry);
}

export function getSessionCacheValidator(sessionId: string): string | null {
  return sessionState.sessionCache.get(sessionId)?.etag || null;
}
