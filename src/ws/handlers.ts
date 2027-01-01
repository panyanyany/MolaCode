import type { SessionMeta } from '../types';
import type { CachedSessionSnapshot } from '../session/session-cache-types';
import type { ChatMessage, ChatTextDelta } from '../ui/chat/types';
import { chatImageCache } from '../ui/chat/generated-image-cache';
import { clearLocalLinkUnavailableCache } from '../ui/chat/session-image-gallery';
import { beginCompletionScrollTrace, recordCompletionScrollStage } from '../ui/chat/completion-scroll-debug';
import { getRenderedMessageElementsInOrder } from '../ui/chat/dom';
// === Server Message Handlers ===
// Dispatches WebSocket messages from the server to the correct handler.
import {
  gitState,
  sessionState as stateSessionState,
  connectionState,
  subscribeWorkspaceContext,
  subscribeAuthToken,
} from '../state';
import {
  normalizeSessionSnapshot, normalizeActiveRuntime, cacheSessionSnapshot,
  cloneMessages, updateCachedSession, cacheSessionModelChange, reconcileSessionCacheWithSessions,
  invalidateSessionCache,
  getSessionMeta, getAgentModeStorageKey, getSessionCacheDisposition, getSessionContentAuthority,
} from '../session/cache';
import { resolveStreamingDisplayModel } from '../shared/turn-model';
import {
  isAskQuestionToolSegment,
  isDuplicateAskQuestionFallbackPrefix,
  normalizeAskQuestionList,
} from '../shared/ask-question-tool';
import { rememberSessionPermissionMode, retainSessionPermissionModes } from '../session/session-permission-mode';
import { markStreamingAssistantMessage, resolveTurnStartedAtIso } from '../session/streaming-placeholder';
import { deepClone } from '../utils';
import { emitWsEvent, onWsEvent } from './events';
import { getAuthStartedAt, getWsConnectionId, send } from './connection';
import { getSessionInfoFrameBytes } from './frame-size';
import { replyIso } from '../session/reply-time';
import type { SkillBinding } from '../shared/skill-menu';
import { getPendingSteerRecord, queryUnconfirmedSteers, settleSteeringResult } from '../ui/codex-steering';
import { setSessionQueueState } from '../ui/followup-queue-bar';
import { reconcileStreamingQuestions } from '../session/streaming-question-history';
import { StreamingTurnReconciler, type StreamingCursor } from '../session/streaming-reconciler';
import { SessionReplayDeduplicator } from '../session/session-replay-dedupe';
import { reconcileRunningAssistantState } from '../session/streaming-recovery-applier';
import { streamingRenderScheduler } from '../ui/chat/streaming-render-scheduler';
import { showToast, showBrowserNotification } from '../ui/toast';
import { CUSTOM_MODEL_OPTION_VALUE, MODE_LABELS, SESSION_INITIAL_PRELOAD_LIMIT } from '../constants';
import {
  isCodexBubbleDebugEnabled,
  logCodexBubbleDebug,
  logCodexSteeringDebug,
  logRenderPerformanceDebug,
  logSessionDebug,
  logSessionFlowDebug,
  logSessionLoadDebug,
} from '../ui/session-debug';
import { handleRuntimeActivityMessage } from '../ui/runtime-activity';
import { toRuntimeActivitySegment, upsertRuntimeActivitySegment } from '../ui/chat/runtime-activity-segments';
import { handleAssetVersionChangedMessage } from './asset-version';
import { createSessionPreviewQueue } from '../session/session-preview-queue';
import { prefetchHttpSessionSnapshot, resetHttpSessionSnapshotCache } from '../session/http-session-loader';
import { createSessionLoadContext, getActiveSessionLoadContext } from '../session/session-load-context';
import { getHistoryResponseIgnoreReason } from '../session/history-request';
import {
  acceptsHistoryResponse,
  finishHistoryChunk,
  clearHistoryTask,
} from '../session/history-task-queue';
import { SessionSynchronizer, type SessionSyncResult, type SessionSyncStatus } from '../session/session-synchronizer';
import { decideSessionSnapshotApplication } from '../session/snapshot-sequence';
import { shouldPreserveStreamingSnapshot } from '../session/session-snapshot-policy';
import { hasUnrenderedSnapshotUserMessages } from '../ui/chat/dom';
import { retainedBodyReadState, getSnapshotBodyPreservationReason, mergeSnapshotHistoryWindow } from '../session/history-window-policy';
import { resolveSnapshotWritePolicy } from '../session/snapshot-write-policy';
import { logProjectRemoveDebug } from '../ui/project-remove-debug';
import { createSessionSyncRecovery, type SnapshotApplicationResult } from '../session/session-sync-recovery';
import { isAssistantLifecycleEvent } from '../session/message-protocol';
import { matchesSessionLoad } from '../session/session-load-identity';
import { setupRelaySessionControls } from "../ui/relay-session-controls";
import { showSidebarContextMenu, updateSessionUnreadPresentation } from "../ui/sidebar";
import { consumeSessionCreationIntent } from '../session/session-create-intent';
import { projectUnread, mergeUnreadState, type UnreadVersion } from '../session/unread-state';
let relayControls: ReturnType<typeof setupRelaySessionControls> | undefined;
// ---------------------------------------------------------------------------
// DI interface
// ---------------------------------------------------------------------------

export interface MessageHandlerDeps {
  // DOM refs
  loginOverlay: HTMLElement;
  appEl: HTMLElement;
  loginError: HTMLElement;
  rememberPw: HTMLInputElement | null;
  chatTitle: HTMLElement;
  modeSelect: HTMLSelectElement;
  msgInput: HTMLTextAreaElement;
  costDisplay: HTMLElement;
  sendBtn: HTMLElement;
  abortBtn: HTMLElement;

  // Session / chat
  openSession: (id: string, opts?: any) => void;
  getSessionViewTarget?: () => string | null;
  resetChatView: (agent: string) => void;
  restoreInitialSession: (agent: string) => void;
  renderSessionList: () => void;
  updateSessionItemLoadedMessageCount?: (sessionId: string) => void;
  setCurrentSessionRunningState: (running: boolean) => void;
  applySessionSnapshot: (snapshot: any, opts?: any) => void;
  finalizeLoadedSession: (sessionId: string) => void;
  finishSessionSwitch: (sessionId: string) => void;
  isBlockingSessionLoad: (sessionId: string) => boolean;
  prependHistoryMessages: (messages: any[], opts?: any) => { prependedCount: number; skippedCount: number };

  // Rendering
  renderWorkspaceInsights: () => void;
  renderGitPanel: () => void;
  updateGitPanelBadge: () => void;
  updateTopbarProjectDisplay?: () => void;
  applyGitSummaries?: (msg: any) => void;
  reloadGitFiles?: () => void;
  applyGitDetail?: (msg: any) => boolean;
  requestProjectsGitStatus?: (opts?: { force?: boolean; sessionId?: string; projectId?: string; eventSequence?: number; cwd?: string }) => void;
  onProjectsGitStatusUnsupported?: () => void;
  appendError: (msg: string, opts?: any) => void;
  appendSystemMessage: (msg: string | any) => void;
  clearSessionLoading: (sessionId?: string, loadRequestId?: string) => void;
  startGenerating: (source?: string) => void;
  startNextStreamingTurn: () => void;
  finishGenerating: (sessionId?: string, source?: string) => void;
  /** 按权威运行态渲染输入区发送/停止按钮；唯一入口。 */
  renderComposerRunState: (running: boolean) => void;
  renderStreamingSegments: (segments: any[]) => void;
  appendStreamingTextSegment: (text: string) => void;
  updateStreamingAssistantMeta: (message: any) => void;
  appendToolCall: (id: string, name: string, input: any, done: boolean, kind?: string | null, meta?: any) => void;
  updateToolCall: (id: string, result: any) => void;
  flushRender: () => void;
  scheduleRender: () => void;
  /** 流式文字增量的性能统计回调；不写入气泡内容。 */
  recordStreamingDeltaMetrics: (textLength: number) => void;
  markStreamingProcessTextSegments: () => void;
  renderPendingAttachments: () => void;
  autoResize: () => void;
  restoreComposerDraft?: (text: string, attachments?: any[], bindings?: SkillBinding[]) => boolean;

  // Auth / password
  showForceChangePassword: () => void;
  restoreRememberedPasswordInput: () => void;
  saveRememberedPassword: (pw: string) => void;
  clearRememberedPassword: () => void;
  handlePasswordChanged: (msg: any) => void;
  handleForcedLogout: (msg: any) => void;

  // Model pickers / UI
  updateAgentScopedUI: () => void;
  showOptionPicker: (title: string, opts: any[], active: string, cb: (v: string) => void) => void;
  showClaudeModelPicker: (entries: any[], models: any[], current: string, currentFull: string, onSelect?: (value: string) => void) => void;
  getCodexModelOptions: () => any[];
  getOpenCodeModelOptions: () => any[];
  getModelConfigCache: () => any;

  // Dynamic callbacks (may change over session lifetime)
  getNativeSessions: () => ((groups: any[]) => void) | null;
  getCodexSessions: () => ((sessions: any[]) => void) | null;
  getCwdSuggestions: () => ((paths: any[]) => void) | null;
  getDirectoryListing: () => ((msg: any) => void) | null;

  // Mutable state — app.ts is source of truth in Phase 2
  connectionState: any;
  sessionState: any;
  composeState: any;
  getPendingAuthPassword: () => string | null;
  setPendingAuthPassword: (v: string | null) => void;
  getSelectedAgent: () => string;
  setModelConfigCache: (v: any) => void;
  setCodexConfigCache: (v: any) => void;
  setOpencodeConfigCache: (v: any) => void;
  setProjects: (v: any[]) => void;
  getProjects: () => any[];
  getPendingProjectSaveCallback: () => ((projects: any[]) => void) | null;
  setPendingProjectSaveCallback: (v: ((projects: any[]) => void) | null) => void;
}

let _d: MessageHandlerDeps | null = null;
const previewQueue = createSessionPreviewQueue();
let previewAuthListenerInstalled = false;
const streamingReconciler = new StreamingTurnReconciler();
/** 只暴露回合身份，流式增量序号变化不影响输入区待发送的追加。 */
export function getActiveTurnIdentity(id: string) {
  const cursor = streamingReconciler.getCursor(id);
  return [cursor?.runtimeId, cursor?.turnSegmentStart];
}

const terminalAssistantKeys = new Set<string>();
const assistantKey = (sessionId: string, messageId: string): string => `${sessionId}\0${messageId}`;
const sessionSynchronizer = new SessionSynchronizer();
const replayDeduplicator = new SessionReplayDeduplicator();
export const sessionSyncRecovery = createSessionSyncRecovery(sessionSynchronizer, {
  getState: () => _d!.sessionState,
  open: (sessionId, options) => _d!.openSession(sessionId, options),
  publish: publishSessionSyncStatus,
  logFailure: (sessionId, reason) => logSessionLoadDebug('ws:session-event:snapshot-recovery-failed', { sessionId, reason }),
  notifyRetry: sessionId => showToast('会话同步需要重试，当前内容已保留。', sessionId),
});

/** 录制检查点保留同步器和流式对账游标，供隔离回放初始化。 */
export function captureMessageHandlerCheckpoint() {
  return { synchronization: sessionSynchronizer.captureCheckpoint(),
    streamingCursors: streamingReconciler.capture(),
    terminalAssistantKeys: [...terminalAssistantKeys],
    previewVersions: previewQueue.capture(), ...previewQueue.checkpoint() };
}

/** 此入口只供隔离回放恢复初态，不接收服务器诊断动作；兼容旧录制缺少 streamingCursors。 */
export function restoreMessageHandlerCheckpoint(
  checkpoint: Omit<ReturnType<typeof captureMessageHandlerCheckpoint>, 'streamingCursors'> & {
    streamingCursors?: Array<[string, StreamingCursor]>;
    resumedRuntimeIds?: unknown;
    resumedSessionIds?: unknown;
  },
): void {
  previewQueue.restore(checkpoint.previewVersions ?? [], checkpoint.preloadingSessionIds, checkpoint.activePreloadBatch,
    checkpoint.previewFallbacks, getPreviewQueueOptions());
  sessionSynchronizer.restoreCheckpoint(checkpoint.synchronization);
  replayDeduplicator.clearAll();
  streamingReconciler.restore(checkpoint.streamingCursors);
  terminalAssistantKeys.clear(); for (const key of checkpoint.terminalAssistantKeys ?? []) terminalAssistantKeys.add(key);
}

function logSessionFlow(event: string, payload: Record<string, unknown>): void {
  logSessionFlowDebug(event, payload);
}

/** 正常调度和检查点恢复共用适配，WS 结束后补取最新版本也有完整应用与认证边界。 */
function getPreviewQueueOptions() {
  return {
    // 初态恢复可先于 handler 装配；真正发请求时才读取当前认证，不能在纯恢复步骤依赖 UI。
    get authToken() { return _d!.connectionState.authToken; },
    apply: (message: Record<string, unknown>) => {
      if (message.type === 'session_info') applyPreviewSnapshot(message);
      else handleServerMessage(message);
    },
    fallback: (sessionId: string, loadRequestId: string) => {
      if (_d!.connectionState.ws?.readyState !== WebSocket.OPEN) return false;
      send({ type: 'preload_session', sessionId, loadRequestId, loadSource: 'session_list_preload', loadKind: 'preload' });
      return true;
    },
    log: logSessionLoadDebug,
  };
}

function streamingSnapshotDisplayModel(snapshot: any): string {
  return resolveStreamingDisplayModel(snapshot);
}

function ensureCachedStreamingAssistantMessage(snapshot: any): any {
  if (!Array.isArray(snapshot.messages)) snapshot.messages = [];
  const displayModel = streamingSnapshotDisplayModel(snapshot);
  const explicitModel = String((snapshot.turnModel ? snapshot.turnModel.model : snapshot.model) || '').trim();
  const nowIso = replyIso();
  // 本页新起的一轮没有服务端投影：状态与等待起点必须在这里补，否则 meta 会显示成「完成」。
  const turnStartedAt = resolveTurnStartedAtIso(snapshot.messages, nowIso);
  const lastMessage = snapshot.messages[snapshot.messages.length - 1];
  if (lastMessage?.role === 'assistant') {
    if (!Array.isArray(lastMessage.segments)) lastMessage.segments = [];
    if (snapshot.turnModel) Object.assign(lastMessage, snapshot.turnModel);
    else {
      if (!lastMessage.model && explicitModel) lastMessage.model = explicitModel;
      if (!lastMessage.displayModel && displayModel) lastMessage.displayModel = displayModel;
    }
    markStreamingAssistantMessage(lastMessage, turnStartedAt);
    return lastMessage;
  }
  const message = {
    role: 'assistant',
    content: '',
    segments: [],
    toolCalls: [],
    ...(snapshot.turnModel ?? { model: explicitModel, displayModel }),
    status: 'streaming',
    turnStartedAt,
    timestamp: nowIso,
    firstResponseAt: '',
    lastAppendedAt: '',
  };
  snapshot.messages.push(message);
  return message;
}

