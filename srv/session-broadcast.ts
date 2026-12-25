import type { AgySessionOptions } from '../src/shared/agy-session-options';
import { projectTurnModel } from './turn-model';
import { buildRunningAssistantMessage } from './running-assistant-projection';
// 会话广播 adapter：集中维护 ordered event、旧式 session_info 回退和 viewer 去重。

import { projectMessageToolDetails } from './session-tool-details';
import { buildSessionTransportWindow } from './session-transport-window';
import { appendRunningAssistantWithoutDuplicate } from './session-message-view';
import { broadcastPrebuiltSessionList } from './session-list-broadcast';
import { shouldSendLegacySessionSnapshot } from './session-event-transport';
import { traceTerminalEventSend } from './session-terminal-delivery';
import { resolveSessionModelMeta } from './session-model-meta';
import { buildSessionSettingsMeta } from './session-snapshot-builder';
import { SNAPSHOT_PROJECTIONS } from '../src/session/snapshot-projection';
import type { PlogFn, RuntimeEntryLike, SessionLike, ViewerLike, WsSendFn } from './process-runner-types';
import { getSessionReadState } from './session-read-state';

type JsonRecord = Record<string, any>;

type BroadcastRuntimeEntryLike = JsonRecord & {
  codexCheckpointId?: string | null;
  fullText?: string;
  segments?: unknown[];
  toolCalls?: unknown[];
  viewers?: Set<ViewerLike>;
};

type SnapshotBuildOptions = {
  /** 启动快照只传尾部窗口；完整历史由客户端既有缓存或权威加载负责。 */
  tailCount?: number;
  turnTerminal?: boolean;
};

/** 大会话阈值；小于该值的 turn start 保留旧完整快照，避免扩大行为变化。 */
const TURN_START_TAIL_MIN_MESSAGES = 48;

/** 解析 tail 窗口；省略表示完整快照，非法值必须暴露，不能静默放大载荷。 */
function normalizeSnapshotTailCount(value: number | undefined): number {
  if (value === undefined) return Number.POSITIVE_INFINITY;
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`snapshot tailCount must be a non-negative integer; received ${value}`);
  }
  return value;
}

/** 统计当前会话在运行态可见的消息规模，用于决定 turn start 是否值得裁剪。 */
function countTurnStartMessages(session: SessionLike): number {
  return Array.isArray(session.messages) ? session.messages.length : 0;
}

type SessionBroadcastDeps = {
  activeProcesses: Map<string, RuntimeEntryLike>;
  initialHistoryCount: number;
  addViewer: (entry: RuntimeEntryLike, viewer: ViewerLike) => void;
  buildSessionModelMeta?: (session: SessionLike) => JsonRecord;
  buildSessionRuntimeMeta: (session: SessionLike) => JsonRecord;
  getAuthenticatedClients: () => Iterable<ViewerLike>;
  getSessionListSnapshot?: (options: JsonRecord) => unknown[] | null;
  getSessionAgent: (session: SessionLike) => string;
  getAgySessionOptions?: (session: SessionLike) => AgySessionOptions | null;
  getSessionFollowUpQueue?: (sessionId: string) => import('../src/shared/followup-queue').SessionQueueSnapshot;
  logCodexSteeringDebug: (entry: JsonRecord, event: string, payload?: JsonRecord) => void;
  plog?: PlogFn;
  resolveSessionDisplayModel?: (session: SessionLike) => string | null;
  saveSession: (session: SessionLike) => void;
  sendSessionList: (viewer: ViewerLike, options?: JsonRecord) => void;
  sessionEventStore: {
    appendAndCommit: (
      session: SessionLike,
      event: JsonRecord,
      onCommit: (committed: { sessionSeq: number }) => void,
    ) => JsonRecord | null;
  };
  sessionModelLabel: (session: SessionLike) => string;
  wsSend: WsSendFn;
  wsSessionMap: Map<ViewerLike, string>;
};