// 将缓存中的流式 assistant 切换到下一条独立 Codex turn。
function startNextCachedStreamingTurn(sessionId: string): void {
  updateCachedSession(sessionId, (snapshot) => {
    const previous = ensureCachedStreamingAssistantMessage(snapshot);
    // 运行身份只属于活段，封存段不能让终态索引屏蔽后续同 ID 增量。
    const identity = previous.status === 'streaming' ? {
      messageId: previous.messageId, assistantItemId: previous.assistantItemId,
    } : {};
    if (previous.status === 'streaming') {
      previous.status = 'completed';
      delete previous.messageId;
      delete previous.assistantItemId;
    }
    const nowIso = replyIso();
    const nextMessage = {
      ...identity,
      role: 'assistant',
      content: '',
      segments: [],
      toolCalls: [],
      model: previous.model || '',
      displayModel: previous.displayModel || '',
      status: 'streaming',
      // 同一轮里的下一个 turn 与服务端 entry.startedAtMs 口径一致：沿用本轮起点。
      turnStartedAt: previous.turnStartedAt || resolveTurnStartedAtIso(snapshot.messages, nowIso),
      timestamp: nowIso,
      firstResponseAt: '',
      lastAppendedAt: '',
    };
    snapshot.messages.push(nextMessage);
    snapshot.isRunning = true;
    snapshot.complete = false;
    logCodexBubbleDebug('cache-boundary', {
      sessionId,
      messageCount: snapshot.messages.length,
      assistantCount: snapshot.messages.filter((item: any) => item?.role === 'assistant').length,
      previousMessageIndex: snapshot.messages.indexOf(previous),
      nextMessageIndex: snapshot.messages.indexOf(nextMessage),
    });
  });
}

function touchAssistantMessageTimes(message: any, nowIso = replyIso()): void {
  if (!message.firstResponseAt) {
    message.firstResponseAt = message.timestamp || nowIso;
  }
  message.lastAppendedAt = nowIso;
}

function messageSignature(message: any): string {
  if (!message || typeof message !== 'object') return '';
  return JSON.stringify({
    role: message.role || '',
    timestamp: message.timestamp || '',
    content: message.content ?? '',
    attachments: Array.isArray(message.attachments) ? message.attachments : [],
    segments: Array.isArray(message.segments) ? message.segments : [],
    toolCalls: Array.isArray(message.toolCalls) ? message.toolCalls : [],
  });
}

function prependMessagesWithoutDuplication(existingMessages: any[], incomingMessages: any[]): any[] {
  const existing = Array.isArray(existingMessages) ? existingMessages : [];
  const incoming = Array.isArray(incomingMessages) ? incomingMessages : [];
  if (incoming.length === 0) return existing;
  const seen = new Set(existing.map((message) => messageSignature(message)).filter(Boolean));
  const dedupedIncoming = incoming.filter((message) => {
    const signature = messageSignature(message);
    if (!signature || seen.has(signature)) return false;
    seen.add(signature);
    return true;
  });
  return dedupedIncoming.concat(existing);
}

function syncCachedStreamingState(sessionId: string | null | undefined, updater: (snapshot: any, message: any) => void, rebuildTools = false) {
  const safeSessionId = typeof sessionId === 'string' ? sessionId : '';
  if (!safeSessionId) return;
  const updated = updateCachedSession(safeSessionId, (snapshot) => {
    const message = ensureCachedStreamingAssistantMessage(snapshot);
    snapshot.isRunning = true;
    snapshot.complete = false;
    updater(snapshot, message);
    if (!Array.isArray(message.segments)) message.segments = [];
    const textContent = message.segments
      .filter((segment: any) => segment?.type === 'text' && segment.phase !== 'process' && typeof segment.text === 'string')
      .map((segment: any) => segment.text)
      .join('');
    message.content = textContent;
    // 文本/运行状态增量不改变工具投影，保留工具对象身份和已计算的 JSON 权重。
    if (rebuildTools || !Array.isArray(message.toolCalls)) message.toolCalls = message.segments
      .filter((segment: any) => segment?.type === 'tool_call')
      .map((segment: any) => ({
        id: segment.id,
        name: segment.name,
        input: segment.input,
        result: segment.result,
        kind: segment.kind || null,
        meta: segment.meta || null,
        done: segment.done !== false,
      }));
    if (_d!.sessionState.currentAgent === 'codex' && isCodexBubbleDebugEnabled()) {
      logCodexBubbleDebug('cache-update', {
        sessionId: safeSessionId,
        messageCount: snapshot.messages.length,
        assistantCount: snapshot.messages.filter((item: any) => item?.role === 'assistant').length,
        currentMessageIndex: snapshot.messages.indexOf(message),
        segmentCount: message.segments.length,
        toolCallCount: message.toolCalls.length,
        contentLength: String(message.content || '').length,
        messageIdentity: message.clientMessageId || message.timestamp || null,
        messageOrder: snapshot.messages.slice(-12).map((item: any) => ({
          role: item?.role || null,
          identity: item?.clientMessageId || item?.timestamp || null,
          contentLength: String(item?.content || '').length,
        })),
      });
    }
  });
  // recipe 只修改草稿；UI 必须接收最终对象，不能把已撤销的 Immer Proxy 留在事件回调中。
  const message = updated?.messages[updated.messages.length - 1];
  if (message) _d!.updateStreamingAssistantMeta(message);
  return message;
}

function summarizeSessionSnapshotDecision(sessionId: string, incomingSnapshot: any): Record<string, unknown> {
  const cached = stateSessionState.sessionCache.get(sessionId) as any;
  return {
    sessionId,
    cachedUpdated: cached?.snapshot?.updated || cached?.version || null,
    incomingUpdated: incomingSnapshot?.updated || null,
    cachedCount: Array.isArray(cached?.snapshot?.messages) ? cached.snapshot.messages.length : null,
    incomingCount: Array.isArray(incomingSnapshot?.messages) ? incomingSnapshot.messages.length : null,
    cachedIsRunning: cached?.snapshot?.isRunning ?? null,
    incomingIsRunning: incomingSnapshot?.isRunning ?? null,
  };
}

export function mergeSnapshotMetadataPreservingMessagesWithResult(
  incomingSnapshot: CachedSessionSnapshot,
  originalBodyPreservationReason: ReturnType<typeof getSnapshotBodyPreservationReason> = null,
): {
  snapshot: CachedSessionSnapshot;
  bodyPreservationReason: ReturnType<typeof getSnapshotBodyPreservationReason>;
} {
  const sessionId = String(incomingSnapshot?.sessionId || '').trim();
  const cached = sessionId ? stateSessionState.sessionCache.get(sessionId)?.snapshot : null;
  if (!cached?.messages) return { snapshot: incomingSnapshot, bodyPreservationReason: null };
  // 替换语义、历史进度计算和“是否保留旧消息”统一由历史窗口策略决定。
  return {
    snapshot: mergeSnapshotHistoryWindow(cached, incomingSnapshot) as CachedSessionSnapshot,
    bodyPreservationReason: originalBodyPreservationReason
      || getSnapshotBodyPreservationReason(cached, incomingSnapshot),
  };
}

export function mergeSnapshotMetadataPreservingMessages(incomingSnapshot: CachedSessionSnapshot): CachedSessionSnapshot {
  return mergeSnapshotMetadataPreservingMessagesWithResult(incomingSnapshot).snapshot;
}

export function setupMessageHandlers(deps: MessageHandlerDeps): void {
  _d = deps;
  if (!previewAuthListenerInstalled) {
    previewAuthListenerInstalled = true;
    subscribeAuthToken(() => {
      retainSessionPermissionModes();
      previewQueue.reset();
      sessionSynchronizer.restoreCheckpoint([]);
      replayDeduplicator.clearAll();
      terminalAssistantKeys.clear();
      streamingReconciler.clearAll();
    });
    onWsEvent('connection_disconnected', () => {
      previewQueue.disconnected();
      replayDeduplicator.clearAll();
    });
  }
}

// 页面入口显式安装界面；协议依赖注入不读取或创建 DOM。
export function setupRelaySessionUi(): void {
  if (!_d) throw new Error('请先初始化消息处理器');
  const deps = _d;
  relayControls?.dispose();
  relayControls = setupRelaySessionControls({
    getContext: () => ({sessionId:deps.sessionState.currentSessionId,agent:deps.sessionState.currentAgent,cwd:deps.sessionState.currentCwd}),
    send, showMenu:showSidebarContextMenu, prompt:(message,initial)=>window.prompt(message,initial),
    notify:showToast,showSummary:message=>deps.appendSystemMessage(message),
    openSession:id=>deps.openSession(id,{forceSync:true}),subscribeContext:subscribeWorkspaceContext,
  });
}

function isActiveSessionScopedMessage(msg: any): boolean {
  const scopedSessionId = typeof msg?.sessionId === 'string' ? msg.sessionId.trim() : '';
  if (!scopedSessionId) return true;
  const currentSessionId = String(_d!.sessionState.currentSessionId || '').trim();
  return !!currentSessionId && scopedSessionId === currentSessionId;
}

// ---------------------------------------------------------------------------
// Individual handlers
// ---------------------------------------------------------------------------

function handleAuthResultMessage(msg: any): void {
  const pendingAuthPassword = _d!.getPendingAuthPassword();
  if (msg.success) {
    const authStarted = getAuthStartedAt();
    logSessionLoadDebug('client:auth-result', {
      success: true,
      durationMs: authStarted > 0 ? Date.now() - authStarted : null,
    });
    if (pendingAuthPassword !== null) {
      if (_d!.rememberPw?.checked) _d!.saveRememberedPassword(pendingAuthPassword);
      else _d!.clearRememberedPassword();
      _d!.setPendingAuthPassword(null);
    }
    _d!.connectionState.authToken = msg.token;
    localStorage.setItem('webcoding-token', msg.token);
    document.dispatchEvent(new CustomEvent('webcoding-auth-restored'));
    _d!.loginOverlay.hidden = true;
    _d!.appEl.hidden = false;
    queryUnconfirmedSteers(send);
    send({ type: 'get_codex_config' });
    send({ type: 'get_opencode_config' });
    send({ type: 'get_projects' });
    send({ type: 'get_quick_messages' });
    send({ type: 'get_debug_settings' });
    if (msg.mustChangePassword) {
      _d!.showForceChangePassword();
    } else {
      _d!.connectionState.pendingInitialSessionLoad = true;
    }
    return;
  }
  logSessionLoadDebug('client:auth-result', { success: false });
  const attemptedPassword = pendingAuthPassword;
  _d!.setPendingAuthPassword(null);
  _d!.connectionState.authToken = null;
  localStorage.removeItem('webcoding-token');
  document.dispatchEvent(new CustomEvent('webcoding-auth-failed'));
  _d!.loginOverlay.hidden = false;
  _d!.appEl.hidden = true;
  if (attemptedPassword === null) _d!.restoreRememberedPasswordInput();
  _d!.loginError.textContent = msg.error || '密码错误';
  _d!.loginError.hidden = false;
}

function handleSessionDebugMessage(msg: any): void {
  if (!['connection-efficiency', 'codex-steering'].includes(msg?.group) || typeof msg?.event !== 'string') return;
  if (msg.group === 'codex-steering') {
    logCodexSteeringDebug(msg.event, {
      ...(msg.payload && typeof msg.payload === 'object' ? msg.payload : {}),
      source: 'server',
    });
    return;
  }
  logSessionLoadDebug(msg.event, {
    ...(msg.payload && typeof msg.payload === 'object' ? msg.payload : {}),
    // 认证回执将页面连接编号和服务端 wsId 对齐，便于区分多个查看者。
    ...(msg.event === 'server:auth-success' ? { connectionId: getWsConnectionId() } : {}),
    source: 'server',
  });
}

function handleSessionListMessage(msg: any): void {
  const incomingSessions = Array.isArray(msg.sessions) ? msg.sessions.map((session: SessionMeta) => projectUnread(session.id, session)) : [];
  const currentSessionId = String(_d!.sessionState.currentSessionId || '').trim();
  const shouldPreserveCurrentRunning = !!(
    currentSessionId &&
    (_d!.composeState.isGenerating || _d!.sessionState.currentSessionRunning)
  );
  const nextSessions = shouldPreserveCurrentRunning
    ? incomingSessions.map((session: any) => {
      if (String(session?.id || '').trim() !== currentSessionId) return session;
      if (session?.isRunning) return session;
      return { ...session, isRunning: true };
    })
    : incomingSessions;
  logSessionFlow('ws:session-list', {
    count: nextSessions.length,
    currentSessionId: _d!.sessionState.currentSessionId || null,
    pendingInitialSessionLoad: !!_d!.connectionState.pendingInitialSessionLoad,
    activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId || null,
    currentSessionRunning: !!_d!.sessionState.currentSessionRunning,
    isGenerating: !!_d!.composeState.isGenerating,
  });
  _d!.sessionState.sessions = nextSessions;
  stateSessionState.sessions = _d!.sessionState.sessions;
  retainSessionPermissionModes(new Set(nextSessions.map((session: { id: string }) => session.id)));
  previewQueue.retain(new Set(nextSessions.map((session: { id?: unknown }) => String(session.id))));
  reconcileSessionCacheWithSessions();
  _d!.renderSessionList();
  const preloadSessionIds: string[] = [];
  for (const session of (_d!.sessionState.sessions || [])) {
    if (preloadSessionIds.length >= SESSION_INITIAL_PRELOAD_LIMIT) break;
    const sessionId = String(session?.id || '').trim();
    if (!sessionId || sessionId === _d!.sessionState.currentSessionId) continue;
    const cacheDisposition = getSessionCacheDisposition(sessionId);
    if (cacheDisposition === 'strong') continue;
    if (cacheDisposition === 'miss') previewQueue.forget(sessionId);
    // 仅自动预热顶部活跃会话（Top-K），其余冷门会话交由悬停/聚焦意图按需预取，避免全量扫描挤爆缓存与抢占首屏带宽。
    preloadSessionIds.push(sessionId);
  }
  if (preloadSessionIds.length > 0) {
    // 新前端批量预览走 HTTP；单个请求失败时才逐个降级到原 WebSocket preload。
    previewQueue.enqueue(preloadSessionIds.map(id => {
      const meta = getSessionMeta(id);
      return { id, version: meta?.updated ? `${meta.updated}:${!!meta.isRunning}` : null };
    }), getPreviewQueueOptions());
  }
  if (_d!.sessionState.currentSessionId) {
    const currentMetaRunning = !!getSessionMeta(_d!.sessionState.currentSessionId)?.isRunning;
    const shouldPreserveRunningFromSessionList = !currentMetaRunning
      && (_d!.composeState.isGenerating || _d!.sessionState.currentSessionRunning);
    if (!shouldPreserveRunningFromSessionList) {
      _d!.setCurrentSessionRunningState(currentMetaRunning);
    }
    _d!.updateTopbarProjectDisplay?.();
  }
  if (_d!.connectionState.pendingInitialSessionLoad) {
    logSessionFlow('ws:session-list:resolve-initial-load', {
      currentSessionId: _d!.sessionState.currentSessionId || null,
      selectedAgent: _d!.getSelectedAgent(),
    });
    _d!.connectionState.pendingInitialSessionLoad = false;
    const selected = _d!.getSessionViewTarget?.();
    const target = selected && getSessionMeta(selected) ? selected
      : _d!.sessionState.activeSessionLoad?.sessionId ?? _d!.sessionState.currentSessionId;
    if (target) {
      _d!.openSession(target, {
        forceSync: true,
        blocking: false,
        context: createSessionLoadContext('reconnect_resync'),
      });
    } else {
      _d!.restoreInitialSession(_d!.getSelectedAgent());
    }
  } else if (_d!.sessionState.currentSessionId && !getSessionMeta(_d!.sessionState.currentSessionId)) {
    // Avoid transient session-list jitter during active generation from force-resetting the chat view.
    if (_d!.composeState.isGenerating || _d!.sessionState.currentSessionRunning) {
      logSessionFlow('ws:session-list:skip-reset-missing-current', {
        currentSessionId: _d!.sessionState.currentSessionId,
        isGenerating: !!_d!.composeState.isGenerating,
        currentSessionRunning: !!_d!.sessionState.currentSessionRunning,
      });
      return;
    }
    logSessionFlow('ws:session-list:reset-missing-current', {
      currentSessionId: _d!.sessionState.currentSessionId,
      selectedAgent: _d!.getSelectedAgent(),
    });
    _d!.resetChatView(_d!.getSelectedAgent());
  }
}

/** 预览只在队列完成身份校验后进入真实快照处理；通知订阅者同样不能早于校验。 */
function applyPreviewSnapshot(msg: any): void {
  emitWsEvent('session_info', msg);
  handleSessionInfoMessage(msg);
}

/** 只归并列表里的阅读进度，不把较新的通知版本贴到旧正文或预览上。 */
function applyReadMetadata(msg: UnreadVersion & { sessionId?: string; type?: string }): void {
  if (!_d) return;
  const id = msg.sessionId;
  if (typeof id !== 'string' || !id || !Number.isSafeInteger(msg.notificationVersion)
    || !Number.isSafeInteger(msg.readVersion)) return;
  const unread = mergeUnreadState(id, msg);
  const sessions: SessionMeta[] = _d.sessionState.sessions;
  const current = sessions.find(item => item.id === id);
  if (current && (current.notificationVersion !== unread.notificationVersion || current.readVersion !== unread.readVersion
    || current.hasUnread !== unread.hasUnread)) {
    _d.sessionState.sessions = sessions.map(item => item === current ? { ...item, ...unread } : item);
    stateSessionState.sessions = _d.sessionState.sessions;
    if (current.hasUnread !== unread.hasUnread) updateSessionUnreadPresentation(id, unread.hasUnread);
  }
  if (msg.type === 'session_read_state') emitWsEvent('session_read_state', { sessionId: id, ...unread });
}

/** 权威加载先落地，再沿相同入口补齐窗口之后的有序事件。 */
function handleSessionInfoMessage(msg: any): SnapshotApplicationResult {
  const sessionId = msg?.sessionId;
  if (!msg?.preloadOnly) applyReadMetadata(msg);
  const awaitingSnapshot = !msg?.orderedEvent && !msg?.preloadOnly && sessionSyncRecovery.needsSnapshot(sessionId);
  if (!awaitingSnapshot) return applySessionInfoMessage(msg);
  const decision = sessionSyncRecovery.inspectSnapshot(sessionId, msg);
  if (decision.kind === 'unrelated') return { outcome: 'rejected' };
  if (decision.kind === 'invalid') {
    sessionSyncRecovery.fail(sessionId, 'invalid_snapshot_baseline');
    _d!.clearSessionLoading(sessionId, msg.loadRequestId);
    return { outcome: 'rejected' };
  }
  const application = applySessionInfoMessage(msg, true);
  if (application.outcome === 'applied') {
    replayDeduplicator.clear(sessionId);
    const result = sessionSynchronizer.recoverFromSnapshot(sessionId, decision.sequence);
    applySessionSyncResult(sessionId, result, decision.sequence > 0);
  }
  return application;
}

function applySessionInfoMessage(msg: any, isSnapshotRecovery = false): SnapshotApplicationResult {
  // 收到时刻：与 manager 记录的请求时刻相减，可把“发请求→收到”和“收到→首屏”分开计时。
  const receivedAt = Date.now();
  const rawMessages = Array.isArray(msg?.messages) ? msg.messages : [];
  logCodexSteeringDebug('client:session-info-before-normalize', {
    sessionId: msg?.sessionId || null,
    updated: msg?.updated || null,
    isRunning: !!msg?.isRunning,
    messageCount: rawMessages.length,
    userMessageCount: rawMessages.filter((message: any) => message?.role === 'user').length,
    messageIdentities: rawMessages.slice(-6).map((message: any) => ({
      role: message?.role || null,
      identity: message?.clientMessageId || message?.timestamp || null,
      contentLength: String(message?.content || '').length,
    })),
  });
  // 是否整体替换由唯一权威策略决定，避免这里再手写 authoritative/replaceMessages 判断。
  // normalize 可能先合并预览并还原旧投影；在丢失来源信息前记录本次正文保留原因。
  const cachedBeforeNormalize = stateSessionState.sessionCache.get(String(msg?.sessionId || ''));
  const originalBodyPreservationReason = getSnapshotBodyPreservationReason(cachedBeforeNormalize?.snapshot, msg);
  const preferIncomingMessages = resolveSnapshotWritePolicy(msg).replaceMessages;
  const snapshot = normalizeSessionSnapshot(msg, { preferIncomingMessages });
  const isActiveSessionLoadResponse = _d!.sessionState.activeSessionLoad?.sessionId === snapshot.sessionId;
  const knownSnapshotSequence = sessionSynchronizer.getLastAppliedSeq(snapshot.sessionId);
  const { trackSequence, isStaleSnapshot, shouldReplaceMessages, sameSequenceContentRefresh } = decideSessionSnapshotApplication({
    message: msg,
    snapshot,
    // 缓存运行时使用 { snapshot, version } 包装，沿用既有缓存适配边界。
    cached: stateSessionState.sessionCache.get(snapshot.sessionId) as any,
    knownSequence: knownSnapshotSequence,
    isActiveSessionLoadResponse,
    isSnapshotRecovery,
  });
  // 决策读取旧基线后，再按既有顺序更新同步器、缓存和视图。
  if (trackSequence && !resolveSnapshotWritePolicy(msg).lossyContent) {
    sessionSynchronizer.acceptSnapshot(snapshot.sessionId, msg?.eventSequence);
    if (sessionSynchronizer.getStatus(snapshot.sessionId) === 'synced' && !sessionSynchronizer.needsSnapshot(snapshot.sessionId)) {
      replayDeduplicator.clear(snapshot.sessionId);
    }
  }
  const mergedViewSnapshot = shouldReplaceMessages ? snapshot : mergeSnapshotMetadataPreservingMessages(snapshot);
  // 非替换快照不能让活动视图回退到服务端尾部短窗口；以缓存消息数作为最终保护边界。
  const cachedViewSnapshot = stateSessionState.sessionCache.get(snapshot.sessionId) as any;
  const cachedViewMessages = cachedViewSnapshot?.snapshot?.messages;
  const useCachedViewMessages = !shouldReplaceMessages
    && Array.isArray(cachedViewMessages)
    && cachedViewMessages.length > (Array.isArray(mergedViewSnapshot.messages) ? mergedViewSnapshot.messages.length : 0)
  const viewSnapshot = useCachedViewMessages
    ? {
        ...mergedViewSnapshot,
        messages: cloneMessages(cachedViewMessages),
        ...retainedBodyReadState(cachedViewSnapshot.snapshot, mergedViewSnapshot),
        // 视图沿用更长缓存时，同步分页计数，避免短窗口元数据触发错误的历史状态。
        historyBuffered: Math.max(
          cachedViewMessages.length,
          Number.isFinite(mergedViewSnapshot.historyBuffered) ? Number(mergedViewSnapshot.historyBuffered) : 0,
        ),
      }
    : mergedViewSnapshot;
  // 服务端偶尔保留 pending 标记但已返回完整数量；数量齐全时应视为完成，避免触发后续历史加载流程。
  if (Number.isFinite(viewSnapshot.historyBuffered)
    && Number.isFinite(viewSnapshot.historyTotal)
    && Number(viewSnapshot.historyBuffered) >= Number(viewSnapshot.historyTotal)) {
    viewSnapshot.historyPending = false;
    viewSnapshot.complete = true;
  }
  const messages = Array.isArray(viewSnapshot.messages) ? viewSnapshot.messages : [];
  logRenderPerformanceDebug('session-render-snapshot-decision', {
    sessionId: snapshot.sessionId || null,
    currentSessionId: _d!.sessionState.currentSessionId || null,
    activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId || null,
    activeLoadContextReason: _d!.sessionState.activeSessionLoad?.context?.reason || null,
    incomingMessageCount: rawMessages.length,
    normalizedMessageCount: Array.isArray(snapshot.messages) ? snapshot.messages.length : 0,
    viewMessageCount: messages.length,
    shouldReplaceMessages,
    preferIncomingMessages,
    sameSequenceContentRefresh,
    isActiveSessionLoadResponse,
    isStaleSnapshot,
    historyPending: !!viewSnapshot.historyPending,
    historyBuffered: Number.isFinite(viewSnapshot.historyBuffered) ? viewSnapshot.historyBuffered : null,
    historyTotal: Number.isFinite(viewSnapshot.historyTotal) ? viewSnapshot.historyTotal : null,
    preloadOnly: !!msg.preloadOnly,
  });
  logCodexSteeringDebug('client:session-info-message-window', {
    sessionId: snapshot.sessionId || null,
    currentSessionId: _d!.sessionState.currentSessionId || null,
    messageCount: messages.length,
    userMessageCount: messages.filter((message: any) => message?.role === 'user').length,
    shouldReplaceMessages,
    isRunning: !!viewSnapshot.isRunning,
  });
  if (!msg.preloadOnly) {
    logSessionFlow('ws:session-info', {
      sessionId: msg.sessionId || null,
      preloadOnly: false,
      currentSessionId: _d!.sessionState.currentSessionId || null,
      activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId || null,
      activeLoadBlocking: !!_d!.sessionState.activeSessionLoad?.blocking,
      messageCount: messages.length,
      isRunning: !!viewSnapshot.isRunning,
      historyPending: !!viewSnapshot.historyPending,
      historyBuffered: Number.isFinite(viewSnapshot.historyBuffered) ? viewSnapshot.historyBuffered : null,
      historyTotal: Number.isFinite(viewSnapshot.historyTotal) ? viewSnapshot.historyTotal : null,
      shouldReplaceMessages,
      sameSequenceContentRefresh,
      eventSequence: msg.eventSequence ?? null,
      knownSequenceBefore: knownSnapshotSequence,
    });
  }
  if (msg.preloadOnly) {
    // preload 快照通常只有服务端首屏窗口，不能覆盖客户端已经补齐的历史缓存。
    const mergedPreload = mergeSnapshotMetadataPreservingMessagesWithResult(snapshot, originalBodyPreservationReason);
    const cachedPreloadSnapshot = mergedPreload.snapshot;
    logSessionLoadDebug('history:load-context-response', {
      sessionId: snapshot.sessionId || null,
      requestSeq: null,
      loadSource: 'session_list_preload',
      loadKind: 'preload',
      loadScope: snapshot.sessionId === _d!.sessionState.currentSessionId ? 'in_session' : 'out_of_session',
      loadMode: 'session_snapshot',
      requestedCount: null,
      requestedRange: null,
      loadedCountBefore: null,
      loadedRangeBefore: null,
      returnedCount: rawMessages.length,
      returnedRange: Number.isFinite(cachedPreloadSnapshot.historyTotal)
        ? {
          start: Math.max(0, Number(cachedPreloadSnapshot.historyTotal) - rawMessages.length),
          end: Number(cachedPreloadSnapshot.historyTotal),
        }
        : null,
      loadedCountAfter: Array.isArray(cachedPreloadSnapshot.messages) ? cachedPreloadSnapshot.messages.length : 0,
      loadedRangeAfter: Number.isFinite(cachedPreloadSnapshot.historyTotal)
        ? {
          start: Math.max(0, Number(cachedPreloadSnapshot.historyTotal)
            - (Array.isArray(cachedPreloadSnapshot.messages) ? cachedPreloadSnapshot.messages.length : 0)),
          end: Number(cachedPreloadSnapshot.historyTotal),
        }
        : null,
      remaining: Number.isFinite(cachedPreloadSnapshot.historyRemaining) ? cachedPreloadSnapshot.historyRemaining : null,
      preload: true,
    });
    cacheSessionSnapshot(cachedPreloadSnapshot, { bodyPreservationReason: mergedPreload.bodyPreservationReason });
    // preload 只改缓存元数据时也会影响侧边栏“已缓存条数”，必须同步刷新既有 DOM。
    _d!.updateSessionItemLoadedMessageCount?.(snapshot.sessionId);
    return { outcome: 'rejected' };
  }
  document.dispatchEvent(new CustomEvent('webcoding-session-snapshot', {
    detail: {
      sessionId: snapshot.sessionId,
      snapshot,
      messages: snapshot.messages || [],
      isStaleSnapshot,
      orderedEvent: msg.orderedEvent === true,
    },
  }));

  const expectedSessionId = _d!.sessionState.activeSessionLoad?.sessionId;
  const isExpectedResponse = !expectedSessionId || expectedSessionId === msg.sessionId;
  const isCurrentSessionResponse = !!(
    _d!.sessionState.currentSessionId &&
    _d!.sessionState.currentSessionId === msg.sessionId
  );
  // 过期快照只同步会话元数据；当前视图若已有缓存/历史渲染，不再启动新的消息渲染 epoch。
  const skipMessageRender = isStaleSnapshot && isCurrentSessionResponse;
  const shouldApplyToView = !!(
    (_d!.sessionState.activeSessionLoad?.sessionId && _d!.sessionState.activeSessionLoad.sessionId === msg.sessionId) ||
    isCurrentSessionResponse
  );

  if (!isExpectedResponse && _d!.sessionState.activeSessionLoad?.blocking) {
    logSessionFlow('ws:session-info:ignored-stale-blocking', {
      sessionId: msg.sessionId || null,
      expectedSessionId: expectedSessionId || null,
      currentSessionId: _d!.sessionState.currentSessionId || null,
    });
    logSessionLoadDebug('ws:session-info:ignored-stale-blocking', {
      sessionId: msg.sessionId || null,
      expectedSessionId: expectedSessionId || null,
      currentSessionId: _d!.sessionState.currentSessionId || null,
      activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId || null,
    });
    return { outcome: 'rejected' };
  }

  if (!shouldApplyToView) {
    // 后台 session_info 也可能只是小窗口，不能覆盖目标会话已有的较大历史缓存。
    if (!isStaleSnapshot) {
      rememberTerminalMessages(msg.sessionId, snapshot.messages);
      if (msg.isRunning === false) streamingReconciler.clear(snapshot.sessionId);
    }
    const mergedSnapshot = mergeSnapshotMetadataPreservingMessagesWithResult(snapshot, originalBodyPreservationReason);
    cacheSessionSnapshot(mergedSnapshot.snapshot, { bodyPreservationReason: mergedSnapshot.bodyPreservationReason });
    _d!.updateSessionItemLoadedMessageCount?.(snapshot.sessionId);
    logSessionLoadDebug('ws:session-info:cached-without-apply:cache-state', {
      sessionId: snapshot.sessionId || null,
      cacheDisposition: getSessionCacheDisposition(snapshot.sessionId),
      currentSessionId: _d!.sessionState.currentSessionId || null,
      activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId || null,
      historyPending: !!msg.historyPending,
      historyBuffered: Number.isFinite(snapshot.historyBuffered) ? snapshot.historyBuffered : null,
      historyTotal: Number.isFinite(snapshot.historyTotal) ? snapshot.historyTotal : null,
    });
    logSessionLoadDebug('ws:session-info:cached-without-apply', {
      sessionId: msg.sessionId || null,
      currentSessionId: _d!.sessionState.currentSessionId || null,
      activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId || null,
      expectedSessionId: expectedSessionId || null,
      historyPending: !!msg.historyPending,
      preloadOnly: !!msg.preloadOnly,
    });
    logSessionFlow('ws:session-info:cached-without-apply', {
      sessionId: msg.sessionId || null,
      currentSessionId: _d!.sessionState.currentSessionId || null,
      activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId || null,
      expectedSessionId: expectedSessionId || null,
      historyPending: !!msg.historyPending,
      preloadOnly: !!msg.preloadOnly,
    });
    return { outcome: 'rejected' };
  }
  if (_d!.sessionState.activeSessionLoad?.sessionId === msg.sessionId) {
    _d!.sessionState.activeSessionLoad.snapshot = viewSnapshot;
  }
  const activeLoadContext = getActiveSessionLoadContext(_d!.sessionState.activeSessionLoad, msg.sessionId);
  const loadContext = activeLoadContext || (
    isCurrentSessionResponse
      ? createSessionLoadContext('active_session_refresh')
      : null
  );
  if (!activeLoadContext && loadContext) {
    logSessionLoadDebug('ws:session-info:fallback-active-session-context', {
      sessionId: msg.sessionId || null,
      reason: loadContext.reason,
    });
  }
  logSessionLoadDebug('ws:session-info:apply', {
    sessionId: msg.sessionId || null,
    activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId || null,
    loadContextReason: loadContext?.reason || null,
    immediate: _d!.isBlockingSessionLoad(msg.sessionId),
    isRunning: !!msg.isRunning,
    ...summarizeSessionSnapshotDecision(snapshot.sessionId, snapshot),
  });
  if (!shouldReplaceMessages) {
    logSessionFlow('ws:session-info:preserve-cached-messages', summarizeSessionSnapshotDecision(snapshot.sessionId, snapshot));
  }
  if (skipMessageRender) {
    logRenderPerformanceDebug('session-render-snapshot-render-skip', {
      sessionId: msg.sessionId || null,
      currentSessionId: _d!.sessionState.currentSessionId || null,
      reason: 'stale-current-session-snapshot',
      viewMessageCount: messages.length,
      historyPending: !!viewSnapshot.historyPending,
      historyBuffered: Number.isFinite(viewSnapshot.historyBuffered) ? viewSnapshot.historyBuffered : null,
      historyTotal: Number.isFinite(viewSnapshot.historyTotal) ? viewSnapshot.historyTotal : null,
    });
  }
  const recoverMissingUserMessages = msg.sessionId === _d?.sessionState.currentSessionId && !skipMessageRender && shouldReplaceMessages
    && hasUnrenderedSnapshotUserMessages(snapshot.sessionId, messages);
  const preserveStreaming = shouldPreserveStreamingSnapshot({
    isCurrentSession: msg.sessionId === _d!.sessionState.currentSessionId,
    isGenerating: !!_d!.composeState.isGenerating,
    currentSessionRunning: !!_d!.sessionState.currentSessionRunning,
    snapshotIsRunning: msg.isRunning,
    // 过期包和纯元数据刷新不能修复正文；同指纹分批树的临时缺口由 DOM 适配器排除。
    hasUnrenderedUserMessages: recoverMissingUserMessages,
  });
  if (recoverMissingUserMessages && msg.isRunning !== false) {
    logSessionLoadDebug('session-snapshot:recover-missing-user', {
      sessionId: snapshot.sessionId, messageCount: messages.length, reason: loadContext?.reason || null,
    });
  }
  // 运行投影诊断：复制这段即可判断「运行中内容是否随快照到达并被应用」。
  {
    const incomingMessages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    const appliedMessages = Array.isArray(viewSnapshot.messages) ? viewSnapshot.messages : [];
    // 尾部身份摘要：role / status / firstResponseAt，用于判断「运行中 assistant 是否与上一条
    // 助手气泡撞了身份、或中间是否缺少 user 消息」。
    const describeTail = (messages: any[]) => messages.slice(-4).map((m: any) => ({
      role: m?.role || null,
      status: m?.status || null,
      id: String(m?.messageId || m?.clientMessageId || '').slice(0, 8) || null,
      start: m?.firstResponseAt || m?.timestamp || null,
      len: String(m?.content || '').length,
    }));
    logSessionFlow('running-projection:apply', {
      sessionId: snapshot.sessionId || null,
      isCurrentSession: msg.sessionId === _d!.sessionState.currentSessionId,
      isRunning: !!msg.isRunning,
      preserveStreaming,
      shouldReplaceMessages,
      incomingMessageCount: incomingMessages.length,
      appliedMessageCount: appliedMessages.length,
      incomingTail: describeTail(incomingMessages),
      appliedTail: describeTail(appliedMessages),
      historyBuffered: Number.isFinite(viewSnapshot.historyBuffered) ? viewSnapshot.historyBuffered : null,
      historyTotal: Number.isFinite(viewSnapshot.historyTotal) ? viewSnapshot.historyTotal : null,
    });
  }
  if (msg.isRunning === false && !isStaleSnapshot) {
    streamingReconciler.clear(snapshot.sessionId);
  }
  _d!.applySessionSnapshot(viewSnapshot, {
    immediate: _d!.isBlockingSessionLoad(msg.sessionId),
    progressive: _d!.isBlockingSessionLoad(msg.sessionId),
    renderSource: 'ws_session_info',
    receivedAt,
    // WeakMap 中保存的是解压后 JSON 原始帧的精确 UTF-8 字节数，不是 WebSocket wire size。
    payloadBytes: getSessionInfoFrameBytes(msg),
    loadRequestId: typeof msg?.loadRequestId === 'string' ? msg.loadRequestId : null,
    skipMessageRender,
    suppressUnreadToast: false,
    preserveStreaming,
    forceRender: recoverMissingUserMessages,
    loadContext,
  });
  // 服务端权威回合模型到达时立即同步到正在流式渲染的占位气泡，避免早期本地猜测值锁死底栏。
  if (
    !isStaleSnapshot
    && msg.isRunning !== false
    && preserveStreaming
    && viewSnapshot.turnModel
    && msg.sessionId === _d!.sessionState.currentSessionId
  ) {
    const syncedSnapshot = updateCachedSession(msg.sessionId, (cached) => {
      cached.turnModel = deepClone(viewSnapshot.turnModel);
      const lastMessage = Array.isArray(cached.messages) ? cached.messages[cached.messages.length - 1] : null;
      if (lastMessage?.role === 'assistant' && lastMessage.status === 'streaming') {
        Object.assign(lastMessage, viewSnapshot.turnModel);
      }
    });
    const lastMessage = syncedSnapshot?.messages?.[syncedSnapshot.messages.length - 1];
    if (lastMessage?.role === 'assistant' && lastMessage.status === 'streaming') {
      _d!.updateStreamingAssistantMeta(lastMessage);
    }
  }
  // 问答挂载与运行态流式对账共用通过归属检查的正文，避免 preserveStreaming 吞掉服务端运行态进展。
  if (!isStaleSnapshot && shouldReplaceMessages) {
    const isAuthoritativeSnapshot = msg.orderedEvent === true || snapshot.authoritative === true;
    if (isAuthoritativeSnapshot) {
      // 同步监听器先校验新占位的会话和唯一身份，首次快照即可参与分段合并。
      document.dispatchEvent(new CustomEvent('webcoding-session-snapshot-applied', { detail: viewSnapshot }));
    }
    const tailMessage = messages[messages.length - 1];
    const runningAssistant = tailMessage?.role === 'assistant' && tailMessage?.status === 'streaming'
      ? tailMessage
      : null;
    const hasSnapshotCursor = Boolean(
      (typeof runningAssistant?.runtimeId === 'string' && runningAssistant.runtimeId.trim())
      || (typeof runningAssistant?.streamSeq === 'number' && Number.isFinite(runningAssistant.streamSeq)),
    );
    if (preserveStreaming && runningAssistant && msg.sessionId === _d!.sessionState.currentSessionId) {
      // 仅当服务端快照携带显式单调游标 (runtimeId / streamSeq) 时执行运行态原地对账；
      // 缺游标的旧快照无法证明领先于本地实时增量，必须退回只读保留 + 问答分段安全合并。
      const reconciled = hasSnapshotCursor
        ? reconcileRunningAssistant(snapshot.sessionId, runningAssistant, 'snapshot')
        : false;
      if (!reconciled && isAuthoritativeSnapshot) {
        // 本地流式游标已领先快照时保留本地新增量，只把快照里迟到的权威问答段落插回原位。
        const stream = document.getElementById('streaming-msg');
        const mountedId = stream?.dataset.sessionId === snapshot.sessionId ? stream?.dataset.assistantMessageId : undefined;
        const segments = reconcileStreamingQuestions(snapshot.sessionId, runningAssistant, mountedId);
        if (_d && segments && mountedId && mountedId === runningAssistant?.messageId) {
          streamingRenderScheduler.cancel();
          _d.composeState.pendingText = '';
          _d.renderStreamingSegments(segments);
        }
      }
    } else if (!preserveStreaming && runningAssistant && hasSnapshotCursor && msg.isRunning === true
      && msg.sessionId === _d!.sessionState.currentSessionId) {
      // 冷打开运行中会话时记录快照游标，阻挡后续迟到的旧增量帧重复拼接。
      streamingReconciler.recordCursor(snapshot.sessionId, runningAssistant.runtimeId, runningAssistant.streamSeq);
    }
  }
  if (!preserveStreaming) cacheSessionSnapshot(viewSnapshot);
  logSessionLoadDebug('ws:session-info:cache-after-apply', {
    sessionId: viewSnapshot.sessionId || null,
    cacheDisposition: getSessionCacheDisposition(viewSnapshot.sessionId),
    complete: !!viewSnapshot.complete,
    historyPending: !!viewSnapshot.historyPending,
    historyBuffered: Number.isFinite(viewSnapshot.historyBuffered) ? viewSnapshot.historyBuffered : null,
    historyTotal: Number.isFinite(viewSnapshot.historyTotal) ? viewSnapshot.historyTotal : null,
    currentSessionId: _d!.sessionState.currentSessionId || null,
    activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId || null,
  });
  // 收尾可能重写同一份缓存，先完成收尾，再捕获实际持有的正文引用。
  const appliedResult = (): SnapshotApplicationResult => {
    const representation = shouldReplaceMessages && !preserveStreaming
      ? stateSessionState.sessionCache.get(snapshot.sessionId)?.snapshot : undefined;
    return { outcome: 'applied', ownsRepresentation: representation
      ? () => stateSessionState.sessionCache.get(snapshot.sessionId)?.snapshot === representation : undefined };
  };
  if (_d!.sessionState.activeSessionLoad?.sessionId === msg.sessionId) {
    if (viewSnapshot.historyPending) {
      logSessionLoadDebug('ws:session-info:await-history', {
        sessionId: msg.sessionId || null,
        historyTotal: Number.isFinite(viewSnapshot.historyTotal) ? viewSnapshot.historyTotal : null,
        historyBuffered: Number.isFinite(viewSnapshot.historyBuffered) ? viewSnapshot.historyBuffered : null,
      });
      return appliedResult();
    }
    _d!.finalizeLoadedSession(msg.sessionId);
    if (loadContext?.reason === 'reconnect_resync') {
      logSessionLoadDebug('client:connection-recovery-complete', {
        sessionId: msg.sessionId || null,
        messageCount: messages.length,
        historyPending: false,
      });
    }
    return appliedResult();
  }
  logSessionFlow('ws:session-info:finish-nonactive', {
    sessionId: msg.sessionId || null,
    currentSessionId: _d!.sessionState.currentSessionId || null,
    activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId || null,
  });
  _d!.finishSessionSwitch(msg.sessionId);
  return appliedResult();
}