export function createSessionBroadcast(deps: SessionBroadcastDeps) {
  const {
    activeProcesses,
    initialHistoryCount,
    addViewer,
    buildSessionModelMeta,
    buildSessionRuntimeMeta,
    getAuthenticatedClients,
    getSessionListSnapshot,
    getSessionAgent,
    logCodexSteeringDebug,
    plog,
    resolveSessionDisplayModel,
    saveSession,
    sendSessionList,
    sessionEventStore,
    sessionModelLabel,
    wsSend,
    wsSessionMap,
  } = deps;

  // 构建 running assistant 身份对象；sendSessionSnapshot 和 buildOrderedSessionSnapshot 必须使用同一份输出。
  function buildRunningAssistant(
    activeEntry: RuntimeEntryLike | undefined,
    overrides: JsonRecord,
  ) {
    return buildRunningAssistantMessage(activeEntry, overrides);
  }

  function sendSessionSnapshot(ws: ViewerLike, session: SessionLike, overrides: JsonRecord = {}) {
    const computedIsRunning = activeProcesses.has(session.id);
    const activeEntry = activeProcesses.get(session.id);
    const followUpQueue = deps.getSessionFollowUpQueue?.(session.id) ?? { items: [], pausedReason: null };
    const modelMeta = resolveSessionModelMeta(session, { buildSessionModelMeta, resolveSessionDisplayModel });
    const runningAssistant = computedIsRunning ? buildRunningAssistant(activeEntry, overrides) : null;
    const clientMessages = Array.isArray(session.messages)
      ? session.messages.filter((message: JsonRecord) => !(
        computedIsRunning
        && message?.meta?.streamingCheckpointId === activeEntry?.codexCheckpointId
      )).slice()
      : [];
    if (runningAssistant && (String(runningAssistant.content || '').trim() || runningAssistant.toolCalls.length > 0 || runningAssistant.segments.length > 0)) {
      clientMessages.splice(0, clientMessages.length, ...appendRunningAssistantWithoutDuplicate(clientMessages, runningAssistant));
    }
    const window = buildSessionTransportWindow(session.id, { messages: clientMessages }, { recentCount: initialHistoryCount });
    logCodexSteeringDebug({ ws, sessionId: session.id }, 'session-info-sent', {
      updated: session.updated || null,
      isRunning: computedIsRunning,
      storedMessageCount: Array.isArray(session.messages) ? session.messages.length : 0,
      payloadMessageCount: window.messages.length,
      historyTotal: clientMessages.length,
      historyBuffered: window.messages.length,
      messageIdentities: clientMessages.slice(-6).map((message: JsonRecord) => ({
        role: message?.role || null,
        identity: message?.clientMessageId || message?.timestamp || null,
        contentLength: String(message?.content || '').length,
      })),
    });
    wsSend(ws, {
      type: 'session_info',
      sessionId: session.id,
      messages: window.messages,
      title: session.title,
      mode: session.permissionMode || 'yolo',
      model: sessionModelLabel(session),
      displayModel: modelMeta.displayModel || '',
      agent: getSessionAgent(session),
      ...getSessionReadState(session),
      cwd: session.cwd || null,
      projectId: session.projectId || null,
      totalCost: session.totalCost || 0,
      totalUsage: session.totalUsage || null,
      historyTotal: clientMessages.length,
      historyBuffered: window.messages.length,
      historyPending: clientMessages.length > window.messages.length,
      updated: session.updated,
      eventSequence: session.eventSequence || 0,
      isRunning: computedIsRunning,
      queuedMessages: followUpQueue.items,
      queuePausedReason: followUpQueue.pausedReason,
      ...(activeEntry ? { turnModel: projectTurnModel(activeEntry) } : {}),
      ...buildSessionSettingsMeta(session, getSessionAgent(session), deps.getAgySessionOptions),
      ...buildSessionRuntimeMeta(session),
      ...overrides,
    });
  }

  function collectLiveSessionViewers(sessionId: string, entry: RuntimeEntryLike | null = null) {
    const viewers = new Set<ViewerLike>();
    if (entry?.viewers instanceof Set) {
      for (const viewer of entry.viewers) {
        if (viewer?.readyState === 1) viewers.add(viewer);
      }
    }
    for (const client of getAuthenticatedClients()) {
      if (wsSessionMap.get(client) !== sessionId) continue;
      if (client?.readyState !== 1) continue;
      if (entry) addViewer(entry, client);
      viewers.add(client);
    }
    return Array.from(viewers);
  }

  /** 构建迁移期事件投影；旧 session_info 与事件使用同一份可见会话事实。 */
  function buildOrderedSessionSnapshot(
    session: SessionLike,
    overrides: JsonRecord = {},
    options: SnapshotBuildOptions = {},
  ) {
    const computedIsRunning = activeProcesses.has(session.id);
    const activeEntry = activeProcesses.get(session.id);
    const followUpQueue = deps.getSessionFollowUpQueue?.(session.id) ?? { items: [], pausedReason: null };
    const modelMeta = resolveSessionModelMeta(session, { buildSessionModelMeta, resolveSessionDisplayModel });
    const runningAssistant = computedIsRunning ? buildRunningAssistant(activeEntry, overrides) : null;
    const projectedMessages = Array.isArray(session.messages)
      ? session.messages.filter((message: JsonRecord) => !(computedIsRunning && message?.meta?.streamingCheckpointId === activeEntry?.codexCheckpointId)).slice()
      : [];
    let messages = projectedMessages;
    if (runningAssistant && (String(runningAssistant.content || '').trim() || runningAssistant.toolCalls.length > 0 || runningAssistant.segments.length > 0)) {
      messages = appendRunningAssistantWithoutDuplicate(projectedMessages, runningAssistant);
    }
    const historyTotal = messages.length;
    // 错误示范：不要把非法 tailCount 静默回退成完整快照；配置错误会变成巨型会话性能回归。
    const tailCount = normalizeSnapshotTailCount(options.tailCount);
    messages = Number.isFinite(tailCount)
      ? buildSessionTransportWindow(session.id, { messages }, { recentCount: tailCount }).messages
      : messages.map(message => projectMessageToolDetails(message, session.id));
    return {
      type: 'session_info', sessionId: session.id, messages, title: session.title,
      mode: session.permissionMode || 'yolo', model: sessionModelLabel(session), displayModel: modelMeta.displayModel || '',
      agent: getSessionAgent(session), ...getSessionReadState(session), cwd: session.cwd || null, projectId: session.projectId || null,
      totalCost: session.totalCost || 0, totalUsage: session.totalUsage || null, historyTotal,
      historyBuffered: messages.length, historyPending: historyTotal > messages.length, updated: session.updated, isRunning: computedIsRunning,
      queuedMessages: followUpQueue.items, queuePausedReason: followUpQueue.pausedReason,
      ...(activeEntry ? { turnModel: projectTurnModel(activeEntry) } : {}),
      projection: Number.isFinite(tailCount) && historyTotal > messages.length
        ? (options.turnTerminal ? SNAPSHOT_PROJECTIONS[2] : SNAPSHOT_PROJECTIONS[1])
        : null,
      ...buildSessionSettingsMeta(session, getSessionAgent(session), deps.getAgySessionOptions),
      ...buildSessionRuntimeMeta(session), ...overrides,
    };
  }

  function broadcastSessionSnapshot(
    session: SessionLike,
    entry: RuntimeEntryLike | null = null,
    overrides: JsonRecord = {},
    snapshotOptions: SnapshotBuildOptions = {},
  ) {
    const viewers = collectLiveSessionViewers(session.id, entry);
    const runtimeDetails = projectMessageToolDetails({ role: 'assistant', messageId: entry?.assistantMessageId,
      toolCalls: entry?.toolCalls || [], segments: entry?.segments || [] }, session.id);
    const snapshotOverrides = {
      fullText: entry?.fullText || '', toolCalls: runtimeDetails.toolCalls, segments: runtimeDetails.segments,
      firstResponseAt: entry?.firstResponseAt || null,
      lastAppendedAt: entry?.lastAppendedAt || null, ...overrides,
    };
    let orderedEvent: JsonRecord | null = null;
    try {
      // 大会话（>= 48 条）回合终态与启动广播对齐，仅下发尾部窗口（projection: turn_terminal_tail），
      // 避免每次回合完成经 WS 砸入数 MB 全量历史、把客户端 12 条尾窗瞬间撑爆导致视口跳变。
      const effectiveSnapshotOptions: SnapshotBuildOptions = snapshotOptions.turnTerminal
        && snapshotOptions.tailCount === undefined
        && countTurnStartMessages(session) >= TURN_START_TAIL_MIN_MESSAGES
        ? { ...snapshotOptions, tailCount: initialHistoryCount }
        : snapshotOptions;
      const snapshot: JsonRecord = buildOrderedSessionSnapshot(session, snapshotOverrides, effectiveSnapshotOptions);
      orderedEvent = sessionEventStore.appendAndCommit(
        session,
        { type: 'session_snapshot', payload: { snapshot, ...(snapshotOptions.turnTerminal ? { turnTerminal: true } : {}) } },
        (event) => {
          snapshot.eventSequence = event.sessionSeq;
          saveSession(session);
        },
      );
    } catch (error: unknown) {
      plog?.('ERROR', 'session_event_publish_failed', {
        sessionId: session?.id || null, message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : null,
      });
      for (const viewer of viewers) {
        wsSend(viewer, { type: 'session_event_correction', sessionId: session.id, message: '会话事件无法安全写入，请重新载入会话。' });
      }
    }
    if (typeof plog === 'function') {
      const storedMessages = Array.isArray(session?.messages) ? session.messages : [];
      const lastStoredMessage = storedMessages.length > 0 ? storedMessages[storedMessages.length - 1] : null;
      const lastStoredAssistant = [...storedMessages].reverse().find((message: JsonRecord) => message?.role === 'assistant') || null;
      plog('INFO', '[session-flow] session_snapshot_broadcast', {
        sessionId: session?.id || null,
        viewerCount: viewers.length,
        isRunning: overrides?.isRunning ?? activeProcesses.has(session.id),
        storedMessageCount: storedMessages.length,
        lastStoredMessageRole: lastStoredMessage?.role || null,
        lastStoredAssistantContentLength: String(lastStoredAssistant?.content || '').length,
        runningTextLength: String(entry?.fullText || '').length,
        runningSegmentCount: Array.isArray(entry?.segments) ? entry.segments.length : 0,
        runningToolCallCount: Array.isArray(entry?.toolCalls) ? entry.toolCalls.length : 0,
      });
    }
    for (const viewer of viewers) {
      if (orderedEvent) {
        if (snapshotOptions.turnTerminal) traceTerminalEventSend(viewer, {
          sessionId: session.id, eventId: orderedEvent.eventId, sessionSeq: orderedEvent.sessionSeq,
        }, 'broadcast', plog);
        wsSend(viewer, { type: 'session_event', event: orderedEvent });
      }
      // 已 ack 过权威事件的连接不再收短窗口回退；未 ack 连接保留旧式兼容路径。
      if (shouldSendLegacySessionSnapshot(viewer, session.id, orderedEvent)) {
        sendSessionSnapshot(viewer, session, snapshotOverrides);
      }
    }
    // 普通广播保留纠正/兼容策略；清理调用方可据此区分数据完成与实时同步失败。
    return orderedEvent !== null;
  }

  function broadcastSessionListForSession(sessionId: string, entry: RuntimeEntryLike | null = null, options: JsonRecord = {}) {
    // sent 用于同一次通知里去重：finalize 会先后通知观看者和所有已认证客户端，同一个 socket 只能收一次。
    const sent = options.sent instanceof Set ? options.sent : null;
    for (const viewer of collectLiveSessionViewers(sessionId, entry)) {
      if (sent?.has(viewer)) continue;
      sent?.add(viewer);
      sendSessionList(viewer, options);
    }
  }

  function broadcastSessionListToAuthenticatedClients(options: JsonRecord = {}) {
    const sent = options.sent instanceof Set ? options.sent : null;
    const clients = Array.from(getAuthenticatedClients());
    let sentCount = 0;
    for (const client of clients) {
      if (client?.readyState !== 1) continue;
      if (sent?.has(client)) continue;
      sent?.add(client);
      sendSessionList(client, options);
      sentCount += 1;
    }
    return sentCount;
  }

  /** 任务启动时：快照只给会话 viewer，但权威 running 列表必须通知所有已认证连接。 */
  function broadcastRunningSessionStart(
    session: SessionLike,
    entry: RuntimeEntryLike | null = null,
    overrides: JsonRecord = {},
  ) {
    // 启动瞬间还没有新增可见内容；只有大会话才改用尾部窗口，小型会话保留旧完整快照语义。
    const shouldUseTailSnapshot = countTurnStartMessages(session) >= TURN_START_TAIL_MIN_MESSAGES;
    broadcastSessionSnapshot(
      session,
      entry,
      overrides,
      shouldUseTailSnapshot ? { tailCount: initialHistoryCount } : {},
    );
    // 会话列表只构建一次再分发给所有人；forceRefresh 按客户端逐个重建会成倍占用事件循环。
    const listBuildStartedAt = Date.now();
    const prebuiltSessionList = typeof getSessionListSnapshot === 'function'
      ? getSessionListSnapshot({ forceRefresh: true })
      : null;
    const listBuildDurationMs = Date.now() - listBuildStartedAt;
    const { uniqueClientCount } = broadcastPrebuiltSessionList({
      targetViewers: collectLiveSessionViewers(session.id, entry),
      authenticatedClients: Array.from(getAuthenticatedClients()),
      sessions: prebuiltSessionList,
      sendSessionList,
    });
    plog?.('INFO', 'session_list_broadcast', {
      sessionId: session.id,
      trigger: 'turn_start',
      uniqueClientCount,
      refreshedClientCount: uniqueClientCount,
      prebuilt: Array.isArray(prebuiltSessionList),
      listBuildDurationMs,
    });
  }

  return {
    broadcastSessionListForSession,
    broadcastSessionListToAuthenticatedClients,
    broadcastRunningSessionStart,
    broadcastSessionSnapshot,
    buildOrderedSessionSnapshot,
    collectLiveSessionViewers,
    sendSessionSnapshot,
  };
}