function validateSessionEvent(event: any): string | null {
  if (!event || typeof event !== 'object') return 'event 不是对象';
  if (typeof event.eventId !== 'string' || !event.eventId.trim()) return 'eventId 无效';
  if (typeof event.sessionId !== 'string' || !event.sessionId.trim()) return 'sessionId 无效';
  if (!Number.isSafeInteger(event.sessionSeq) || event.sessionSeq <= 0) return 'sessionSeq 必须是正整数';
  if (typeof event.type !== 'string' || !event.type.trim()) return 'type 无效';
  if (typeof event.timestamp !== 'string' || !event.timestamp.trim()) return 'timestamp 无效';
  if (!event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) return 'payload 无效';
  const snapshot = event.payload.snapshot;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return 'payload.snapshot 无效';
  if (snapshot.sessionId !== event.sessionId) return 'snapshot.sessionId 与 event.sessionId 不一致';
  return null;
}

/** 同步状态的通知和 ACK 由协议入口共用，缓存和视图沿用原有快照渲染器。 */
function publishSessionSyncStatus(sessionId: string, status: SessionSyncStatus): void {
  document.dispatchEvent(new CustomEvent('webcoding-session-sync-status', { detail: { sessionId, status } }));
}

function applySessionSyncResult(sessionId: string, result: SessionSyncResult, acknowledgeBaseline = false): void {
  publishSessionSyncStatus(sessionId, result.status);
  if (result.replayAfter !== undefined) {
    const shouldSend = replayDeduplicator.shouldSend(sessionId, result.replayAfter, Date.now(), () => {
      // 窗口到期时若该会话仍处于 syncing 且未转入快照校正，则按当前最新水位补发一次重放，避免新缺口永久卡住。
      if (sessionSynchronizer.getStatus(sessionId) === 'syncing' && !sessionSynchronizer.needsSnapshot(sessionId)) {
        const latestAfterSeq = sessionSynchronizer.getLastAppliedSeq(sessionId);
        if (replayDeduplicator.shouldSend(sessionId, latestAfterSeq)) {
          send({ type: 'replay_session_events', sessionId, afterSeq: latestAfterSeq });
        }
      }
    });
    if (shouldSend) {
      send({ type: 'replay_session_events', sessionId, afterSeq: result.replayAfter });
    }
  } else {
    replayDeduplicator.clear(sessionId);
  }
  for (const orderedEvent of result.apply) {
    if (orderedEvent.payload.turnTerminal === true && sessionId === _d?.sessionState.currentSessionId) {
      beginCompletionScrollTrace(sessionId, orderedEvent.eventId, orderedEvent.sessionSeq);
    }
    const application = applySessionInfoMessage({
      ...(orderedEvent.payload.snapshot as Record<string, unknown>),
      type: 'session_info',
      orderedEvent: true,
      eventSequence: orderedEvent.sessionSeq,
    });
    if (orderedEvent.payload.turnTerminal === true && _d) {
      const isCurrentSession = sessionId === _d.sessionState.currentSessionId;
      if (isCurrentSession) recordCompletionScrollStage(sessionId, 'terminal-after-apply', { outcome: application.outcome }, true);
      logSessionLoadDebug('ws:terminal-event:apply-result', {
        sessionId, eventId: orderedEvent.eventId, sessionSeq: orderedEvent.sessionSeq,
        outcome: application.outcome, connectionId: getWsConnectionId(),
        isCurrentSession,
        currentSessionRunning: isCurrentSession ? !!_d.sessionState.currentSessionRunning : null,
        isGenerating: isCurrentSession ? !!_d.composeState.isGenerating : null,
      });
    }
  }
  if (acknowledgeBaseline || result.apply.length > 0) {
    send({ type: 'session_event_ack', sessionId, lastAppliedSeq: sessionSynchronizer.getLastAppliedSeq(sessionId) });
  }
}

function handleSessionEventMessage(msg: any): void {
  const event = msg?.event;
  const validationError = validateSessionEvent(event);
  if (validationError) {
    const sessionId = typeof event?.sessionId === 'string' ? event.sessionId.trim() : '';
    logSessionLoadDebug('ws:session-event:invalid', {
      sessionId: sessionId || null,
      eventId: event?.eventId || null,
      sessionSeq: event?.sessionSeq ?? null,
      reason: validationError,
    });
    if (sessionId) handleSessionEventCorrectionMessage({ sessionId, message: validationError });
    return;
  }
  const result = sessionSynchronizer.receive(event);
  if (event.payload.turnTerminal === true) {
    logSessionLoadDebug('ws:terminal-event:received', {
      sessionId: event.sessionId, eventId: event.eventId, sessionSeq: event.sessionSeq,
      connectionId: getWsConnectionId(), ignored: result.ignored, replayAfter: result.replayAfter ?? null,
    });
  }
  logSessionFlow('running-projection:ordered-event', {
    sessionId: event.sessionId,
    sessionSeq: event.sessionSeq,
    applied: result.apply.length,
    ignored: !!result.ignored,
    hasGap: result.replayAfter !== undefined,
    status: result.status,
    isCurrentSession: event.sessionId === _d!.sessionState.currentSessionId,
  });
  applySessionSyncResult(event.sessionId, result);
  if (sessionSynchronizer.needsSnapshot(event.sessionId)) sessionSyncRecovery.request(event.sessionId);
}

function handleSessionEventCorrectionMessage(msg: any): void {
  const sessionId = String(msg?.sessionId || '').trim();
  if (!sessionId) return;
  replayDeduplicator.clear(sessionId);
  const status = sessionSynchronizer.requireSnapshot(sessionId);
  logSessionLoadDebug('ws:session-event:snapshot-recovery-required', { sessionId, reason: msg?.message || null });
  publishSessionSyncStatus(sessionId, status);
  sessionSyncRecovery.request(sessionId);
}

function handleSessionHistoryChunkMessage(msg: any): void {
  const responseTotal = Number.isFinite(msg.historyTotal) ? Number(msg.historyTotal) : null;
  const responseStart = Number.isFinite(msg.historyRemaining) ? Number(msg.historyRemaining) : null;
  const responseEnd = responseStart !== null
    ? responseStart + (Array.isArray(msg.messages) ? msg.messages.length : 0)
    : null;
  const currentSessionId = String(_d!.sessionState.currentSessionId || '').trim();
  const loadedCountBefore = Number.isFinite(msg.loadedCountBefore)
    ? Number(msg.loadedCountBefore)
    : Number(_d!.sessionState.currentHistoryBuffered) || 0;
  logSessionFlow('ws:session-history-chunk', {
    sessionId: msg.sessionId || null,
    requestSeq: Number.isFinite(msg.requestSeq) ? msg.requestSeq : null,
    remaining: Number.isFinite(msg.remaining) ? msg.remaining : null,
    currentSessionId: _d!.sessionState.currentSessionId || null,
    loadedHistorySessionId: _d!.sessionState.loadedHistorySessionId || null,
    activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId || null,
  });
  logSessionLoadDebug('history:load-context-response', {
    sessionId: msg.sessionId || null,
    requestSeq: Number.isFinite(msg.requestSeq) ? msg.requestSeq : null,
    loadSource: msg.loadSource || 'unknown',
    loadKind: msg.loadKind || 'history_page',
    loadScope: msg.loadScope || (msg.sessionId === currentSessionId ? 'in_session' : 'out_of_session'),
    loadMode: 'history_page',
    requestedCount: Number.isFinite(msg.requestedCount) ? Number(msg.requestedCount) : null,
    requestedRange: msg.requestedRange || null,
    loadedCountBefore,
    loadedRangeBefore: msg.loadedRangeBefore || (responseTotal === null ? null : {
      start: Math.max(0, responseTotal - loadedCountBefore),
      end: responseTotal,
    }),
    returnedCount: Array.isArray(msg.messages) ? msg.messages.length : 0,
    returnedRange: responseStart === null || responseEnd === null
      ? null
      : { start: responseStart, end: responseEnd },
    loadedAnchor: typeof msg.loadedAnchor === 'string' ? msg.loadedAnchor : null,
    anchorResolved: msg.anchorResolved === true,
    anchorIndex: Number.isFinite(msg.anchorIndex) ? Number(msg.anchorIndex) : null,
    loadedCountAfter: Number.isFinite(msg.historyBuffered) ? Number(msg.historyBuffered) : null,
    loadedRangeAfter: responseStart === null || responseTotal === null
      ? null
      : { start: responseStart, end: responseTotal },
    remaining: Number.isFinite(msg.historyRemaining) ? Number(msg.historyRemaining) : null,
    preload: false,
  });
  const responseRequestSeq = Number.isFinite(msg.requestSeq) ? msg.requestSeq : null;
  const isBackgroundTask = msg.sessionId !== _d!.sessionState.currentSessionId
    && acceptsHistoryResponse(msg.sessionId, responseRequestSeq);
  const ignoreReason = isBackgroundTask
    ? null
    : getHistoryResponseIgnoreReason({
      sessionId: msg.sessionId,
      currentSessionId: _d!.sessionState.currentSessionId,
      loadedHistorySessionId: _d!.sessionState.loadedHistorySessionId,
      activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId,
      expectedRequestSeq: _d!.sessionState.currentHistoryRequestSeq,
      responseRequestSeq,
    });
  if (ignoreReason) {
    logSessionLoadDebug('history:response-ignored', {
      sessionId: msg.sessionId || null,
      requestSeq: Number.isFinite(msg.requestSeq) ? msg.requestSeq : null,
      expectedRequestSeq: _d!.sessionState.currentHistoryRequestSeq || null,
      reason: ignoreReason,
      currentSessionId: _d!.sessionState.currentSessionId || null,
      loadedHistorySessionId: _d!.sessionState.loadedHistorySessionId || null,
      activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId || null,
    });
    return;
  }
  logRenderPerformanceDebug('session-render-history-chunk', {
    sessionId: msg.sessionId || null,
    currentSessionId: _d!.sessionState.currentSessionId || null,
    activeLoadSessionId: _d!.sessionState.activeSessionLoad?.sessionId || null,
    requestSeq: Number.isFinite(msg.requestSeq) ? msg.requestSeq : null,
    chunkMessageCount: Array.isArray(msg.messages) ? msg.messages.length : 0,
    historyRemaining: Number.isFinite(msg.historyRemaining) ? msg.historyRemaining : null,
    remaining: Number.isFinite(msg.remaining) ? msg.remaining : null,
    currentHistoryBuffered: _d!.sessionState.currentHistoryBuffered ?? null,
    currentHistoryPending: !!_d!.sessionState.currentHistoryPending,
    blocking: _d!.isBlockingSessionLoad(msg.sessionId),
  });
  document.dispatchEvent(new CustomEvent('webcoding-session-history-chunk', {
    detail: {
      sessionId: msg.sessionId,
      messages: cloneMessages(msg.messages || []),
      remaining: msg.remaining,
      requestSeq: msg.requestSeq,
    },
  }));

  const isCurrentSessionResponse = msg.sessionId === _d!.sessionState.currentSessionId;
  let prependedToView = { prependedCount: 0, skippedCount: 0 };
  if (isCurrentSessionResponse) {
    const blocking = _d!.isBlockingSessionLoad(msg.sessionId);
    prependedToView = _d!.prependHistoryMessages(msg.messages || [], {
      preserveScroll: !blocking,
      skipScrollbar: blocking,
    }) || { prependedCount: 0, skippedCount: 0 };
    logSessionLoadDebug('history:prepend-to-view', {
      sessionId: msg.sessionId || null,
      requestSeq: Number.isFinite(msg.requestSeq) ? msg.requestSeq : null,
      returnedCount: Array.isArray(msg.messages) ? msg.messages.length : 0,
      prependedCount: prependedToView.prependedCount,
      skippedCount: prependedToView.skippedCount,
      loadedAnchor: typeof msg.loadedAnchor === 'string' ? msg.loadedAnchor : null,
      anchorResolved: msg.anchorResolved === true,
      anchorIndex: Number.isFinite(msg.anchorIndex) ? Number(msg.anchorIndex) : null,
    });
  }
  // 目标会话的 pending 只能由本条响应决定；当前正在查看的会话状态不能污染后台任务。
  const historyPending = !!(msg.historyRemaining > 0 || msg.remaining > 0);
  const cachedBefore = (stateSessionState.sessionCache.get(msg.sessionId) as any)?.snapshot as any;
  const incomingMessages = cloneMessages(msg.messages || []);
  const mergedMessages = cachedBefore
    ? prependMessagesWithoutDuplication(cachedBefore.messages, incomingMessages)
    : incomingMessages;
  rememberTerminalMessages(msg.sessionId, incomingMessages);
  const historyBuffered = cachedBefore
    ? mergedMessages.length
    : Number.isFinite(msg.historyBuffered)
      ? Number(msg.historyBuffered)
      : Number(isCurrentSessionResponse ? _d!.sessionState.currentHistoryBuffered : loadedCountBefore) + mergedMessages.length;
  const historyTotal = Number.isFinite(cachedBefore?.historyTotal)
    ? Number(cachedBefore.historyTotal)
    : Number.isFinite(msg.historyTotal)
      ? Number(msg.historyTotal)
      : undefined;
  updateCachedSession(msg.sessionId, (snapshot) => {
    snapshot.messages = mergedMessages;
    snapshot.complete = !historyPending;
    snapshot.historyBuffered = historyBuffered;
    snapshot.historyPending = historyPending;
  });
  finishHistoryChunk(msg.sessionId, {
    requestSeq: responseRequestSeq,
    pending: historyPending,
    total: historyTotal,
    buffered: historyBuffered,
  });
  if (isCurrentSessionResponse) {
    _d!.sessionState.currentHistoryBuffered = historyBuffered;
    _d!.sessionState.currentHistoryPending = historyPending;
    _d!.sessionState.currentHistoryLoading = false;
    document.dispatchEvent(new CustomEvent('webcoding-history-state-changed', {
      detail: {
        source: 'session_history_chunk',
        sessionId: msg.sessionId,
        historyTotal: _d!.sessionState.currentHistoryTotal,
        historyBuffered: _d!.sessionState.currentHistoryBuffered,
        historyPending: _d!.sessionState.currentHistoryPending,
        historyLoading: _d!.sessionState.currentHistoryLoading,
        historyRemaining: msg.historyRemaining ?? null,
        remainingChunks: msg.remaining ?? null,
        requestSeq: Number.isFinite(msg.requestSeq) ? msg.requestSeq : null,
      },
    }));
  }
  if (_d!.sessionState.activeSessionLoad?.sessionId === msg.sessionId && !msg.remaining && !msg.historyRemaining) {
    const loadContext = _d!.sessionState.activeSessionLoad.context;
    const activeLoad = _d!.sessionState.activeSessionLoad;
    const historyRequestStartedAt = activeLoad.historyRequestStartedAt || 0;
    logSessionLoadDebug('history:complete', {
      requestSeq: activeLoad.historyRequestSeq || null,
      sessionId: msg.sessionId || null,
      messageCount: _d!.sessionState.currentHistoryBuffered,
      durationMs: historyRequestStartedAt ? Date.now() - historyRequestStartedAt : null,
      historyPending: false,
    });
    _d!.finalizeLoadedSession(msg.sessionId);
    if (loadContext?.reason === 'reconnect_resync') {
      logSessionLoadDebug('client:connection-recovery-complete', {
        sessionId: msg.sessionId || null,
        messageCount: _d!.sessionState.currentHistoryBuffered,
        historyPending: false,
      });
    }
  }
}

function handleSessionRenamedMessage(msg: any): void {
  _d!.sessionState.sessions = _d!.sessionState.sessions.map(
    (session) => session.id === msg.sessionId ? { ...session, title: msg.title } : session,
  );
  stateSessionState.sessions = _d!.sessionState.sessions;
  updateCachedSession(msg.sessionId, (snapshot) => { snapshot.title = msg.title; });
  if (msg.sessionId === _d!.sessionState.currentSessionId) {
    _d!.chatTitle.textContent = msg.title;
  }
  _d!.renderSessionList();
}

/** 同步会话旗子视觉标记：仅更新列表元数据并重绘侧边栏，严禁调用 updateCachedSession 以免清除 HTTP ETag。 */
function handleSessionFlaggedMessage(msg: any): void {
  const flagged = Boolean(msg.flagged);
  _d!.sessionState.sessions = _d!.sessionState.sessions.map(
    (session) => session.id === msg.sessionId ? { ...session, flagged } : session,
  );
  stateSessionState.sessions = _d!.sessionState.sessions;
  _d!.renderSessionList();
}

/** 只把服务端助手身份绑定到当前会话的活气泡，给气泡内交互一个稳定挂载点。 */
function stampStreamingAssistantIdentity(frame: { sessionId?: unknown; messageId?: unknown; assistantItemId?: unknown }): void {
  const { sessionId, messageId } = frame;
  if (typeof sessionId !== 'string' || sessionId !== _d!.sessionState.currentSessionId
    || typeof messageId !== 'string' || !messageId) return;
  const bubble = document.getElementById('streaming-msg');
  if (bubble?.dataset?.sessionId !== sessionId) return;
  if (bubble.dataset.assistantMessageId !== messageId) bubble.dataset.assistantMessageId = messageId;
  // 多子回合落盘会分配独立 messageId，保留运行条目的身份以对齐各段虚拟行。
  if (typeof frame.assistantItemId === 'string' && frame.assistantItemId) {
    bubble.dataset.assistantItemId = frame.assistantItemId;
  }
}

/** 实时终态与接受的快照共用有界身份索引，热路径只查键。 */
function rememberTerminalIdentity(sessionId: string, messageId: string): void {
  terminalAssistantKeys.add(assistantKey(sessionId, messageId));
  if (terminalAssistantKeys.size > 512) {
    const oldest = terminalAssistantKeys.values().next().value;
    if (oldest !== undefined) terminalAssistantKeys.delete(oldest);
  }
}

export function rememberTerminalMessages(sessionId: string, messages: ChatMessage[]): void {
  for (const message of messages.slice(-512)) {
    if (typeof message?.messageId === 'string' && message.messageId && (message.status === 'completed' || message.status === 'failed')) {
      rememberTerminalIdentity(sessionId, message.messageId);
    }
  }
}

function rememberTerminalAssistant(msg: unknown): void {
  if (!isAssistantLifecycleEvent(msg) || msg.type === 'assistant_started') return;
  rememberTerminalIdentity(msg.sessionId, msg.messageId);
}

function isTerminalAssistantFrame(msg: { sessionId?: string; messageId?: string }): boolean {
  const sessionId = msg.sessionId || _d!.sessionState.currentSessionId;
  if (!sessionId || !msg.messageId) return false;
  if (!terminalAssistantKeys.has(assistantKey(sessionId, msg.messageId))) {
    // 页面可能刚用磁盘缓存冷开，尚未经过服务端快照分发。
    if (_d!.composeState.isGenerating || !_d!.sessionState.sessionCache.get(sessionId)?.snapshot.messages.some(message =>
      message.messageId === msg.messageId && (message.status === 'completed' || message.status === 'failed'))) return false;
    rememberTerminalIdentity(sessionId, msg.messageId);
  }
  logCodexBubbleDebug('terminal-assistant-frame-ignored', { sessionId, messageId: msg.messageId });
  return true;
}

/** 检查实时增量帧是否早于当前单调游标；非过期帧会同步推进游标。 */
function shouldIgnoreStreamingDelta(
  msg: { type?: string; sessionId?: string; runtimeId?: string | null; streamSeq?: number | null },
  fallbackType: string,
): boolean {
  const sessionId = String(msg.sessionId || _d!.sessionState.currentSessionId || '').trim();
  const decision = streamingReconciler.decideDelta(sessionId, msg);
  if (decision.action === 'ignore') {
    logSessionFlow('ws:streaming-delta-stale-ignored', {
      sessionId: sessionId || null,
      type: msg.type || fallbackType,
      runtimeId: msg.runtimeId || null,
      streamSeq: msg.streamSeq ?? null,
      localCursor: streamingReconciler.getCursor(sessionId),
    });
    return true;
  }
  return false;
}

function handleTextDeltaMessage(msg: ChatTextDelta): void {
  if (!isActiveSessionScopedMessage(msg) || isTerminalAssistantFrame(msg)) return;
  if (shouldIgnoreStreamingDelta(msg, 'text_delta')) return;
  if (!_d!.composeState.isGenerating) {
    _d!.startGenerating('text_delta');
    stampStreamingAssistantIdentity(msg);
  }
  const separateTextSegment = msg.separateTextSegment === true;
  const phase = msg.phase === 'process' ? 'process' : msg.phase === 'final' ? 'final' : undefined;
  // 开关关闭时不构造 DOM 顺序摘要，避免高频文字增量拖慢流式渲染。
  if (_d!.sessionState.currentAgent === 'codex' && isCodexBubbleDebugEnabled()) {
    const orderedDomMessages = getRenderedMessageElementsInOrder();
    const streamingEl = document.getElementById('streaming-msg');
    logCodexBubbleDebug('text-delta-received', {
      sessionId: msg.sessionId || _d!.sessionState.currentSessionId || null,
      textLength: String(msg.text || '').length,
      phase: phase || 'default',
      assistantCount: orderedDomMessages.filter((item) => item.classList.contains('assistant')).length,
      streamingMessageIndex: streamingEl ? orderedDomMessages.indexOf(streamingEl) : -1,
      pendingTextLength: _d!.composeState.pendingText.length,
      activeBubbleId: streamingEl?.getAttribute('data-bubble-id') || null,
      domMessageOrder: orderedDomMessages.slice(-12).map((item) => ({
        role: item.classList.contains('assistant') ? 'assistant' : item.classList.contains('user') ? 'user' : 'system',
        identity: item.getAttribute('data-message-identity') || null,
        bubbleId: item.getAttribute('data-bubble-id') || null,
        isStreaming: item.id === 'streaming-msg',
      })),
    });
  }
  if (phase !== 'process') _d!.recordStreamingDeltaMetrics(String(msg.text || '').length);
  const nowIso = replyIso();
  let suppressAskFallbackStream = false;
  let flushNonFallbackFromSegments = false;
  const updatedMessage = syncCachedStreamingState(msg.sessionId || _d!.sessionState.currentSessionId, (_snapshot, message) => {
    touchAssistantMessageTimes(message, nowIso);
    const segments = Array.isArray(message.segments) ? message.segments : [];
    const lastSegment = segments[segments.length - 1];
    let targetSegment: any;
    let previousText = '';
    if (!separateTextSegment && lastSegment?.type === 'text' && (!phase || lastSegment.phase === phase)) {
      previousText = String(lastSegment.text || '');
      lastSegment.text = `${previousText}${msg.text || ''}`;
      targetSegment = lastSegment;
    } else {
      targetSegment = { type: 'text', text: msg.text || '', ...(phase ? { phase } : {}),
        ...(separateTextSegment ? { format: 'user-input-failure' } : {}) };
      segments.push(targetSegment);
    }
    message.segments = segments;
    // 流式阶段实时检测紧跟在 Run ask_question 之后的 Antigravity 纯文本兜底：命中前缀时抑制渲染，
    // 若后续增量转为真实补充正文，则通过整段重绘无缝补回，避免漏字。
    if (!separateTextSegment && phase !== 'process') {
      let prevIdx = segments.length - 2;
      while (prevIdx >= 0 && segments[prevIdx]?.type === 'text' && !String(segments[prevIdx].text || '').trim()) {
        prevIdx -= 1;
      }
      const prevSegment = prevIdx >= 0 ? segments[prevIdx] : null;
      if (prevSegment && isAskQuestionToolSegment(prevSegment)) {
        const questions = normalizeAskQuestionList(prevSegment.input);
        if (isDuplicateAskQuestionFallbackPrefix(targetSegment.text, questions)) {
          suppressAskFallbackStream = true;
        } else if (previousText && isDuplicateAskQuestionFallbackPrefix(previousText, questions)) {
          flushNonFallbackFromSegments = true;
        }
      }
    }
  });
  if (separateTextSegment) {
    _d!.appendStreamingTextSegment(msg.text);
    return;
  }
  if (suppressAskFallbackStream) {
    return;
  }
  if ((phase === 'process' || flushNonFallbackFromSegments) && updatedMessage?.segments) {
    _d!.composeState.pendingText = '';
    _d!.renderStreamingSegments(updatedMessage.segments);
    return;
  }
  _d!.composeState.pendingText += msg.text;
  _d!.scheduleRender();
}

function handleCodexTurnBoundaryMessage(msg: any): void {
  if (!isActiveSessionScopedMessage(msg)) return;
  const sessionId = String(msg.sessionId || _d!.sessionState.currentSessionId || '').trim();
  logCodexBubbleDebug('boundary-dispatched', {
    sessionId: sessionId || null,
    currentSessionId: _d!.sessionState.currentSessionId || null,
    isGenerating: !!_d!.composeState.isGenerating,
    assistantCount: document.querySelectorAll('#messages .msg.assistant').length,
  });
  if (sessionId) {
    // 记录多子回合切分起点，保证后续同 runtimeId 快照或 resume_generating 只对账当前子回合。
    streamingReconciler.markTurnBoundary(sessionId, msg.runtimeId, msg.turnSegmentStart);
    startNextCachedStreamingTurn(sessionId);
  }
  _d!.startNextStreamingTurn();
}

function handleToolStartMessage(msg: any): void {
  if (!isActiveSessionScopedMessage(msg) || isTerminalAssistantFrame(msg)) return;
  if (shouldIgnoreStreamingDelta(msg, 'tool_start')) return;
  if (!_d!.composeState.isGenerating) _d!.startGenerating('tool_start');
  if (_d!.composeState.pendingText) _d!.flushRender();
  // 结构化提问工具属于收尾交互内容，不应把其前面的结论正文降级为 process 灰态。
  if (!isAskQuestionToolSegment({ type: 'tool_call', name: msg.name, input: msg.input })) {
    _d!.markStreamingProcessTextSegments();
  }
  // 渲染器直接读取工具对象；错误示范：只用 Map 键保存身份，更新生图卡片时 tool.id 会丢失。
  _d!.composeState.activeToolCalls.set(msg.toolUseId, { id: msg.toolUseId, name: msg.name, input: msg.input, kind: msg.kind || null, meta: msg.meta || null, done: false });
  const nowIso = replyIso();
  syncCachedStreamingState(msg.sessionId || _d!.sessionState.currentSessionId, (_snapshot, message) => {
    touchAssistantMessageTimes(message, nowIso);
    const segments = Array.isArray(message.segments) ? message.segments : [];
    segments.push({
      type: 'tool_call',
      id: msg.toolUseId,
      name: msg.name,
      input: deepClone(msg.input),
      kind: msg.kind || null,
      meta: msg.meta ? deepClone(msg.meta) : null,
      done: false,
    });
    message.segments = segments;
  }, true);
  _d!.appendToolCall(msg.toolUseId, msg.name, msg.input, false, msg.kind || null, msg.meta || null);
}

function handleToolEndMessage(msg: any): void {
  if (!isActiveSessionScopedMessage(msg) || isTerminalAssistantFrame(msg)) return;
  if (shouldIgnoreStreamingDelta(msg, 'tool_end')) return;
  if (_d!.composeState.activeToolCalls.has(msg.toolUseId)) {
    _d!.composeState.activeToolCalls.get(msg.toolUseId).done = true;
    if (msg.kind) _d!.composeState.activeToolCalls.get(msg.toolUseId).kind = msg.kind;
    if (msg.meta) _d!.composeState.activeToolCalls.get(msg.toolUseId).meta = msg.meta;
    _d!.composeState.activeToolCalls.get(msg.toolUseId).result = msg.result;
  }
  const nowIso = replyIso();
  syncCachedStreamingState(msg.sessionId || _d!.sessionState.currentSessionId, (_snapshot, message) => {
    touchAssistantMessageTimes(message, nowIso);
    const segments = Array.isArray(message.segments) ? message.segments : [];
    const toolSegment = segments.find((segment: any) => segment?.type === 'tool_call' && segment.id === msg.toolUseId);
    if (toolSegment) {
      toolSegment.done = true;
      if (msg.kind) toolSegment.kind = msg.kind;
      if (msg.meta) toolSegment.meta = deepClone(msg.meta);
      toolSegment.result = deepClone(msg.result);
    }
    message.segments = segments;
  }, true);
  _d!.updateToolCall(msg.toolUseId, msg.result);
}

function handleRuntimeActivityStreamMessage(msg: any): void {
  if (!isActiveSessionScopedMessage(msg) || isTerminalAssistantFrame(msg)) return;
  if (shouldIgnoreStreamingDelta(msg, 'runtime_activity')) return;
  if (!_d!.composeState.isGenerating) {
    logSessionDebug('stop-debug:activity-starts-generating', {
      sessionId: msg.sessionId || _d!.sessionState.currentSessionId || null,
      activityId: msg.activityId || null,
      sourceEventType: msg.sourceEventType || null,
      status: msg.status || null,
      currentSessionRunning: !!_d!.sessionState.currentSessionRunning,
    });
    _d!.startGenerating('runtime_activity');
  }
  const nowIso = replyIso();
  const nextSegment = toRuntimeActivitySegment(msg, _d!.sessionState.currentAgent || '', nowIso);
  if (!nextSegment) return;
  const updatedMessage = syncCachedStreamingState(msg.sessionId || _d!.sessionState.currentSessionId, (_snapshot, message) => {
    touchAssistantMessageTimes(message, nowIso);
    const segments = upsertRuntimeActivitySegment(Array.isArray(message.segments) ? message.segments : [], nextSegment);
    message.segments = segments;
  });
  if (updatedMessage?.segments) _d!.renderStreamingSegments(updatedMessage.segments);
}

function handleCostMessage(msg: any): void {
  if (!isActiveSessionScopedMessage(msg)) return;
  _d!.costDisplay.textContent = `$${msg.costUsd.toFixed(4)}`;
  if (_d!.sessionState.currentSessionId) {
    updateCachedSession(_d!.sessionState.currentSessionId, (snapshot) => { snapshot.totalCost = msg.costUsd; });
  }
  _d!.renderWorkspaceInsights();
}

function handleUsageMessage(msg: any): void {
  if (!isActiveSessionScopedMessage(msg)) return;
  if (msg.totalUsage) {
    const cacheText = msg.totalUsage.cachedInputTokens ? ` · cache ${msg.totalUsage.cachedInputTokens}` : '';
    _d!.costDisplay.textContent = `in ${msg.totalUsage.inputTokens} · out ${msg.totalUsage.outputTokens}${cacheText}`;
    if (_d!.sessionState.currentSessionId) {
      updateCachedSession(_d!.sessionState.currentSessionId, (snapshot) => { snapshot.totalUsage = deepClone(msg.totalUsage); });
    }
  }
  _d!.renderWorkspaceInsights();
}

function handleModeChangedMessage(msg: { mode?: string; sessionId?: string; permissionModeRevision?: number }): void {
  const { mode, sessionId, permissionModeRevision } = msg;
  if (!_d || !mode || !MODE_LABELS[mode]) return;
  if (sessionId && permissionModeRevision !== undefined
    && !rememberSessionPermissionMode(sessionId, mode, permissionModeRevision)) return;
  const updateMode = (snapshot: { mode?: string; permissionModeRevision?: number }) => {
    snapshot.mode = mode;
    if (permissionModeRevision !== undefined) snapshot.permissionModeRevision = permissionModeRevision;
  };
  const currentId = _d.sessionState.currentSessionId;
  const cacheId = sessionId || currentId;
  if (cacheId) updateCachedSession(cacheId, updateMode);
  if (sessionId && sessionId !== currentId) return;
  _d.sessionState.currentMode = mode;
  _d.modeSelect.value = mode;
  if (_d.sessionState.currentAgent !== 'agy') localStorage.setItem(getAgentModeStorageKey(_d.sessionState.currentAgent), mode);
  _d.updateAgentScopedUI();
  _d.renderWorkspaceInsights();
}

function handleSteerResultMessage(msg: any): void {
  logCodexSteeringDebug('client:steer-result', {
    sessionId: msg.sessionId || null,
    clientMessageId: msg.clientMessageId || null,
    accepted: !!msg.accepted,
    disposition: msg.disposition || null,
    currentSessionId: _d!.sessionState.currentSessionId || null,
    currentSessionRunning: !!_d!.sessionState.currentSessionRunning,
    isGenerating: !!_d!.composeState.isGenerating,
    message: msg.message || null,
  });
  const current = isActiveSessionScopedMessage(msg);
  const pending = getPendingSteerRecord(msg.clientMessageId);
  const { disposition, restored } = settleSteeringResult(msg, {
    isCurrentSession: current,
    canRestoreToInput: (attachments) => !_d!.msgInput.value.trim()
      && (attachments.length === 0
        || (_d!.composeState.pendingAttachments.length === 0 && (_d!.composeState.uploadingAttachments?.length ?? 0) === 0)),
    restoreDraft: (text, attachments, bindings) => {
      if (_d!.restoreComposerDraft) {
        return _d!.restoreComposerDraft(text, attachments, bindings);
      }
      _d!.msgInput.value = text;
      if (attachments.length > 0) {
        _d!.composeState.pendingAttachments = attachments.map((item) => ({ ...item }));
        _d!.renderPendingAttachments();
      }
      _d!.autoResize();
      return true;
    },
    appendError: (message) => _d!.appendError(message),
    showToast: (text) => showToast(text, msg.sessionId),
  });
  // 后台会话也要释放在途绑定，只有实际回填原文时才能恢复来源。
  emitWsEvent('steer_result', {
    hadBindings: pending?.sessionId === msg.sessionId && !!pending?.skillBindings?.length,
    sessionId: msg.sessionId,
    clientMessageId: msg.clientMessageId,
    accepted: !!msg.accepted,
    disposition,
    restored,
  });
}

function handleSessionQueueUpdatedMessage(msg: any): void {
  if (typeof msg?.sessionId !== 'string' || !msg.sessionId) return;
  setSessionQueueState(msg.sessionId, {
    items: Array.isArray(msg.items) ? msg.items : [],
    pausedReason: msg.pausedReason ?? null,
  });
  emitWsEvent('session_queue_updated', msg);
}

function handleQueuedMessageCancelledMessage(msg: any): void {
  const current = isActiveSessionScopedMessage(msg);
  let restored = false;
  if (current && msg?.restoreToInput && msg?.item) {
    const attachments = Array.isArray(msg.item.attachments) ? msg.item.attachments : [];
    if (_d!.restoreComposerDraft) {
      restored = _d!.restoreComposerDraft(String(msg.item.text || ''), attachments);
    } else {
      const canRestore = !_d!.msgInput.value.trim() && (attachments.length === 0 || _d!.composeState.pendingAttachments.length === 0);
      if (canRestore) {
        _d!.msgInput.value = String(msg.item.text || '');
        if (attachments.length > 0) {
          _d!.composeState.pendingAttachments = attachments.map((item: any) => ({ ...item }));
          _d!.renderPendingAttachments();
        }
        _d!.autoResize();
        _d!.msgInput.focus?.();
        restored = true;
      }
    }
    if (!restored) {
      showToast('已取消排队；输入框已有草稿或上传中的附件，未覆盖当前内容。', msg.sessionId);
    }
  }
  emitWsEvent('queued_message_cancelled', { ...msg, restored });
}

function handleModelChangedMessage(msg: any): void {
  if (msg.model === undefined || (msg.sessionId && msg.sessionId !== _d?.sessionState.currentSessionId)) return;
  const normalizedRuntime = normalizeActiveRuntime(msg.activeRuntime, _d!.sessionState.currentAgent, msg.model || '');
  _d!.sessionState.currentModel = msg.model || '';
  _d!.sessionState.currentActiveRuntime = normalizedRuntime;
  _d!.sessionState.currentRuntimeCount = Number.isFinite(msg.runtimeCount)
    ? msg.runtimeCount
    : (normalizedRuntime?.runtimeCount || 0);
  if (_d!.sessionState.currentSessionId) {
    cacheSessionModelChange(_d!.sessionState.currentSessionId, msg.model || '', {
      activeRuntime: normalizedRuntime ? deepClone(normalizedRuntime) : null,
      activeChannelKey: msg.activeChannelKey || normalizedRuntime?.channelKey || null,
      runtimeCount: Number.isFinite(msg.runtimeCount)
        ? msg.runtimeCount
        : (normalizedRuntime?.runtimeCount || 0),
    });
  }
  _d!.updateAgentScopedUI();
  _d!.renderWorkspaceInsights();
}

function handleModelListMessage(msg: any): void {
  const sessionId = _d!.sessionState.currentSessionId;
  function saveGlobalCustomModel(model: string): void {
    const current = _d!.getModelConfigCache();
    const customModels = Array.isArray(current?.customModels) ? [...current.customModels, model] : [model];
    send({ type: 'save_model_config', config: { customModels } });
  }
  function selectModel(agent: string, value: string): void {
    if (value === CUSTOM_MODEL_OPTION_VALUE) {
      const customValue = String(window.prompt('输入模型 ID', _d!.sessionState.currentModel || '') || '').trim();
      if (!customValue) return;
      saveGlobalCustomModel(customValue);
      send({ type: 'set_session_model', sessionId, agent, model: customValue });
      return;
    }
    send({ type: 'set_session_model', sessionId, agent, model: value });
  }
  if ((msg.agent || _d!.sessionState.currentAgent) === 'codex') {
    const options = Array.isArray(msg.entries) && msg.entries.length > 0 ? msg.entries : _d!.getCodexModelOptions();
    const activeValue = msg.currentFull || _d!.sessionState.currentModel || 'default';
    _d!.showOptionPicker('选择 Codex 模型', options, activeValue, (value) => selectModel('codex', value));
    return;
  }
  if ((msg.agent || _d!.sessionState.currentAgent) === 'opencode') {
    const options = Array.isArray(msg.entries) && msg.entries.length > 0 ? msg.entries : _d!.getOpenCodeModelOptions();
    const activeValue = msg.currentFull || _d!.sessionState.currentModel || 'default';
    _d!.showOptionPicker('选择 OpenCode 模型', options, activeValue, (value) => selectModel('opencode', value));
    return;
  }
  if (msg.models) {
    const entries = Array.isArray(msg.entries) ? [...msg.entries] : [];
    const builtinValues = new Set(entries.map((entry) => String(entry?.value || entry?.alias || '').trim()));
    const existing = new Set(entries.map((entry) => String(entry?.value || entry?.alias || '').trim()));
    for (const model of Array.isArray(_d!.getModelConfigCache()?.customModels) ? _d!.getModelConfigCache().customModels : []) {
      const normalizedModel = String(model || '').trim();
      if (!normalizedModel || existing.has(normalizedModel)) continue;
      existing.add(normalizedModel);
      entries.push({ alias: normalizedModel, value: normalizedModel, label: normalizedModel, desc: '全局自定义模型', pricing: '' });
    }
    _d!.showClaudeModelPicker(entries, msg.models, msg.current, msg.currentFull, (value) => {
      if (!builtinValues.has(value)) saveGlobalCustomModel(value);
      send({ type: 'set_session_model', sessionId, agent: 'claude', model: value });
    });
  }
}

/** 通过独立流式恢复应用层执行 HTTP 快照与 WS resume_generating 共用的单调原地对账。 */
function reconcileRunningAssistant(
  sessionId: string,
  payload: any,
  source: 'snapshot' | 'resume_generating',
): boolean {
  return reconcileRunningAssistantState({
    reconciler: streamingReconciler,
    sessionState: _d!.sessionState,
    composeState: _d!.composeState,
    sendBtn: _d!.sendBtn,
    abortBtn: _d!.abortBtn,
    setCurrentSessionRunningState: _d!.setCurrentSessionRunningState,
    startGenerating: _d!.startGenerating,
    renderComposerRunState: _d!.renderComposerRunState,
    renderStreamingSegments: _d!.renderStreamingSegments,
    flushRender: _d!.flushRender,
    appendToolCall: _d!.appendToolCall,
    updateToolCall: _d!.updateToolCall,
    stampStreamingAssistantIdentity,
    syncCachedStreamingState,
    logSessionFlow,
    logSessionDebug,
  }, sessionId, payload, source);
}

function handleResumeGeneratingMessage(msg: any): void {
  if (!isActiveSessionScopedMessage(msg)) return;
  const sessionId = String(msg.sessionId || _d!.sessionState.currentSessionId || '').trim();
  reconcileRunningAssistant(sessionId, msg, 'resume_generating');
}

function handleErrorMessage(msg: any): void {
  // 技能拒绝由发送入口按客户端消息身份恢复，迟到回执不能终止后续任务。
  if (msg?.code === 'skill_rejected') return emitWsEvent('error', msg);
  logSessionDebug('stop-debug:error', {
    sessionId: msg?.sessionId || null,
    currentSessionId: _d!.sessionState.currentSessionId || null,
    isGenerating: !!_d!.composeState.isGenerating,
    critical: !!msg?.critical,
    fatal: !!msg?.fatal,
    message: msg?.message || '发生未知错误',
  });
  if (typeof msg?.loadRequestId === 'string' && msg.loadRequestId) {
    if (!matchesSessionLoad(_d!.sessionState.activeSessionLoad, msg)) return;
    // 错误示范：只比较 currentSessionId 会丢掉冷打开/切换目标的错误；读取失败也不能结束回复生成。
    _d!.clearSessionLoading(msg.sessionId, msg.loadRequestId);
    const recovering = sessionSyncRecovery.fail(msg.sessionId, msg.message || 'load_failed');
    if (!recovering || msg.sessionId !== _d!.sessionState.currentSessionId) _d!.appendError(msg.message || '会话加载失败');
    return;
  }
  // 仅精确拦截旧版服务端不支持批量 Git 状态的无会话级提示，避免误吞其他真实错误。
  if (!msg?.sessionId && msg?.message === 'server.ts skeleton does not support: get_projects_git_status') {
    _d!.onProjectsGitStatusUnsupported?.();
    return;
  }
  if (!isActiveSessionScopedMessage(msg)) {
    // 非当前会话的致命/运行级错误同样清理流式游标，防止后续切回会话时残留旧游标。
    if (msg?.sessionId && !msg.loadRequestId) streamingReconciler.clear(String(msg.sessionId).trim());
    return;
  }
  const errorMsg = msg.message || '发生未知错误';
  _d!.appendError(errorMsg);
  if (msg.critical || msg.fatal) {
    showToast(`错误: ${errorMsg}`, null);
  }
  _d!.clearSessionLoading();
  const errorSessionId = String(msg.sessionId || _d!.sessionState.currentSessionId || '').trim();
  if (!_d!.composeState.isGenerating && _d!.sessionState.currentSessionId) {
    const stillRunning = !!getSessionMeta(_d!.sessionState.currentSessionId)?.isRunning;
    _d!.setCurrentSessionRunningState(stillRunning);
    if (!stillRunning && errorSessionId) streamingReconciler.clear(errorSessionId);
  }
  if (_d!.composeState.isGenerating) {
    if (errorSessionId) streamingReconciler.clear(errorSessionId);
    _d!.finishGenerating(undefined, 'error');
  }
}

/** 判断本轮终态有序事件是否已在当前客户端完整落地，避免 done/background_done 重复发起强制 HTTP 拉取。 */
function hasAppliedTerminalSequence(sessionId: string | null | undefined, eventSequence: unknown): boolean {
  if (!sessionId || typeof eventSequence !== 'number' || !Number.isSafeInteger(eventSequence) || eventSequence <= 0) {
    return false;
  }
  if (sessionSynchronizer.needsSnapshot(sessionId) || sessionSynchronizer.getStatus(sessionId) !== 'synced') {
    return false;
  }
  if (sessionSynchronizer.getLastAppliedSeq(sessionId) < eventSequence) return false;
  const cached = _d?.sessionState.sessionCache.get(sessionId)?.snapshot;
  return !!cached && cached.isRunning === false;
}

function handleBackgroundDoneMessage(msg: any): void {
  recordCompletionScrollStage(msg.sessionId, 'background-done', {
    activeLoadRequestId: _d!.sessionState.activeSessionLoad?.loadRequestId ?? null,
  });
  logSessionFlow('ws:background-done', {
    sessionId: msg.sessionId || null,
    currentSessionId: _d!.sessionState.currentSessionId || null,
    title: msg.title || null,
    status: msg.status || 'completed',
    error: msg.error || null,
  });
  const failed = msg.status === 'failed';
  if (msg.sessionId) streamingReconciler.clear(String(msg.sessionId).trim());
  showToast(failed ? '后台任务失败' : '后台任务已完成', msg.sessionId);
  const project = (_d!.getProjects() || []).find((item: any) => String(item?.id || '') === String(msg.projectId || ''));
  showBrowserNotification(msg.title, {
    status: msg.status || 'completed',
    error: msg.error || null,
    projectName: project?.name || '',
    durationMs: msg.durationMs,
  });
  if (msg.sessionId === _d!.sessionState.currentSessionId) {
    logSessionLoadDebug('background-done:stop-active-session', {
      sessionId: msg.sessionId || null,
      wasGenerating: !!_d!.composeState.isGenerating,
      wasSessionRunning: !!_d!.sessionState.currentSessionRunning,
    });
    if (_d!.composeState.isGenerating || _d!.sessionState.currentSessionRunning) {
      _d!.finishGenerating(msg.sessionId, 'background_done');
    } else {
      _d!.setCurrentSessionRunningState(false);
    }
    const alreadyApplied = hasAppliedTerminalSequence(msg.sessionId, msg.eventSequence);
    const completionSyncInFlight = _d!.sessionState.activeSessionLoad?.sessionId === msg.sessionId
      && _d!.sessionState.activeSessionLoad?.context?.reason === 'completion_sync';
    updateCachedSession(msg.sessionId, (snapshot) => {
      snapshot.isRunning = false;
    });
    if (alreadyApplied || completionSyncInFlight) {
      logSessionFlow('background-done:skip-redundant-sync', {
        sessionId: msg.sessionId || null,
        eventSequence: msg.eventSequence ?? null,
        lastAppliedSeq: sessionSynchronizer.getLastAppliedSeq(msg.sessionId),
        reason: alreadyApplied ? 'terminal_event_already_applied' : 'completion_sync_in_flight',
      });
    } else {
      _d!.openSession(msg.sessionId, {
        forceSync: true,
        blocking: false,
        context: createSessionLoadContext('background_task_sync'),
      });
    }
  }
  // 非当前会话完成时，服务端已完成广播会带来权威列表；再请求一次只会造成重复 preload 和无效主线程开销。
  else {
    logSessionFlow('background-done:prefetch-noncurrent', {
      sessionId: msg.sessionId || null,
      currentSessionId: _d!.sessionState.currentSessionId || null,
    });
    // 但内容缓存不会自己变新：这个会话在后台跑的时候，实时内容只推给了它的 viewer。
    // 这里静默预取一份权威快照写进缓存（不渲染、不切会话），用户切回来时才能立刻看到最新内容。
    prefetchHttpSessionSnapshot({
      sessionId: String(msg.sessionId || ''),
      authToken: _d!.connectionState.authToken,
      // 只有权威正文才允许条件请求；否则截断预览会因 304 卡住不再自愈。
      hasAuthoritativeContent: () => getSessionContentAuthority(String(msg.sessionId || '')) === 'authoritative',
      applyToCache: (snapshot, etag) => {
        // 后台大会话可能立即离开内存 LRU，validator 必须在落盘前与正文一并绑定。
        cacheSessionSnapshot(normalizeSessionSnapshot({ ...snapshot, isRunning: false }, { preferIncomingMessages: true }), { etag });
      },
      log: (event, payload) => logSessionFlow(event, payload),
    });
  }
  _d!.requestProjectsGitStatus?.({ force: true, sessionId: msg.sessionId, projectId: msg.projectId, eventSequence: msg.eventSequence });
}

function handleModelConfigMessage(msg: any): void {
  _d!.setModelConfigCache(msg.config || null);
  emitWsEvent('model_config', msg.config);
}

function handleCodexConfigMessage(msg: any): void {
  _d!.setCodexConfigCache(msg.config || null);
  emitWsEvent('codex_config', msg.config);
}

function handleOpencodeConfigMessage(msg: any): void {
  _d!.setOpencodeConfigCache(msg.config || null);
  emitWsEvent('opencode_config', msg.config);
}

function handleProjectsConfigMessage(msg: any): void {
  const updated = msg.projects || [];
  logProjectRemoveDebug('projects_config_received', {
    count: Array.isArray(updated) ? updated.length : null,
    projects: Array.isArray(updated)
      ? updated.map((project: any) => ({ id: project?.id || null, name: project?.name || null, path: project?.path || null }))
      : null,
  });
  // 项目列表更新后重渲染；虚拟项目概念已移除，无需再清理 dismiss 状态。
  _d!.setProjects(updated);
  _d!.renderSessionList();
  _d!.updateTopbarProjectDisplay?.();
  _d!.requestProjectsGitStatus?.();
  const cb = _d!.getPendingProjectSaveCallback();
  if (cb) {
    _d!.setPendingProjectSaveCallback(null);
    cb(updated);
  }
}

function handleProjectsGitStatusMessage(msg: any): void {
  _d!.applyGitSummaries?.(msg);
}

function handleGitResultMessage(msg: any): void {
  const responseCwd = msg?.data?.cwd || msg?.cwd || null;
  const requestedCwd = msg?.data?.requestedCwd || msg?.requestedCwd || null;
  const staleForCurrentView = !!(responseCwd && responseCwd !== _d!.sessionState.currentCwd && requestedCwd !== _d!.sessionState.currentCwd);

  if (msg.action === 'status') {
    // 旧命令只结算自己的等待器，不得清除新请求的加载状态。
    const ownsView = !staleForCurrentView && msg.requestId === gitState.statusRequestId;
    const accepted = _d!.applyGitDetail?.(msg) !== false;
    if (!ownsView || !accepted) {
      if (ownsView) {
        gitState.statusRequestId = null;
        gitState.loading = false;
        if (gitState.panelOpen && gitState.activePanelView === 'status') _d!.reloadGitFiles?.();
      }
      emitWsEvent('git_result', msg);
      return;
    }
    if (msg.success) gitState.statusRequestId = null;
  } else if (msg.success && (msg.action === 'add' || msg.action === 'commit' || msg.action === 'checkout' || (msg.action === 'branch' && msg.data?.created))) {
    _d!.requestProjectsGitStatus?.({ force: true, cwd: requestedCwd || responseCwd });
  }

  if (!staleForCurrentView) {
    if (msg.action === 'status') gitState.loading = false;
    if (msg.success) {
      gitState.lastError = '';
      if (msg.action === 'status') {
        const nextRepoRoot = msg.data?.repoRoot || null;
        const prevRepoRoot = gitState.status?.repoRoot || gitState.cwd || null;
        gitState.cwd = responseCwd || _d!.sessionState.currentCwd || null;
        gitState.status = msg.data || null;
        gitState.filesExpanded = false;
        if (nextRepoRoot !== prevRepoRoot) {
          gitState.collapsedTreeNodes = [];
        }
      } else if (msg.action === 'log') {
        gitState.logEntries = Array.isArray(msg.data?.entries) ? msg.data.entries : [];
      } else if (msg.action === 'branch' && Array.isArray(msg.data?.branches)) {
        gitState.branchEntries = msg.data.branches;
      }
    } else {
      gitState.lastError = msg.error || 'Git 操作失败';
      if (msg.action === 'status' && msg.error === '当前目录不是 Git 仓库。') gitState.status = null;
    }
    _d!.renderWorkspaceInsights();
    if (msg.action === 'status') {
      _d!.updateGitPanelBadge();
      if (gitState.panelOpen && gitState.activePanelView === 'status') _d!.renderGitPanel();
    }
  }

  emitWsEvent('git_result', msg);
}

function handleSessionTruncatedForEditMessage(msg: any): void {
  if (!_d) return;
  const target = _d.sessionState.activeSessionLoad?.sessionId ?? _d.sessionState.currentSessionId;
  if (msg?.sessionId && msg.sessionId !== target) return;
  _d.msgInput.value = typeof msg?.text === 'string' ? msg.text : '';
  _d.composeState.pendingAttachments = [];
  _d.renderPendingAttachments();
  _d.autoResize();
  _d.msgInput.focus();
  showToast('会话已截断，可编辑后重新发送');
}

// ---------------------------------------------------------------------------
// Dispatch table + main entry point
// ---------------------------------------------------------------------------

const SERVER_MESSAGE_HANDLERS: Record<string, (msg: any) => void | SnapshotApplicationResult> = Object.freeze({
  session_settings: (msg) => emitWsEvent('session_settings', msg),
  session_skills: (msg) => emitWsEvent('session_skills', msg),
  skill_usage: (msg) => emitWsEvent('skill_usage', msg),
  // 只转发已知资源的失效信号，快照始终通过有鉴权的 HTTP 接口读取。
  model_usage_updated: (msg) => {
    if (msg.resource === 'usage' || (msg.resource === 'quota' && (msg.agent === 'codex' || msg.agent === 'agy'))) {
      emitWsEvent('model_usage_updated', msg);
    }
  },
  agy_session_options: (msg) => emitWsEvent('agy_session_options', msg),
  agy_permission_rejected: (msg) => emitWsEvent('agy_permission_rejected', msg),
  agy_permission_state: (msg) => emitWsEvent('agy_permission_state', msg),
  user_input_state: (msg) => emitWsEvent('user_input_state', msg),
  user_input_result: (msg) => emitWsEvent('user_input_result', msg),
  auth_result: handleAuthResultMessage,
  session_debug: handleSessionDebugMessage,
  session_list: handleSessionListMessage,
  session_read_state: applyReadMetadata,
  session_info: handleSessionInfoMessage,
  assistant_started: (msg: unknown) => {
    if (isAssistantLifecycleEvent(msg) && msg.type === 'assistant_started') stampStreamingAssistantIdentity(msg);
  },
  assistant_completed: rememberTerminalAssistant,
  assistant_failed: rememberTerminalAssistant,
  session_created: (msg) => {
    // 新建回执是显式导航，走已有会话加载与移动端侧栏收起流程。
    if (typeof msg.sessionId === 'string' && msg.sessionId) {
      if (consumeSessionCreationIntent(connectionState.ws) === 'expired') {
        // 服务端创建时已绑定当前 viewer；用户已返回首页时及时撤销过期绑定。
        const currentTarget = _d?.getSessionViewTarget?.();
        if (currentTarget !== msg.sessionId && stateSessionState.currentSessionId !== msg.sessionId) {
          send({ type: 'detach_view', sessionId: msg.sessionId });
        }
        return;
      }
      _d?.openSession(msg.sessionId, { closeSidebarOnApply: true, sessionCreationReceipt: true });
    }
  },
  session_cleared: (msg) => {
    // 清空在服务端已提交阅读进度；全端轻量归并，不扩大正文广播范围。
    applyReadMetadata(msg);
    // 错误示范：只重绘空消息会留下旧 IDB 正文与在途 HTTP，切回会话时旧记录会复活。
    if (msg.sessionId) streamingReconciler.clear(String(msg.sessionId).trim());
    previewQueue.invalidate(msg.sessionId);
    invalidateSessionCache(msg.sessionId);
    clearHistoryTask(msg.sessionId);
    if (_d!.sessionState.currentSessionId === msg.sessionId) {
      _d!.sessionState.currentHistoryRequestSeq = 0;
      _d!.sessionState.currentHistoryLoading = false;
    }
    if (_d!.sessionState.activeSessionLoad?.sessionId === msg.sessionId) _d!.clearSessionLoading(msg.sessionId);
  },
  session_event: handleSessionEventMessage,
  session_event_correction: handleSessionEventCorrectionMessage,
  session_truncated_for_edit: handleSessionTruncatedForEditMessage,
  session_history_chunk: handleSessionHistoryChunkMessage,
  session_renamed: handleSessionRenamedMessage,
  session_flagged: handleSessionFlaggedMessage,
  text_delta: handleTextDeltaMessage,
  codex_turn_boundary: handleCodexTurnBoundaryMessage,
  tool_start: handleToolStartMessage,
  tool_end: handleToolEndMessage,
  runtime_activity: (msg) => {
    if (!isActiveSessionScopedMessage(msg)) return;
    handleRuntimeActivityStreamMessage(msg);
    handleRuntimeActivityMessage(msg);
  },
  cost: handleCostMessage,
  usage: handleUsageMessage,
  done: (msg) => {
    const sessionId = msg.sessionId || _d!.sessionState.currentSessionId;
    recordCompletionScrollStage(sessionId, 'done');
    const alreadyApplied = hasAppliedTerminalSequence(msg.sessionId, msg.eventSequence);
    // 终态只更新运行状态。用增量入口会在失败系统消息后造出新的空白 assistant。
    if (sessionId && _d!.sessionState.sessionCache.get(sessionId)?.snapshot.isRunning) {
      updateCachedSession(sessionId, snapshot => { snapshot.isRunning = false; });
    }
    logSessionDebug('stop-debug:done', {
      sessionId: msg.sessionId || null,
      currentSessionId: _d!.sessionState.currentSessionId || null,
      isGenerating: !!_d!.composeState.isGenerating,
      totalCost: msg.totalCost ?? null,
      totalUsage: msg.totalUsage || null,
      isActiveSessionMessage: isActiveSessionScopedMessage(msg),
    });
    logSessionFlow('ws:done', {
      sessionId: msg.sessionId || null,
      currentSessionId: _d!.sessionState.currentSessionId || null,
      totalCost: msg.totalCost ?? null,
      totalUsage: msg.totalUsage || null,
      isActiveSessionMessage: isActiveSessionScopedMessage(msg),
    });
    // 无论当前是否停留在目标会话（含缺省回退到当前会话），回合结束都必须清理运行态流式游标。
    if (sessionId) streamingReconciler.clear(String(sessionId).trim());
    if (isActiveSessionScopedMessage(msg)) {
      _d!.finishGenerating(msg.sessionId, 'done');
      if (msg.sessionId && alreadyApplied) {
        logSessionFlow('ws:done:skip-redundant-completion-sync', {
          sessionId: msg.sessionId,
          eventSequence: msg.eventSequence ?? null,
          lastAppliedSeq: sessionSynchronizer.getLastAppliedSeq(msg.sessionId),
        });
      } else if (msg.sessionId) {
        logSessionFlow('ws:done:request-completion-sync', {
          sessionId: msg.sessionId,
          label: '正在同步最终回复…',
        });
        _d!.openSession(msg.sessionId, {
          forceSync: true,
          blocking: false,
          label: '正在同步最终回复…',
          context: createSessionLoadContext('completion_sync'),
        });
      }
    }
    _d!.requestProjectsGitStatus?.({ force: true, sessionId: msg.sessionId, projectId: msg.projectId, eventSequence: msg.eventSequence });
  },
  system_message: (msg) => {
    if (!isActiveSessionScopedMessage(msg)) return;
    _d!.appendSystemMessage({
      role: 'system',
      content: msg.message,
      ...(msg.format === 'user-input-failure' ? { format: msg.format } : {}),
      retryAction: msg.retryAction || null,
      timestamp: msg.timestamp || null,
    });
  },
  mode_changed: handleModeChangedMessage,
  mode_change_rejected: (msg) => {
    emitWsEvent('mode_change_rejected', msg);
    if (msg.sessionId === _d?.sessionState.currentSessionId && msg.message) showToast(msg.message, msg.sessionId);
  },
  model_changed: handleModelChangedMessage,
  reasoning_effort_changed: (msg) => { emitWsEvent('reasoning_effort_changed', msg); },
  codex_provider_changed: (msg) => { emitWsEvent('codex_provider_changed', msg); },
  claude_provider_changed: (msg) => { emitWsEvent('claude_provider_changed', msg); },
  model_list: handleModelListMessage,
  resume_generating: handleResumeGeneratingMessage,
  error: handleErrorMessage,
  steer_result: handleSteerResultMessage,
  session_queue_updated: handleSessionQueueUpdatedMessage,
  queued_message_cancelled: handleQueuedMessageCancelledMessage,
  notify_config: (msg) => { emitWsEvent('notify_config', msg.config); },
  quick_messages_config: (msg) => { emitWsEvent('quick_messages_config', { groups: msg.groups || [], items: msg.items || [] }); },
  quick_messages_save_error: (msg) => { showToast(msg.message); },
  debug_settings_config: (msg) => { emitWsEvent('debug_settings_config', msg.settings || {}); },
  notify_test_result: (msg) => { emitWsEvent('notify_test_result', msg); },
  tunnel_status: (msg) => { emitWsEvent('tunnel_status', msg); },
  tunnel_install_progress: (msg) => { emitWsEvent('tunnel_install_progress', msg); },
  model_config: handleModelConfigMessage,
  codex_config: handleCodexConfigMessage,
  opencode_config: handleOpencodeConfigMessage,
  fetch_models_result: (msg) => { emitWsEvent('fetch_models_result', msg); },
  background_done: handleBackgroundDoneMessage,
  password_changed: (msg) => _d!.handlePasswordChanged(msg),
  force_logout: (msg) => _d!.handleForcedLogout(msg),
  native_sessions: (msg) => { const fn = _d!.getNativeSessions(); if (fn) fn(msg.groups || []); },
  codex_sessions: (msg) => { const fn = _d!.getCodexSessions(); if (fn) fn(msg.groups || msg.sessions || []); },
  cwd_suggestions: (msg) => { const fn = _d!.getCwdSuggestions(); if (fn) fn(msg.paths || []); },
  directory_listing: (msg) => { const fn = _d!.getDirectoryListing(); if (fn) fn(msg); },
  asset_version_changed: handleAssetVersionChangedMessage,
  update_info: (msg) => { if (typeof (window as any)._ccOnUpdateInfo === 'function') (window as any)._ccOnUpdateInfo(msg); },
  git_result: handleGitResultMessage,
  projects_git_status: handleProjectsGitStatusMessage,
  projects_config: handleProjectsConfigMessage,
});

const settingEvents = new Set(['model_changed', 'mode_changed', 'reasoning_effort_changed',
  'codex_provider_changed', 'claude_provider_changed', 'agy_session_options']);

export function handleServerMessage(msg: unknown): void | SnapshotApplicationResult {
  const m = msg as any;
  if (m?.preloadOnly === true && (m.type === 'session_info' || m.type === 'error')) {
    previewQueue.receive(m, () => applyPreviewSnapshot(m));
    return;
  }
  relayControls?.handleResult(msg);
  if (m?.type === 'done' && m.sessionId === _d?.sessionState.currentSessionId) relayControls?.refresh();
  // 登录状态切换时必须丢弃旧 ETag/活动请求，避免同浏览器换账号后沿用旧快照状态。
  const sameCredentialReconnect = m?.type === 'auth_result' && m.success === true
    && typeof m.token === 'string' && !!m.token && m.token === _d?.connectionState.authToken;
  if ((m?.type === 'auth_result' && !sameCredentialReconnect) || m?.type === 'force_logout'
    || (m?.type === 'password_changed' && m.success === true)) {
    resetHttpSessionSnapshotCache(); previewQueue.reset(); chatImageCache.clearAll(); clearLocalLinkUnavailableCache(); streamingReconciler.clearAll(); replayDeduplicator.clearAll();
  }
  // focus 同步服务端已知的阅读进度，不产生新的已读确认。
  if (m?.type === 'session_focused') {
    applyReadMetadata(m);
    emitWsEvent('session_focused', m);
  }
  // 保留原始快照事件通知；会话设置由 applySessionSnapshot 统一应用，订阅者不得旁路覆盖状态。
  if (m?.type === 'session_info') emitWsEvent('session_info', m);
  // 新回执携带完整设置。旧服务仍走下方分字段处理器。
  if (m?.settings && m.settings.sessionId === m.sessionId && settingEvents.has(m.type)) {
    emitWsEvent('session_settings_changed', m);
    return;
  }
  const handler = SERVER_MESSAGE_HANDLERS[m?.type];
  if (typeof handler === 'function') return handler(m);
}

/**
 * 复用本地权威缓存并经服务端确认版本一致（focus / 304）后，
 * 仅在同步器处于空闲已同步态时推进基线并补发 `session_event_ack`（排除 0，同时覆盖同凭据重连后 `nextSeq === previousSeq > 0` 的新连接恢复）。
 */
export function confirmCachedSessionBaseline(sessionId: string, eventSequence: unknown): void {
  const safeId = String(sessionId || '').trim();
  if (!safeId || typeof eventSequence !== 'number' || !Number.isSafeInteger(eventSequence) || eventSequence < 0) {
    return;
  }
  if (sessionSynchronizer.needsSnapshot(safeId) || sessionSynchronizer.getStatus(safeId) !== 'synced') {
    return;
  }
  sessionSynchronizer.acceptSnapshot(safeId, eventSequence);
  const nextSeq = sessionSynchronizer.getLastAppliedSeq(safeId);
  replayDeduplicator.clear(safeId);
  if (nextSeq > 0) {
    send({ type: 'session_event_ack', sessionId: safeId, lastAppliedSeq: nextSeq });
  }
}

/** 意图驱动预取：侧边栏悬停/聚焦冷门会话时按需触发单条轻量预览，已缓存或当前会话直接跳过。 */
export function requestSessionPreviewIntent(sessionId: string): void {
  const safeId = String(sessionId || '').trim();
  if (!safeId || !_d || safeId === _d.sessionState.currentSessionId) return;
  if (getSessionCacheDisposition(safeId) !== 'miss') return;
  const meta = getSessionMeta(safeId);
  if (!meta) return;
  // 缓存 miss 时需清除队列内旧 completed 记录，确保曾被淘汰的会话再次悬停仍可重新预取。
  previewQueue.forget(safeId);
  previewQueue.enqueue([{
    id: safeId,
    version: meta.updated ? `${meta.updated}:${!!meta.isRunning}` : null,
  }], getPreviewQueueOptions());
}
