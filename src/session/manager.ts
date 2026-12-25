// === Session Manager ===
// Extracted from app.ts — session open/switch, chat view reset, snapshot apply, loading state

import { deepClone } from '../utils';
import { isSocketOpen, send, sendSessionLoad } from '../ws/connection';
import { sessionState, composeState, connectionState, subscribeAuthToken } from '../state';
import { gitState } from '../state';
import {
  getLastSessionForAgent, setLastSessionForAgent, getSessionMeta,
  cacheSessionSnapshot, touchSessionCache, buildCachedSessionSnapshot, getSessionCacheDisposition,
  getSessionContentAuthority, getAgentModeStorageKey, getSessionCacheAssessment,
  restoreSessionCache, getSessionCacheValidator, setSessionCacheValidator,
  isSessionCacheAwaitingRestoredFocus, clearSessionCacheRestoredFocus,
  pruneSessionCache,
} from './cache';
import { canRestoreSessionCache, getSessionCacheEpoch } from './session-cache-persistence';
import { resetGitState, requestGitStatus } from '../ui/git';
import {
  logComposerFocusDebug,
  logRenderPerformanceDebug,
  logSessionLoadDebug,
  logSessionFlowDebug,
} from '../ui/session-debug';
import { shouldSkipAutoComposerFocus } from '../ui/composer-focus';
import { buildWeakCacheOpenLoadContext, getSessionRenderOptions } from './session-load-context';
import { createSessionLoadFeedback } from './session-load-feedback';
import type { WeakCacheOpenLoadContext } from './session-load-context';
import { createSessionLoadTimingTracker } from './session-load-timing';
import { getSessionIdFromUrl, syncSessionToUrl } from './session-url';
import type { SnapshotStreamingEnd } from '../ui/chat/streaming-diagnostics';
import type { CachedSessionSnapshot } from './session-cache-types';
import { streamingRenderScheduler } from '../ui/chat/streaming-render-scheduler';
import { countRenderedMessages, isMessageRenderComplete, hasUnrenderedSnapshotUserMessages } from '../ui/chat/dom';
import { getActiveVirtualMessageList } from '../ui/chat/virtual-list-registry';
import { shouldPreserveStreamingSnapshot } from './session-snapshot-policy';
import { getSessionQueueState, renderFollowUpQueueBar, setSessionQueueState } from '../ui/followup-queue-bar';
import { reconcilePendingSteersWithSnapshot } from '../ui/codex-steering';
import { renderComposerRunState } from '../ui/chat/composer-run-state';
import { annotateTurnStartedAtMessages } from '../ui/message-meta-bar';
import {
  createMessageFingerprints,
  isEquivalentSnapshotRender,
} from '../ui/chat/render-performance-policy';
import { reportHistoryWindowDivergence } from './history-window-diagnostics';
import {
  getSessionScrollContentKey,
  shouldRestoreSessionScrollBookmark,
  type SessionScrollBookmark,
} from './scroll-bookmark';
import {
  requestHttpSessionSnapshot,
  cancelHttpSessionSnapshot,
  shouldUseHttpSessionSnapshot,
  resumeHttpSessionDownload,
  getActiveHttpSessionDownload,
} from './http-session-loader';
import { waitForWsEvent, onWsEvent } from '../ws/events';
import { confirmCachedSessionBaseline, handleServerMessage, rememberTerminalMessages, sessionSyncRecovery } from '../ws/handlers';
import { recordCompletionScrollStage } from '../ui/chat/completion-scroll-debug';
import { restoreScrollBookmark } from '../ui/chat/scrollbar';
import { resolveSessionPermissionMode } from './session-permission-mode';
import { invalidatePendingSessionCreations } from './session-create-intent';
import { createSessionViewState } from './session-view-state';
import { runCachedSessionFocus } from './session-cached-focus';
import { recordTraffic } from '../diagnostics/session-recorder';
import type { SessionSettings, SettingsInput } from '../shared/session-settings';

// --- DI callbacks (injected by app.ts via setupSessionManager) ---
let _updateCwdBadge: (() => void) | null = null;
let _renderWorkspaceInsights: (() => void) | null = null;
let _updateAgentScopedUI: (() => void) | null = null;
let _hydrateSessionSettings: ((snapshot: SettingsInput) => SessionSettings) | null = null;
let _setSelectedAgent: ((agent: string, opts?: any) => void) | null = null;
let _setCurrentAgent: ((agent: string) => void) | null = null;
let _getSavedModeForAgent: ((agent: string) => string) | null = null;
let _finishStreamingPerformanceTurn: ((source: string, snapshot?: SnapshotStreamingEnd) => void) | undefined;
let _renderMessages: ((messages: any[], opts?: any) => void) | null = null;
const sessionScrollOffsets = new Map<string, SessionScrollBookmark>();
let sessionPresentationRevision = 0;

/** 只有权威且携带未读通知版的正文，才有资格发布阅读候选。 */
function getPresentableNotificationVersion(snapshot: CachedSessionSnapshot & { preloadOnly?: boolean }, renderSource: string | undefined): number | null {
  const projectionAllowed = snapshot?.projection !== 'preview' && snapshot?.projection !== 'turn_start_tail';
  const authoritative = projectionAllowed && (snapshot?.authoritative === true
    || snapshot?.projection === 'turn_terminal_tail'
    || (snapshot?.complete === true && snapshot?.preloadOnly !== true));
  if (!authoritative || (renderSource === 'session_cache'
    && getSessionContentAuthority(snapshot?.sessionId) !== 'authoritative')) return null;
  return Number.isSafeInteger(snapshot?.notificationVersion) && snapshot.notificationVersion > 0
    && snapshot.notificationVersion > (snapshot.readVersion ?? -1) && snapshot.hasUnread !== false
    ? snapshot.notificationVersion : null;
}

/** 正文呈现后在同一渲染代次发布阅读候选，缓存路径还要先恢复滚动书签。 */
function scheduleNotificationPresentation(
  sessionId: string,
  snapshot: CachedSessionSnapshot,
  renderSource: string | undefined,
  presentationRevision: number,
): void {
  const notificationVersion = getPresentableNotificationVersion(snapshot, renderSource);
  if (notificationVersion == null) return;
  requestAnimationFrame(() => {
    if (!isCurrentPresentation(sessionId, presentationRevision)) return;
    document.dispatchEvent(new CustomEvent('webcoding-session-notification-presented', {
      detail: { sessionId, notificationVersion, presentationRevision },
    }));
  });
}

/** 候选只归属于确认时仍展示的同一会话渲染代次。 */
function isCurrentPresentation(sessionId: string, presentationRevision: number): boolean {
  const root = getMessagesDiv();
  return !!root && sessionState.currentSessionId === sessionId
    && root.dataset.sessionPresentationRevision === String(presentationRevision)
    && root.dataset.renderSessionId === sessionId;
}

/** 导航与重连共用恢复正文的阅读候选收尾，且只处理仍待确认的原渲染代次。 */
function finishRestoredCachePresentation(
  sessionId: string,
  snapshot: CachedSessionSnapshot,
  presentationRevision: number,
): void {
  if (!isSessionCacheAwaitingRestoredFocus(sessionId) || !isCurrentPresentation(sessionId, presentationRevision)) return;
  clearSessionCacheRestoredFocus(sessionId);
  scheduleNotificationPresentation(sessionId, snapshot, 'session_cache', presentationRevision);
}

/** 磁盘正文仅在可精确证明同一非运行窗口时免去权威重取。 */
function canConfirmRestoredDiskWindow(sessionId: string, snapshot: CachedSessionSnapshot | undefined): boolean {
  const meta = getSessionMeta(sessionId);
  return !!snapshot && !!meta
    && !sessionSyncRecovery.needsSnapshot(sessionId)
    // 恢复请求也要检查列表的通知版本，防止同时间戳的新提醒被旧缓存覆盖。
    && getSessionCacheDisposition(sessionId) === 'strong'
    && getSessionContentAuthority(sessionId) === 'authoritative'
    && snapshot.projection !== 'preview' && snapshot.projection !== 'turn_start_tail'
    && snapshot.projection !== 'turn_terminal_tail'
    && !!snapshot.updated && snapshot.updated === meta.updated
    && Number.isSafeInteger(snapshot.eventSequence) && Number(snapshot.eventSequence) >= 0
    && Number.isSafeInteger(snapshot.notificationVersion) && Number(snapshot.notificationVersion) >= 0
    && snapshot.isRunning !== true && meta.isRunning !== true;
}

export { shouldRestoreSessionScrollBookmark };

// 记录消息区视口，定位快照重绘导致的滚动回退。
function getMessageViewportDebug(): Record<string, number | null> {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return { scrollTop: null, scrollHeight: null, clientHeight: null, childCount: null, renderedCount: null };
  return {
    scrollTop: Number(messagesDiv.scrollTop.toFixed(2)),
    scrollHeight: Number(messagesDiv.scrollHeight.toFixed(2)),
    clientHeight: Number(messagesDiv.clientHeight.toFixed(2)),
    childCount: messagesDiv.children.length,
    renderedCount: countRenderedMessages(),
  };
}
let _ensureStreamingPlaceholderVisible: (() => void) | null = null;
let _renderPendingAttachments: (() => void) | null = null;
let _highlightActiveSession: (() => void) | null = null;
let _renderSessionList: (() => void) | null = null;
let _closeSidebar: (() => void) | null = null;
let _closeGitPanel: (() => void) | null = null;
let _scrollToBottom: (() => void) | null = null;
let _buildWelcomeMarkup: ((agent: string) => string) | null = null;
let _setStatsDisplay: ((msg: any) => void) | null = null;
let _getVisibleSessions: (() => any[]) | null = null;
let _getSessionUpdatedTimestamp: ((session: any) => number) | null = null;
let _incrementRenderEpoch: (() => void) | null = null;
let _clearPreviewCode: (() => void) | null = null;
let _getSelectedAgent: (() => string) | null = null;

// 会话加载计时：请求 ID 由服务端原样回传，避免同一会话的迟到快照污染新计时。
const sessionLoadTiming = createSessionLoadTimingTracker({
  onComplete: (timing) => {
    logSessionLoadDebug('session-load-e2e', timing);
  },
});

const { setSessionLoading, clearSessionLoading, isBlockingSessionLoad, updateSessionLoadPhase } = createSessionLoadFeedback(sessionLoadTiming);
export { setSessionLoading, clearSessionLoading, isBlockingSessionLoad };

/** 缓存确认必须同时匹配会话和请求；不能消费其他加载入口的确认回执。 */
function waitForCachedFocusAck(input: { sessionId: string; loadRequestId: string; timeoutMs: number }): Promise<unknown> {
  return waitForWsEvent('session_focused', { timeoutMs: input.timeoutMs, predicate: value => {
    const ack = value as { sessionId?: unknown; loadRequestId?: unknown } | null;
    return ack?.sessionId === input.sessionId && ack?.loadRequestId === input.loadRequestId;
  } });
}


const sessionView = createSessionViewState<WebSocket>(() => {
  if (sessionState.currentAgent === 'agy') _updateAgentScopedUI?.();
});

/** 页面正文可先显示，权限操作须有当前连接的订阅回执。 */
export function isSessionViewConfirmed(sessionId: string | null | undefined): boolean {
  const socket = connectionState.ws;
  return !!socket && socket.readyState === WebSocket.OPEN && sessionView.isConfirmed(sessionId, socket);
}

/** 断线可能清空加载提示，仍用用户选中的目标恢复实时订阅。 */
export function getSessionViewTarget() {
  return sessionView.target;
}

function trackSessionViewRequest(message: Record<string, unknown>): void {
  const socket = connectionState.ws;
  if (socket?.readyState === WebSocket.OPEN) sessionView.record(message, socket);
}

function sendSessionViewRequest(message: Record<string, unknown>): void {
  if (message.sessionId !== sessionView.target) return;
  trackSessionViewRequest(message);
  send(message);
}

// 分批消息树尚未完成时，stale 快照也必须允许补齐渲染；按当前会话判定，避免别的会话遗留标记干扰。
function hasIncompleteMessageRender(): boolean {
  return !isMessageRenderComplete(sessionState.currentSessionId || null);
}

function logSessionSwitch(_event: string, _payload: Record<string, unknown>): void {}

function logSessionFlow(event: string, payload: Record<string, unknown>): void {
  logSessionFlowDebug(event, payload);
}

let timingAuthListenerInstalled = false;

export function setupSessionManager(handlers: {
  finishStreamingPerformanceTurn?: (source: string, snapshot?: SnapshotStreamingEnd) => void;
  updateCwdBadge: () => void;
  renderWorkspaceInsights: () => void;
  updateAgentScopedUI: () => void;
  hydrateSessionSettings?: (snapshot: SettingsInput) => SessionSettings;
  setSelectedAgent: (agent: string, opts?: any) => void;
  setCurrentAgent: (agent: string) => void;
  getSavedModeForAgent: (agent: string) => string;
  renderMessages: (messages: any[], opts?: any) => void;
  ensureStreamingPlaceholderVisible: () => void;
  renderPendingAttachments: () => void;
  highlightActiveSession: () => void;
  renderSessionList: () => void;
  closeSidebar: () => void;
  closeGitPanel?: () => void;
  scrollToBottom: () => void;
  buildWelcomeMarkup: (agent: string) => string;
  setStatsDisplay: (msg: any) => void;
  getVisibleSessions: () => any[];
  getSessionUpdatedTimestamp: (session: any) => number;
  incrementRenderEpoch: () => void;
  clearPreviewCode: () => void;
  getSelectedAgent: () => string;
}): void {
  if (!timingAuthListenerInstalled) {
    timingAuthListenerInstalled = true;
    subscribeAuthToken(() => { sessionView.invalidate(); clearSessionLoading(undefined, undefined, 'credentials_changed'); sessionLoadTiming.reset(); });
    const confirm = (raw: unknown) => sessionView.confirm(raw, connectionState.ws);
    onWsEvent('session_focused', confirm);
    onWsEvent('session_info', confirm);
    onWsEvent('mode_change_rejected', raw => sessionView.reject((raw as { sessionId?: string })?.sessionId));
    onWsEvent('connection_disconnected', () => {
      sessionView.invalidate();
      updateSessionLoadPhase('recovering_connection', 'connection_disconnected');
    });
    onWsEvent('connection_recovery_failed', () => {
      const active = sessionState.activeSessionLoad;
      if (!active || getActiveHttpSessionDownload(active.sessionId, connectionState.authToken)) return;
      finishConnectionRecoveryFailure(active.sessionId, active.loadRequestId);
    });
  }
  _updateCwdBadge = handlers.updateCwdBadge;
  _renderWorkspaceInsights = handlers.renderWorkspaceInsights;
  _updateAgentScopedUI = handlers.updateAgentScopedUI;
  _hydrateSessionSettings = handlers.hydrateSessionSettings ?? null;
  _setSelectedAgent = handlers.setSelectedAgent;
  _setCurrentAgent = handlers.setCurrentAgent;
  _getSavedModeForAgent = handlers.getSavedModeForAgent;
  _renderMessages = handlers.renderMessages;
  _finishStreamingPerformanceTurn = handlers.finishStreamingPerformanceTurn;
  _ensureStreamingPlaceholderVisible = handlers.ensureStreamingPlaceholderVisible;
  _renderPendingAttachments = handlers.renderPendingAttachments;
  _highlightActiveSession = handlers.highlightActiveSession;
  _renderSessionList = handlers.renderSessionList;
  _closeSidebar = handlers.closeSidebar;
  _closeGitPanel = handlers.closeGitPanel ?? null;
  _scrollToBottom = handlers.scrollToBottom;
  _buildWelcomeMarkup = handlers.buildWelcomeMarkup;
  _setStatsDisplay = handlers.setStatsDisplay;
  _getVisibleSessions = handlers.getVisibleSessions;
  _getSessionUpdatedTimestamp = handlers.getSessionUpdatedTimestamp;
  _incrementRenderEpoch = handlers.incrementRenderEpoch;
  _clearPreviewCode = handlers.clearPreviewCode;
  _getSelectedAgent = handlers.getSelectedAgent;
}

// --- lazy DOM helpers ---
function getChatTitle(): HTMLElement | null { return document.getElementById('chat-title'); }
function getModeSelect(): HTMLSelectElement | null { return document.getElementById('mode-select') as HTMLSelectElement | null; }
function getMessagesDiv(): HTMLElement | null { return document.getElementById('messages'); }
function getMsgInput(): HTMLInputElement | null { return document.getElementById('msg-input') as HTMLInputElement | null; }
function focusComposerInput(): void {
  const msgInput = getMsgInput();
  logComposerFocusDebug('focus:requested', {
    hasInput: !!msgInput,
    disabled: !!msgInput?.disabled,
    skippedOnMobile: shouldSkipAutoComposerFocus(),
    activeElementId: document.activeElement instanceof HTMLElement ? document.activeElement.id || null : null,
  });
  if (shouldSkipAutoComposerFocus()) return;
  if (!msgInput || msgInput.disabled) return;
  requestAnimationFrame(() => {
    logComposerFocusDebug('focus:before-raf-focus', {
      connected: msgInput.isConnected,
      disabled: msgInput.disabled,
      activeElementId: document.activeElement instanceof HTMLElement ? document.activeElement.id || null : null,
    });
    if (!msgInput.isConnected || msgInput.disabled) return;
    msgInput.focus({ preventScroll: true });
    logComposerFocusDebug('focus:after-focus', {
      focused: document.activeElement === msgInput,
      activeElementId: document.activeElement instanceof HTMLElement ? document.activeElement.id || null : null,
    });
  });
}

function assistantMessageHasVisibleContent(message: any): boolean {
  if (!message || message.role !== 'assistant') return false;
  if (String(message.content || '').trim()) return true;
  const segments = Array.isArray(message.segments) ? message.segments : [];
  if (segments.some((segment: any) => {
    if (!segment) return false;
    if (segment.type === 'tool_group') return Array.isArray(segment.items) && segment.items.length > 0;
    if (segment.type === 'tool_call') return true;
    return !!String(segment.text || '').trim();
  })) return true;
  const toolCalls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
  return toolCalls.length > 0;
}

// ============================================================
// Session running state
// ============================================================

export function setCurrentSessionRunningState(isRunning: boolean): void {
  const running = !!isRunning;
  const previousRunning = !!sessionState.currentSessionRunning;
  sessionState.currentSessionRunning = running;
  if (sessionState.currentSessionId) {
    let didUpdateMeta = false;
    sessionState.sessions = sessionState.sessions.map((session: any) => {
      if (session?.id !== sessionState.currentSessionId) return session;
      if (!!session.isRunning === running) return session;
      didUpdateMeta = true;
      return { ...session, isRunning: running };
    });
    if (didUpdateMeta) _renderSessionList?.();
  }
  if (previousRunning !== running) _renderWorkspaceInsights?.();
  _updateCwdBadge?.();
  // 运行态按钮统一在这里渲染：侧边栏与输入框读同一份权威运行态，不再各开关一次。
  renderComposerRunState(running);
}

// ============================================================
// Initial session restore
// ============================================================

export function restoreInitialSession(agent?: string): void {
  // 用户显式回到首页后，迟到的重连恢复不能把视图切回最近会话；整页刷新会重置该意图。
  if (explicitHomeNavigationIntent) {
    logSessionFlow('restore-initial:skip-explicit-home', { currentSessionId: sessionState.currentSessionId });
    return;
  }
  const selectedAgent = _getSelectedAgent?.() || 'claude';
  const targetAgent = agent ? String(agent) : selectedAgent;
  logSessionFlow('restore-initial:start', {
    requestedAgent: agent || null,
    selectedAgent,
    targetAgent,
    currentSessionId: sessionState.currentSessionId,
  });
  _setSelectedAgent?.(targetAgent, { syncMode: true });
  _renderSessionList?.();

  // D3: URL 参数优先于 localStorage；分享链接打开时直接加载对应会话。
  const urlSessionId = getSessionIdFromUrl();
  if (urlSessionId) {
    const urlMeta = getSessionMeta(urlSessionId);
    if (urlMeta) {
      logSessionFlow('restore-initial:pick-url-session', { sessionId: urlSessionId });
      openSession(urlSessionId, { navigationSource: 'initial_restore' });
      return;
    }
    // D4: 无效会话 ID 静默回退并清除 URL 参数。
    syncSessionToUrl(null);
  }

  const lastOpenedId = localStorage.getItem('webcoding-session');
  const lastOpenedMeta = lastOpenedId ? getSessionMeta(lastOpenedId) : null;
  if (lastOpenedMeta) {
    logSessionFlow('restore-initial:pick-last-opened', {
      sessionId: lastOpenedId,
      agent: lastOpenedMeta.agent || null,
      updated: lastOpenedMeta.updated || null,
    });
    openSession(lastOpenedId, { navigationSource: 'initial_restore' });
    return;
  }

  const lastSessionId = getLastSessionForAgent(targetAgent);
  const lastMeta = lastSessionId ? getSessionMeta(lastSessionId) : null;
  if (lastMeta && String(lastMeta.agent || '') === targetAgent) {
    logSessionFlow('restore-initial:pick-last-agent-session', {
      sessionId: lastSessionId,
      agent: lastMeta.agent || null,
      updated: lastMeta.updated || null,
    });
    openSession(lastSessionId, { navigationSource: 'initial_restore' });
    return;
  }

  // Fallback: open the most recently updated session in the list
  const allSessions = _getVisibleSessions?.() || [];
  if (allSessions.length > 0) {
    const mostRecent = allSessions.reduce((best: any, s: any) =>
      (_getSessionUpdatedTimestamp?.(s) || 0) > (_getSessionUpdatedTimestamp?.(best) || 0) ? s : best
    );
    logSessionFlow('restore-initial:pick-most-recent', {
      sessionId: mostRecent?.id || null,
      updated: mostRecent?.updated || null,
      count: allSessions.length,
    });
    openSession(mostRecent.id, { navigationSource: 'initial_restore' });
    return;
  }

  logSessionFlow('restore-initial:reset-empty', { targetAgent });
  resetChatView(targetAgent);
}

// ============================================================
// Reset chat view (new/empty session state)
// ============================================================

export function resetChatView(agent?: string, options: { preserveComposer?: boolean; home?: boolean } = {}): void {
  const leaving = new Set([sessionState.currentSessionId, sessionView.target]);
  sessionView.select(null);
  if (connectionState.ws?.readyState === WebSocket.OPEN) {
    // 切换未确认时服务端可能仍绑定原会话，也可能已切到目标；两者均按身份退出。
    for (const sessionId of leaving) {
      if (sessionId) send({ type: 'detach_view', sessionId });
    }
  }
  const selectedAgent = _getSelectedAgent?.() || 'claude';
  const baseAgent = String(agent || selectedAgent);
  logSessionFlow('reset-chat-view', {
    requestedAgent: agent || null,
    selectedAgent,
    baseAgent,
    previousSessionId: sessionState.currentSessionId,
    wasGenerating: composeState.isGenerating,
  });
  _setCurrentAgent?.(baseAgent);
  resetGitState();
  sessionState.currentSessionId = null;
  syncSessionToUrl(null);
  sessionState.loadedHistorySessionId = null;
  sessionState.currentHistoryTotal = 0;
  sessionState.currentHistoryBuffered = 0;
  sessionState.currentHistoryPending = false;
  sessionState.currentHistoryLoading = false;
  clearSessionLoading();
  _finishStreamingPerformanceTurn?.('view_reset');
  _incrementRenderEpoch?.();
  // 空视图会移除旧流式节点，必须同步取消旧文字渲染 timer。
  streamingRenderScheduler.cancel();
  setCurrentSessionRunningState(false);
  sessionState.currentCwd = null;
  sessionState.currentModel = '';
  sessionState.reasoningEffort = null;
  sessionState.codexProviderOverride = null;
  sessionState.claudeProviderOverride = null;
  sessionState.currentActiveRuntime = null;
  sessionState.currentRuntimeCount = 0;
  composeState.isGenerating = false;
  composeState.pendingText = '';
  if (!options.preserveComposer) {
    composeState.pendingAttachments = [];
    composeState.uploadingAttachments = [];
  }
  composeState.activeToolCalls.clear();
  _clearPreviewCode?.();
  const modeSelect = getModeSelect();
  const chatTitle = getChatTitle();
  const messagesDiv = getMessagesDiv();
  const mode = _getSavedModeForAgent?.(baseAgent) || 'yolo';
  sessionState.currentMode = mode;
  if (modeSelect) modeSelect.value = mode;
  _updateAgentScopedUI?.();
  if (chatTitle) chatTitle.textContent = '首页';
  _updateCwdBadge?.();
  if (messagesDiv) {
    getActiveVirtualMessageList()?.reset();
    messagesDiv.innerHTML = _buildWelcomeMarkup?.(baseAgent) || '';
    // 空视图不属于任何会话：必须同步清掉渲染归属与指纹，避免旧值被后续等价快照跳过误用。
    delete messagesDiv.dataset.renderSessionId;
    delete messagesDiv.dataset.renderSnapshotKey;
    delete messagesDiv.dataset.renderMessageCount;
    delete messagesDiv.dataset.renderLastIdentity;
    if (options.home) messagesDiv.scrollTop = 0;
  }
  _setStatsDisplay?.(null);
  _renderPendingAttachments?.();
  _highlightActiveSession?.();
  _renderWorkspaceInsights?.();
}

/** 保存当前渲染正文的阅读位置，供切换缓存会话或回到首页后复用。 */
function captureSessionScrollBookmark(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return;
  const anchor = getActiveVirtualMessageList()?.getScrollAnchor(messagesDiv) ?? null;
  sessionScrollOffsets.set(sessionId, {
    bottomOffset: Math.max(0, messagesDiv.scrollHeight - messagesDiv.scrollTop),
    ...(anchor ? { anchorKey: anchor.key, anchorOffset: anchor.offsetTop } : {}),
    ...getSessionScrollContentKey(messagesDiv),
  });
}

let explicitHomeNavigationIntent = false;
let homeRequiresSessionBeforeSubmit = false;

/** 首页留下的草稿只能在选中会话快照归属确认后提交。 */
export function requiresSessionBeforeMessageSubmit(): boolean {
  return homeRequiresSessionBeforeSubmit && !sessionState.currentSessionId;
}

/** 品牌入口的显式导航：解除旧会话视图，但不向运行时发送停止命令。 */
export function returnToHomeView(): void {
  explicitHomeNavigationIntent = true;
  homeRequiresSessionBeforeSubmit = true;
  invalidatePendingSessionCreations();
  const activeLoad = sessionState.activeSessionLoad;
  if (activeLoad?.sessionId) {
    sessionLoadTiming.cancel(activeLoad.sessionId, activeLoad.loadRequestId);
    cancelHttpSessionSnapshot(activeLoad.sessionId);
  }
  // 空视图会重置虚拟列表；先覆盖切换缓存会话时保存的旧阅读书签。
  captureSessionScrollBookmark(sessionState.currentSessionId);
  // 使本地缓存读取和异步加载回调失去当前导航身份，再复用统一的空视图收尾。
  sessionOpenIntent += 1;
  _closeSidebar?.();
  _closeGitPanel?.();
  resetChatView(_getSelectedAgent?.(), { preserveComposer: true, home: true });
}

// ============================================================
// Apply session snapshot (load session into view)
// ============================================================

export function applySessionSnapshot(snapshot: any, options: any = {}): void {
  if (!snapshot) return;
  const presentationRevision = ++sessionPresentationRevision;
  const presentationRoot = getMessagesDiv();
  if (presentationRoot) presentationRoot.dataset.sessionPresentationRevision = String(presentationRevision);
  const closeSidebarAfterSnapshot = shouldCloseSidebarAfterSnapshot(snapshot, options);
  logSessionLoadDebug('load:apply-snapshot:start', {
    sessionId: snapshot.sessionId || null,
    currentSessionId: sessionState.currentSessionId || null,
    activeLoadSessionId: sessionState.activeSessionLoad?.sessionId || null,
    historyPending: !!snapshot.historyPending,
    complete: !!snapshot.complete,
    isRunning: !!snapshot.isRunning,
    messageCount: Array.isArray(snapshot.messages) ? snapshot.messages.length : 0,
    loadContextReason: options.loadContext?.reason || null,
    immediate: !!options.immediate,
    preserveStreaming: !!options.preserveStreaming,
    closeSidebarOnApply: closeSidebarAfterSnapshot,
    serverStateAuthoritative: snapshot.isRunning === false,
    viewport: getMessageViewportDebug(),
  });
  const isCurrentSession = snapshot.sessionId === sessionState.currentSessionId;
  // 只有本端确有流式气泡（isGenerating）时才保留。currentSessionRunning 是会话级/跨设备真相，
  // 用它来跳过重渲染会让「观察别的设备运行中会话」的设备丢失新消息、并把新回复合并进旧气泡。
  // 分发层明确要求修复消息区时不能再被 snapshot.isRunning 重新放行；直接应用入口也共用同一策略。
  const forceRender = options.forceRender === true || (isCurrentSession
    && typeof options.preserveStreaming !== 'boolean' && !options.skipMessageRender
    && hasUnrenderedSnapshotUserMessages(snapshot.sessionId, snapshot.messages || []));
  const preserveStreaming = options.preserveStreaming !== false && shouldPreserveStreamingSnapshot({
    isCurrentSession,
    isGenerating: composeState.isGenerating,
    currentSessionRunning: sessionState.currentSessionRunning,
    snapshotIsRunning: snapshot.isRunning,
    hasUnrenderedUserMessages: forceRender,
  });
  const modeSelect = getModeSelect();
  const chatTitle = getChatTitle();
  if (composeState.isGenerating && !preserveStreaming) {
    logSessionFlow('apply-snapshot:reset-generating', {
      sessionId: snapshot.sessionId || null,
      snapshotIsRunning: !!snapshot.isRunning,
      currentSessionRunning: !!sessionState.currentSessionRunning,
      preserveStreaming,
      loadContextReason: options.loadContext?.reason || null,
    });
    composeState.isGenerating = false;
    _finishStreamingPerformanceTurn?.('snapshot_reset', {
      reason: !isCurrentSession ? 'session_switch' : snapshot.isRunning === false ? 'server_completed' : 'streaming_view_replaced',
      targetSessionId: snapshot.sessionId,
      loadRequestId: options.loadRequestId ?? null,
    });
    // 服务端明确停止或快照不允许保留时，旧 timer 不能再写入重绘后的气泡。
    streamingRenderScheduler.cancel();
    composeState.pendingText = '';
    composeState.activeToolCalls.clear();
  }
  if (sessionState.currentSessionId !== snapshot.sessionId) {
    document.dispatchEvent(new CustomEvent('webcoding-session-view-changing', { detail: { sessionId: snapshot.sessionId } }));
  }
  sessionState.currentSessionId = snapshot.sessionId;
  if (homeRequiresSessionBeforeSubmit && snapshot.sessionId && sessionView.target === snapshot.sessionId) {
    homeRequiresSessionBeforeSubmit = false;
  }
  sessionState.loadedHistorySessionId = snapshot.sessionId;
  sessionState.currentHistoryTotal = Number.isFinite(snapshot.historyTotal) ? snapshot.historyTotal : ((snapshot.messages || []).length || 0);
  sessionState.currentHistoryBuffered = Number.isFinite(snapshot.historyBuffered) ? snapshot.historyBuffered : ((snapshot.messages || []).length || 0);
  sessionState.currentHistoryPending = !!snapshot.historyPending;
  sessionState.currentHistoryLoading = false;
  sessionState.currentHistoryRequestSeq = 0;
  document.dispatchEvent(new CustomEvent('webcoding-history-state-changed', {
    detail: {
      source: 'apply_session_snapshot',
      sessionId: sessionState.currentSessionId,
      historyTotal: sessionState.currentHistoryTotal,
      historyBuffered: sessionState.currentHistoryBuffered,
      historyPending: sessionState.currentHistoryPending,
      historyLoading: sessionState.currentHistoryLoading,
      loadContextReason: options.loadContext?.reason || null,
    },
  }));
  setLastSessionForAgent(snapshot.agent, sessionState.currentSessionId);
  syncSessionToUrl(sessionState.currentSessionId);
  if (chatTitle) chatTitle.textContent = snapshot.title || '新会话';
  // 切换 Agent 会立即绘制工具栏，先应用同一快照中的模式与模型，避免短暂沿用上一会话的权限。
  if (_hydrateSessionSettings) snapshot = { ...snapshot, ..._hydrateSessionSettings(snapshot) };
  if (snapshot.mode || snapshot.agent === 'agy') {
    const { mode } = resolveSessionPermissionMode(snapshot);
    sessionState.currentMode = mode;
    if (modeSelect) modeSelect.value = mode;
    if (snapshot.agent !== 'agy') localStorage.setItem(getAgentModeStorageKey(snapshot.agent), mode);
  }
  _setCurrentAgent?.(snapshot.agent);
  setCurrentSessionRunningState(snapshot.isRunning === false ? false : preserveStreaming || snapshot.isRunning);
  _setStatsDisplay?.(snapshot);
  const nextGitCwd = snapshot.cwd || null;
  const gitCwdChanged = gitState.cwd !== nextGitCwd;
  sessionState.currentCwd = nextGitCwd;
  if (gitCwdChanged) resetGitState(nextGitCwd ? { cwd: nextGitCwd } : {});
  _updateCwdBadge?.();
  // 所有快照（HTTP、有序事件和缓存）在这里应用设置，不能依赖仅 legacy 通知触发的旁路。
  sessionState.currentModel = snapshot.model || '';
  sessionState.reasoningEffort = snapshot.reasoningEffort ?? null;
  sessionState.codexProviderOverride = snapshot.codexProviderOverride ?? null;
  sessionState.claudeProviderOverride = snapshot.claudeProviderOverride ?? null;
  sessionState.currentActiveRuntime = snapshot.activeRuntime ? deepClone(snapshot.activeRuntime) : null;
  sessionState.currentRuntimeCount = Number.isFinite(snapshot.runtimeCount) ? snapshot.runtimeCount : 0;
  _updateAgentScopedUI?.();
  // stale 快照只同步元数据，除非上一轮分批渲染还没补齐；这个结果同时决定窗口一致性日志的原因字段。
  // 等价快照（同会话、同指纹）也不允许重启重绘：进行中的渐进渲染正在构建同一棵树，
  // 重复全量重绘会作废已有进度，并在队列尾部成倍放大数据集（日志现场为连续两轮 57 批渲染）。
  const snapshotMessages: any[] = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  rememberTerminalMessages(snapshot.sessionId, snapshotMessages);
  // 先补齐缺失的 turnStartedAt 再做单次指纹计算，确保 manager、message-renderer 与虚拟列表共享同一份逐条与整表指纹。
  annotateTurnStartedAtMessages(snapshotMessages);
  const { snapshotKey: incomingRenderKey, itemFingerprints: incomingItemFingerprints } = createMessageFingerprints(snapshotMessages);
  const renderTargetDiv = getMessagesDiv();
  const equivalentSnapshotRender = !forceRender && isEquivalentSnapshotRender({
    isCurrentSession,
    sameRenderSession: !!renderTargetDiv
      && (renderTargetDiv.dataset.renderSessionId || '') === (snapshot.sessionId || ''),
    sameRenderKey: !!renderTargetDiv
      && (renderTargetDiv.dataset.renderSnapshotKey || '') === incomingRenderKey,
    messageCount: snapshotMessages.length,
  });
  const shouldRenderMessages = !preserveStreaming
    && !equivalentSnapshotRender
    && (!options.skipMessageRender || hasIncompleteMessageRender());
  recordCompletionScrollStage(snapshot.sessionId, 'snapshot-render-decision', {
    loadRequestId: options.loadRequestId ?? null, reason: options.loadContext?.reason ?? null,
    source: options.renderSource ?? null, shouldRenderMessages, equivalentSnapshotRender, preserveStreaming,
  });
  if (equivalentSnapshotRender && !preserveStreaming) {
    logRenderPerformanceDebug('load:apply-snapshot:render-skip', {
      sessionId: snapshot.sessionId || null,
      reason: 'equivalent-snapshot-render',
      messageCount: snapshotMessages.length,
      renderComplete: !hasIncompleteMessageRender(),
      loadContextReason: options.loadContext?.reason || null,
      source: options.renderSource || null,
    });
  }
  // 诊断：preserveStreaming 会跳过重渲染。记录本端 DOM 归属与将要展示的尾部，
  // 用来判断「运行中会话的新消息是否因为跳过重渲染而没画出来 / 是否会被 adopt 合并」。
  if (preserveStreaming) {
    const domSessionId = renderTargetDiv?.dataset?.renderSessionId || null;
    logSessionLoadDebug('load:apply-snapshot:preserve-streaming', {
      sessionId: snapshot.sessionId || null,
      incomingCount: snapshotMessages.length,
      incomingTail: snapshotMessages.slice(-3).map((m: any) => ({
        role: m?.role || null, status: m?.status || null, start: m?.firstResponseAt || m?.timestamp || null,
      })),
      // DOM 归属与本次快照会话不一致 = 当前画面是旧会话残留，绝不能直接 adopt 合并。
      domSessionId,
      domStale: !!domSessionId && domSessionId !== snapshot.sessionId,
      domChildCount: renderTargetDiv?.children?.length ?? null,
      domLastChildClass: (renderTargetDiv?.lastElementChild as HTMLElement | null)?.className || null,
    });
  }
  if (!preserveStreaming) {
    if (shouldRenderMessages) {
      _renderMessages?.(snapshotMessages, { ...getSessionRenderOptions({
        immediate: !!options.immediate,
        progressive: !!options.progressive,
        historyPending: !!snapshot.historyPending,
        loadContext: options.loadContext || null,
        isCurrentSession,
        source: options.renderSource || 'session_snapshot',
      }), forceRender, snapshotKey: incomingRenderKey, itemFingerprints: incomingItemFingerprints });
      logSessionLoadDebug('load:apply-snapshot:rendered', {
        sessionId: snapshot.sessionId || null,
        messageCount: Array.isArray(snapshot.messages) ? snapshot.messages.length : 0,
        viewport: getMessageViewportDebug(),
      });
    }
    // 跳过等价重绘时仍要兜底流式占位：运行中且最后一条不是有内容的 assistant 回复时，
    // 视图必须保证流式气泡可见，不能因为跳过重绘而丢失占位标记。
    const lastMessage = snapshotMessages[snapshotMessages.length - 1] || null;
    const needsStreamingPlaceholder = !lastMessage
      || lastMessage.role !== 'assistant'
      || !assistantMessageHasVisibleContent(lastMessage);
    if (snapshot.isRunning && needsStreamingPlaceholder) {
      _ensureStreamingPlaceholderVisible?.();
    }
  }
  // 分页基准必须与消息区实际渲染的窗口同源；只在快照落地时按真实 DOM 条数复核一次。
  reportHistoryWindowDivergence({
    stage: 'apply_session_snapshot',
    sessionId: sessionState.currentSessionId,
    declaredBuffered: sessionState.currentHistoryBuffered,
    renderedMessageCount: countRenderedMessages(),
    historyTotal: sessionState.currentHistoryTotal,
    historyPending: sessionState.currentHistoryPending,
    metadataOnlyReason: shouldRenderMessages
      ? null
      : (preserveStreaming
        ? 'preserve_streaming'
        : (equivalentSnapshotRender ? 'equivalent_snapshot' : 'stale_snapshot')),
    loadContextReason: options.loadContext?.reason || null,
    renderComplete: !hasIncompleteMessageRender(),
  });
  _highlightActiveSession?.();
  _renderSessionList?.();
  // 快照到达时按实际存在字段增量同步内存态待发队列，避免局部快照误清空已知列表。
  const hasQueuedMessages = Array.isArray(snapshot.queuedMessages);
  const hasPausedReason = snapshot.queuePausedReason !== undefined;
  if (hasQueuedMessages || hasPausedReason) {
    const currentQueue = getSessionQueueState(snapshot.sessionId);
    setSessionQueueState(snapshot.sessionId, {
      items: hasQueuedMessages ? snapshot.queuedMessages : currentQueue.items,
      pausedReason: hasPausedReason ? (snapshot.queuePausedReason ?? null) : currentQueue.pausedReason,
    });
  } else {
    // 缺省队列字段的局部/缓存快照仅刷新当前会话队列视图，不误清空已知队列。
    renderFollowUpQueueBar(snapshot.sessionId);
  }
  // 仅权威快照参与在途追加对账，避免本地缓存快照里的 sending 气泡把自己误清掉。
  if (options.renderSource !== 'session_cache') {
    reconcilePendingSteersWithSnapshot(snapshot.sessionId, snapshot);
  }
  // 仅报告已呈现正文自带的版本。预览与启动尾窗不能代替终态结果。
  if (options.renderSource !== 'session_cache' && (shouldRenderMessages || equivalentSnapshotRender)
    && sessionState.currentSessionId === snapshot.sessionId) {
    scheduleNotificationPresentation(snapshot.sessionId, snapshot, options.renderSource, presentationRevision);
  }
  if (closeSidebarAfterSnapshot) _closeSidebar?.();
  // Failsafe: once the target session has rendered into view, do not leave the
  // blocking overlay hanging forever if the follow-up completion event is missed.
  if (options.renderSource !== 'session_cache' && sessionState.activeSessionLoad?.sessionId === snapshot.sessionId) {
    const loadRequestId = sessionState.activeSessionLoad.loadRequestId;
    requestAnimationFrame(() => {
      if (sessionState.currentSessionId !== snapshot.sessionId) return;
      if (sessionState.activeSessionLoad?.loadRequestId !== loadRequestId) return;
      const messagesDiv = getMessagesDiv();
      const hasRenderedContent = !!messagesDiv && messagesDiv.children.length > 0;
      logSessionLoadDebug('load:apply-snapshot:failsafe-check', {
        sessionId: snapshot.sessionId || null,
        hasRenderedContent,
        activeLoadSessionId: sessionState.activeSessionLoad?.sessionId || null,
        currentSessionId: sessionState.currentSessionId || null,
      });
      // 错误示范：只按 sessionId 收尾，旧绘制帧会把同会话随后启动的校验提示提前清掉。
      if (hasRenderedContent) finishRenderedSessionLoad(snapshot.sessionId, loadRequestId);
    });
  }
  _renderWorkspaceInsights?.();
  if (nextGitCwd && (gitCwdChanged || !gitState.status)) {
    requestGitStatus({ silent: true });
  }
  logSessionFlow('apply-snapshot:done', {
    sessionId: snapshot.sessionId,
    currentSessionId: sessionState.currentSessionId,
    currentAgent: sessionState.currentAgent,
    currentMode: sessionState.currentMode,
    currentCwd: sessionState.currentCwd,
    activeLoadSessionId: sessionState.activeSessionLoad?.sessionId || null,
    viewport: getMessageViewportDebug(),
  });
  // E2E 的终点是 JS apply 完成，不代表浏览器已完成 paint；字段名必须保持这个口径。
  if (options.renderSource !== 'session_cache') sessionLoadTiming.complete({
    sessionId: snapshot.sessionId,
    loadRequestId: options.loadRequestId,
    receivedAt: options.receivedAt,
    payloadBytes: options.payloadBytes,
    messageCount: Array.isArray(snapshot.messages) ? snapshot.messages.length : 0,
  });
}

function shouldCloseSidebarAfterSnapshot(snapshot: any, options: any = {}): boolean {
  return !!(
    options.closeSidebarOnApply
    || (
      snapshot?.sessionId
      && sessionState.activeSessionLoad?.sessionId === snapshot.sessionId
      && sessionState.activeSessionLoad.closeSidebarOnApply
    )
  );
}

// ============================================================
// Session loading overlay
// ============================================================

// ============================================================
// Session switch flow
// ============================================================

/** 首屏保护与正常完成共享同一个身份检查和焦点收尾。 */
function finishRenderedSessionLoad(sessionId: string, loadRequestId?: string): void {
  const active = sessionState.activeSessionLoad;
  if (active?.sessionId !== sessionId || active.loadRequestId !== loadRequestId) return;
  const shouldFocusComposer = active.context?.focusComposerAfterLoad;
  clearSessionLoading(sessionId, loadRequestId, 'snapshot_rendered');
  if (shouldFocusComposer) focusComposerInput();
}

export function finishSessionSwitch(sessionId: string): void {
  const shouldFocusComposer = !!sessionState.activeSessionLoad?.context?.focusComposerAfterLoad;
  logComposerFocusDebug('finish-switch', {
    sessionId,
    shouldFocusComposer,
    blocking: isBlockingSessionLoad(sessionId),
    activeLoadSessionId: sessionState.activeSessionLoad?.sessionId || null,
  });
  if (isBlockingSessionLoad(sessionId)) {
    const loadRequestId = sessionState.activeSessionLoad?.loadRequestId;
    _scrollToBottom?.();
    requestAnimationFrame(() => finishRenderedSessionLoad(sessionId, loadRequestId));
    return;
  }
  clearSessionLoading(sessionId);
  if (shouldFocusComposer) focusComposerInput();
}

export function finalizeLoadedSession(sessionId: string): void {
  logSessionSwitch('finalize-loaded', {
    sessionId,
    hasSnapshot: !!sessionState.activeSessionLoad?.snapshot,
    messageCount: Array.isArray(sessionState.activeSessionLoad?.snapshot?.messages) ? sessionState.activeSessionLoad.snapshot.messages.length : 0,
    snapshotComplete: !!sessionState.activeSessionLoad?.snapshot?.complete,
  });
  if (sessionState.activeSessionLoad?.sessionId === sessionId && sessionState.activeSessionLoad.snapshot) {
    sessionState.activeSessionLoad.snapshot.complete = true;
    cacheSessionSnapshot(sessionState.activeSessionLoad.snapshot);
  }
  finishSessionSwitch(sessionId);
}

function isUserInitiatedSessionNavigation(options: any = {}): boolean {
  return !!(options.focusComposer || options.closeSidebarOnApply);
}

function consumeSidebarCloseIntent(options: any = {}): boolean {
  const shouldCloseSidebarImmediately = !!options.closeSidebarOnApply;
  if (shouldCloseSidebarImmediately) _closeSidebar?.();
  return shouldCloseSidebarImmediately;
}

/** 重连耗尽和不可投递的快照降级共享同一个终态收尾。 */
function finishConnectionRecoveryFailure(sessionId: string, loadRequestId?: string): void {
  sessionSyncRecovery.fail(sessionId, 'connection_recovery_failed');
  clearSessionLoading(sessionId, loadRequestId, 'recovery_failed');
  sessionLoadTiming.cancel(sessionId, loadRequestId);
  cancelHttpSessionSnapshot(sessionId);
}

function beginSessionSwitch(sessionId: string, options: any = {}): void {
  if (!sessionId) return;
  const blocking = options.blocking !== false;
  const force = options.force === true;
  logSessionSwitch('begin', {
    sessionId,
    blocking,
    force,
    loadContextReason: options.context?.reason || null,
    currentSessionId: sessionState.currentSessionId,
    activeLoadSessionId: sessionState.activeSessionLoad?.sessionId || null,
  });
  if (!force && sessionState.activeSessionLoad?.sessionId === sessionId) {
    consumeSidebarCloseIntent(options);
    return;
  }
  if (!force && sessionId === sessionState.currentSessionId && !sessionState.activeSessionLoad) return;
  consumeSidebarCloseIntent(options);
  const reason = options.context?.reason || 'session_navigation';
  if (reason === 'reconnect_resync' || reason === 'foreground_resync') {
    const reusedId = resumeHttpSessionDownload(sessionId, connectionState.authToken, reason === 'reconnect_resync');
    if (reusedId) {
      if (sessionState.activeSessionLoad?.loadRequestId !== reusedId) setSessionLoading(sessionId, { ...options, loadRequestId: reusedId });
      updateSessionLoadPhase('checking', 'connection_restored');
      return;
    }
  }
  logSessionLoadDebug('load:begin-session-switch', {
    sessionId,
    blocking,
    force,
    loadContextReason: options.context?.reason || null,
    currentSessionId: sessionState.currentSessionId || null,
    activeLoadSessionId: sessionState.activeSessionLoad?.sessionId || null,
  });
  // 缓存先显示、后台再同步时保留刚启动的渐进渲染，避免后台 load_session 把缓存渲染取消。
  // 同会话的 completion/background forceSync 也会取消旧批次，必须同样保留渲染 epoch。
  const shouldPreserveRenderEpoch = options.preserveRenderEpoch === true
    || sessionId === sessionState.currentSessionId;
  if (!shouldPreserveRenderEpoch) _incrementRenderEpoch?.();
  sessionState.loadedHistorySessionId = null;
  const loadRequestId = sessionLoadTiming.begin(sessionId, reason, {
    continuedFromRequestId: options.continueFromRequestId || sessionState.activeSessionLoad?.loadRequestId,
    continuation: options.continueFromRequestId ? 'cache_focus' : undefined,
    scope: connectionState.authToken,
    transport: shouldUseHttpSessionSnapshot({ authToken: connectionState.authToken, reason }) ? 'http' : 'ws',
  });
  recordCompletionScrollStage(sessionId, 'sync-request', {
    loadRequestId, reason, replaces: sessionState.activeSessionLoad?.loadRequestId ?? null,
  });
  setSessionLoading(sessionId, {
    loadRequestId,
    requestedAt: sessionLoadTiming.describe(sessionId, loadRequestId).chainStartedAt,
    blocking,
    label: options.label,
    context: options.context || null,
    closeSidebarOnApply: false,
  });
  sessionSyncRecovery.start(sessionId);
  const requestToken = connectionState.authToken;
  const requestViewGeneration = sessionView.generation;
  const ownsView = () => requestViewGeneration === sessionView.generation && requestToken === connectionState.authToken;
  const cachedAtRequest = sessionState.sessionCache.get(sessionId)?.snapshot;
  const restoredFocusPendingAtRequest = isSessionCacheAwaitingRestoredFocus(sessionId);
  /** 同一身份的各个降级入口共享发送终态，避免丢包后继续等待。 */
  const fallback = (message: Record<string, unknown>): void => {
    if (!ownsView()) return;
    if (!sessionSyncRecovery.needsSnapshot(sessionId)) {
      sendSessionViewRequest(message);
      return;
    }
    if (sessionState.activeSessionLoad?.loadRequestId !== loadRequestId) return;
    if (message.type === 'load_session') trackSessionViewRequest(message);
    if (sendSessionLoad(message) === 'exhausted') {
      finishConnectionRecoveryFailure(sessionId, loadRequestId);
    }
  };
  const downloadSnapshot = () => requestHttpSessionSnapshot({
    sessionId,
    loadRequestId,
    reason,
    authToken: connectionState.authToken,
    // HTTP 可能先结束正文绘制；旧导航的 focus 重试仍不得把服务端切回旧会话。
    sendFocus: (message) => {
      if (ownsView()) sendSessionViewRequest(message);
    },
    canSendFocus: isSocketOpen,
    waitForFocusAck: (input) => restoredFocusPendingAtRequest
      ? waitForCachedFocusAck(input)
      : waitForWsEvent('session_focused', {
        timeoutMs: input.timeoutMs,
        predicate: (payload: any) => payload?.sessionId === input.sessionId
          && (!payload?.loadRequestId || payload.loadRequestId === input.loadRequestId),
      }),
    apply: handleServerMessage,
    fallback,
    // 渲染异常不能重试网络，也不能让旧请求清理随后启动的新加载。
    onApplicationError: () => {
      if (sessionState.activeSessionLoad?.loadRequestId === loadRequestId) sessionSyncRecovery.fail(sessionId, 'snapshot_application_failed');
      clearSessionLoading(sessionId, loadRequestId, 'application_failed');
      sessionLoadTiming.cancel(sessionId, loadRequestId);
    },
    onCancelled: () => { clearSessionLoading(sessionId, loadRequestId, 'cancelled'); sessionLoadTiming.cancel(sessionId, loadRequestId); },
    // 只有持有权威正文时才允许发 If-None-Match；否则 304 会让截断预览永远无法自愈。
    hasAuthoritativeContent: () => !sessionSyncRecovery.needsSnapshot(sessionId) && getSessionContentAuthority(sessionId) === 'authoritative',
    etag: getSessionCacheValidator(sessionId),
    cachedVersion: cachedAtRequest,
    requireExactCachedVersionEvidence: restoredFocusPendingAtRequest,
    // 冷加载应用前 currentSessionId 可能仍为空或属于旧视图；以活动加载身份判定归属。
    isCurrent: () => connectionState.authToken === requestToken && sessionState.activeSessionLoad?.sessionId === sessionId
      && sessionState.activeSessionLoad?.loadRequestId === loadRequestId,
    canReuseCachedVersion: () => connectionState.authToken === requestToken
      && sessionState.currentSessionId === sessionId && sessionState.activeSessionLoad?.loadRequestId === loadRequestId
      && sessionState.sessionCache.get(sessionId)?.snapshot.updated === cachedAtRequest?.updated
      && sessionState.sessionCache.get(sessionId)?.snapshot.eventSequence === cachedAtRequest?.eventSequence
      && sessionState.sessionCache.get(sessionId)?.snapshot.notificationVersion === cachedAtRequest?.notificationVersion
      && (!restoredFocusPendingAtRequest || (isSessionCacheAwaitingRestoredFocus(sessionId)
        && canConfirmRestoredDiskWindow(sessionId, sessionState.sessionCache.get(sessionId)?.snapshot))),
    onValidator: (etag) => setSessionCacheValidator(sessionId, etag),
    onRevalidationRequired: () => {
      // 阻塞加载会在下一帧收尾；让其先清理旧遮罩，避免旧收尾误清新请求。
      requestAnimationFrame(() => {
        if (connectionState.authToken !== requestToken || sessionState.currentSessionId !== sessionId || sessionState.activeSessionLoad) return;
        openSession(sessionId, { forceSync: true, blocking: false, context: { reason: 'active_session_refresh' } });
      });
    },
    // focus 最终失败时用一次 WS 权威加载恢复事件路由；HTTP 快照本身仍会先应用。
    onFocusFailure: () => fallback({ type: 'load_session', sessionId, loadRequestId: `${loadRequestId}:focus-recovery`, loadSource: 'focus_recovery', loadKind: 'focus_recovery', authoritative: true }),
    onNotChanged: ({ confirmation, eventSequence }) => {
      const cached = buildCachedSessionSnapshot(sessionId);
      // 304 等价于「你手里的表示已是最新」；只有权威缓存才配得上这一结论。
      if (!sessionSyncRecovery.needsSnapshot(sessionId) && cached && getSessionContentAuthority(sessionId) === 'authoritative') {
        confirmCachedSessionBaseline(sessionId, eventSequence ?? cached.eventSequence);
        applySessionSnapshot({ ...cached, authoritative: true }, { immediate: blocking, progressive: blocking, renderSource: confirmation === 'focus' ? 'focus_version_confirmation' : 'http_session_304', receivedAt: Date.now(), loadRequestId });
        clearSessionCacheRestoredFocus(sessionId);
        finishSessionSwitch(sessionId);
        return;
      }
      // 校正缺口或缺少权威缓存时，降级为一次无条件权威加载。
      logSessionLoadDebug('http-session-snapshot:304-untrusted-cache', {
        sessionId,
        needsCorrection: sessionSyncRecovery.needsSnapshot(sessionId),
        cacheDisposition: getSessionCacheDisposition(sessionId),
        contentAuthority: getSessionContentAuthority(sessionId),
      });
      fallback({ type: 'load_session', sessionId, loadRequestId: `${loadRequestId}:authoritative-recovery`, loadSource: 'authoritative_recovery', loadKind: 'authoritative_recovery', authoritative: true });
    },
    log: (event, payload) => {
      if (event === 'http-session-snapshot:transport-failed' || event === 'http-session-snapshot:fallback-ws') sessionLoadTiming.markFallback(sessionId, loadRequestId);
      logSessionLoadDebug(event, { ...sessionLoadTiming.describe(sessionId, loadRequestId), ...payload });
    },
  });
  // 已有权威正文的恢复先绑定 viewer 并核对版本；连接健康检查不应重复下载完成会话。
  const cached = sessionState.sessionCache.get(sessionId)?.snapshot;
  const restoredFocusPending = isSessionCacheAwaitingRestoredFocus(sessionId);
  const canConfirm = !sessionSyncRecovery.needsSnapshot(sessionId) && !blocking && ['foreground_resync', 'reconnect_resync'].includes(reason)
    && getSessionContentAuthority(sessionId) === 'authoritative' && !!cached?.updated
    && !cached.isRunning && !sessionState.sessions.find(item => item.id === sessionId)?.isRunning
    && (!restoredFocusPending || canConfirmRestoredDiskWindow(sessionId, cached));
  if (!canConfirm) { downloadSnapshot(); return; }
  const presentationRevision = Number(getMessagesDiv()?.dataset.sessionPresentationRevision);
  const isCurrent = () => connectionState.authToken === requestToken && sessionState.currentSessionId === sessionId
    && sessionState.activeSessionLoad?.loadRequestId === loadRequestId;
  void runCachedSessionFocus({ sessionId, loadRequestId, updated: cached.updated, eventSequence: cached.eventSequence,
    notificationVersion: cached.notificationVersion,
    requireExactVersionEvidence: restoredFocusPending,
    isCurrent, send: sendSessionViewRequest, wait: waitForCachedFocusAck, canSend: isSocketOpen,
    onCancelled: () => { clearSessionLoading(sessionId, loadRequestId, 'cancelled'); sessionLoadTiming.cancel(sessionId, loadRequestId); },
    log: (event, payload) => logSessionLoadDebug(event, { ...sessionLoadTiming.describe(sessionId, loadRequestId), ...payload }),
    canReuse: () => !sessionSyncRecovery.needsSnapshot(sessionId) && getSessionContentAuthority(sessionId) === 'authoritative'
      && sessionState.sessionCache.get(sessionId)?.snapshot.updated === cached.updated
      && sessionState.sessionCache.get(sessionId)?.snapshot.eventSequence === cached.eventSequence
      && sessionState.sessionCache.get(sessionId)?.snapshot.notificationVersion === cached.notificationVersion
      && (!restoredFocusPending || (isSessionCacheAwaitingRestoredFocus(sessionId)
        && canConfirmRestoredDiskWindow(sessionId, sessionState.sessionCache.get(sessionId)?.snapshot))),
    onConfirmed: (confirmedEventSequence) => {
      confirmCachedSessionBaseline(sessionId, confirmedEventSequence ?? cached.eventSequence);
      if (restoredFocusPending) finishRestoredCachePresentation(sessionId, cached, presentationRevision);
      sessionLoadTiming.complete({ sessionId, loadRequestId, receivedAt: Date.now(), payloadBytes: null,
        messageCount: cached.messages.length, transport: 'ws' });
      sessionState.loadedHistorySessionId = sessionId;
      clearSessionLoading(sessionId, loadRequestId, 'cached_window_confirmed');
    },
    onRefresh: downloadSnapshot,
    onError: error => {
      console.error('[session-recovery-focus]', { sessionId, loadRequestId }, error);
      if (isCurrent()) { clearSessionLoading(sessionId, loadRequestId, 'focus_failed'); sessionLoadTiming.cancel(sessionId, loadRequestId); }
    },
  });

}

function showCachedSession(
  sessionId: string,
  options: any = {},
  loadContext: WeakCacheOpenLoadContext | null = null,
  startBackgroundLoad?: () => void,
): boolean {
  // 先只读元数据，避免在请求开始前克隆旧版本的巨型工具树。
  const snapshot = sessionState.sessionCache.get(sessionId)?.snapshot;
  if (!snapshot) {
    logSessionSwitch('show-cached-miss', { sessionId });
    logRenderPerformanceDebug('session-render-cache-miss', {
      sessionId,
      currentSessionId: sessionState.currentSessionId || null,
      cacheDisposition: getSessionCacheDisposition(sessionId),
      loadContextReason: options.context?.reason || null,
    });
    return false;
  }
  logSessionSwitch('show-cached-hit', {
    sessionId,
    messageCount: Array.isArray(snapshot.messages) ? snapshot.messages.length : 0,
    updated: snapshot.updated ?? null,
    isRunning: !!snapshot.isRunning,
  });
  logRenderPerformanceDebug('session-render-cache-hit', {
    sessionId,
    currentSessionId: sessionState.currentSessionId || null,
    messageCount: Array.isArray(snapshot.messages) ? snapshot.messages.length : 0,
    historyBuffered: Number.isFinite(snapshot.historyBuffered) ? snapshot.historyBuffered : null,
    historyTotal: Number.isFinite(snapshot.historyTotal) ? snapshot.historyTotal : null,
    historyPending: !!snapshot.historyPending,
    complete: !!snapshot.complete,
    loadContextReason: loadContext?.reason || null,
    immediate: true,
    progressive: true,
  });
  if (sessionState.currentSessionId && sessionState.currentSessionId !== sessionId) {
    captureSessionScrollBookmark(sessionState.currentSessionId);
  }
  clearSessionLoading();
  touchSessionCache(sessionId);
  // 旧加载清理后立即发起同步；服务端在聚焦新会话时一起解除旧订阅。
  startBackgroundLoad?.();
  const cachedView = buildCachedSessionSnapshot(sessionId);
  if (!cachedView) throw new Error(`Session cache disappeared during open: ${sessionId}`);
  applySessionSnapshot(cachedView, {
    immediate: true,
    progressive: true,
    historyPending: !!snapshot.historyPending,
    renderSource: 'session_cache',
    loadContext,
    suppressUnreadToast: true,
    closeSidebarOnApply: !!options.closeSidebarOnApply,
  });
  pruneSessionCache();
  const restoreScrollOffset = sessionScrollOffsets.get(sessionId);
  if (restoreScrollOffset) {
    requestAnimationFrame(() => {
      const messagesDiv = getMessagesDiv();
      if (messagesDiv && sessionState.currentSessionId === sessionId
        && shouldRestoreSessionScrollBookmark(restoreScrollOffset, messagesDiv)) {
        const anchor = restoreScrollOffset.anchorKey
          ? { key: restoreScrollOffset.anchorKey, offsetTop: restoreScrollOffset.anchorOffset ?? 0 }
          : null;
        restoreScrollBookmark(messagesDiv, restoreScrollOffset.bottomOffset, anchor);
        logSessionLoadDebug('show-cached:restore-scroll', {
          sessionId,
          restoreScrollOffset: restoreScrollOffset.bottomOffset,
          anchorKey: anchor?.key ?? null,
          viewport: getMessageViewportDebug(),
        });
      } else {
        sessionScrollOffsets.delete(sessionId);
        logSessionLoadDebug('show-cached:restore-scroll-skipped', {
          sessionId,
          currentSessionId: sessionState.currentSessionId || null,
          hasMessagesDiv: !!messagesDiv,
          restoreScrollOffset: restoreScrollOffset.bottomOffset,
          reason: !messagesDiv ? 'missing-messages-div' : 'content-changed',
          viewport: getMessageViewportDebug(),
        });
      }
    });
  }
  // 缓存视图先恢复书签（或明确跳过恢复），之后才发布可确认的正文版本。
  const presentationRevision = Number(getMessagesDiv()?.dataset.sessionPresentationRevision);
  // 磁盘缓存仍待 focus 校验；过早发布会让旧正文确认阅读并清除红点。
  if (!isSessionCacheAwaitingRestoredFocus(sessionId)) {
    scheduleNotificationPresentation(sessionId, snapshot, 'session_cache', presentationRevision);
  }
  return true;
}

let sessionOpenIntent = 0;

/** 内存无权威正文时先查本地；导航、登出或删除发生后，旧读取不能再切换视图。 */
export function openSession(sessionId: string, options: any = {}): void {
  if (!sessionId) return;
  const automaticSync = options.forceSync && options.context?.reason && !isUserInitiatedSessionNavigation(options);
  if (explicitHomeNavigationIntent && automaticSync) {
    logSessionFlow('open-session:skip-explicit-home', {
      sessionId,
      currentSessionId: sessionState.currentSessionId || null,
      loadContextReason: options.context?.reason || null,
    });
    return;
  }
  // 普通打开入口（包括通知回跳）都代表用户选择，只有自动同步受首页意图保护。
  explicitHomeNavigationIntent = false;
  // 用户从会话列表明确选中目标后，旧新建回执不能再抢占；回执自身打开不算新选择。
  const userSelectedSession = !automaticSync && options.navigationSource !== 'initial_restore'
    && !options.sessionCreationReceipt;
  const expiredCreation = userSelectedSession && invalidatePendingSessionCreations();
  // 同目标重选通常快速返回；创建请求已改绑服务端时，旧确认不能再短路重绑。
  if (expiredCreation && sessionView.target === sessionId) {
    sessionView.invalidate();
  }
  // 旧会话仍可见时，完成/校正/恢复事件可能按画面身份发起同步。
  const selectedTarget = sessionView.target;
  const stillOwnsView = selectedTarget && (selectedTarget === sessionState.activeSessionLoad?.sessionId
    || selectedTarget === sessionState.currentSessionId);
  if (automaticSync && stillOwnsView && selectedTarget !== sessionId) return;
  sessionView.select(sessionId);
  const abandonedSessionId = sessionState.activeSessionLoad?.sessionId || sessionState.currentSessionId;
  if (abandonedSessionId && abandonedSessionId !== sessionId) sessionLoadTiming.cancel(abandonedSessionId);
  // 仅用户导航作为回放动作；自动完成同步与重连由既有事件链触发。
  if (isUserInitiatedSessionNavigation(options)) recordTraffic('action', { name: 'openSession', sessionId, options }, { sessionId });
  const intent = ++sessionOpenIntent;
  const previousLoad = sessionState.activeSessionLoad;
  // 切向另一会话时同时取消旧校验；迟到 304 的直接应用回调不能把用户带回旧视图。
  if (abandonedSessionId && abandonedSessionId !== sessionId) cancelHttpSessionSnapshot(abandonedSessionId);
  if (previousLoad?.loadRequestId?.startsWith('local-')) clearSessionLoading(previousLoad.sessionId, previousLoad.loadRequestId);
  const alreadyCurrent = !options.force && sessionId === sessionState.currentSessionId && !sessionState.activeSessionLoad;
  if (options.forceSync || alreadyCurrent || !canRestoreSessionCache() || getSessionContentAuthority(sessionId) === 'authoritative') {
    openSessionFromMemory(sessionId, options); return;
  }
  if (previousLoad) cancelHttpSessionSnapshot(previousLoad.sessionId);
  const token = connectionState.authToken;
  const authEpoch = getSessionCacheEpoch();
  const localId = `local-${intent}`;
  const isCurrent = () => intent === sessionOpenIntent && token === connectionState.authToken && authEpoch === getSessionCacheEpoch()
    && sessionState.activeSessionLoad?.loadRequestId === localId;
  setSessionLoading(sessionId, { blocking: false, loadRequestId: localId, phase: 'reading_local', label: '正在读取本地会话…' });
  void restoreSessionCache(sessionId, isCurrent).then(hit => {
    if (!isCurrent()) return;
    clearSessionLoading(sessionId, localId);
    logSessionLoadDebug('session-cache:local-read-complete', { sessionId, hit,
      restoredEntryPendingFocus: isSessionCacheAwaitingRestoredFocus(sessionId) });
    openSessionFromMemory(sessionId, options);
  }).catch(error => {
    // 应用异常不能伪装成本地未命中，否则会重复网络请求并掩盖渲染堆栈。
    console.error('[session-cache] open failed', { sessionId }, error);
    if (isCurrent()) clearSessionLoading(sessionId, localId);
  });
}

function openSessionFromMemory(sessionId: string, options: any = {}): void {
  if (!sessionId) return;
  logSessionSwitch('open', {
    sessionId,
    options,
    currentSessionId: sessionState.currentSessionId,
  });
  // 有事件缺口的会话即使有完整旧缓存，也要通过权威读取恢复同步。
  if (!options.forceSync && sessionSyncRecovery.needsSnapshot(sessionId)) {
    beginSessionSwitch(sessionId, {
      blocking: sessionId !== sessionState.currentSessionId && options.blocking !== false,
      force: sessionState.activeSessionLoad?.sessionId !== sessionId,
      label: options.label,
      context: {
        ...options.context,
        reason: options.context?.reason || 'event_correction',
        focusComposerAfterLoad: options.focusComposer ?? options.context?.focusComposerAfterLoad,
      },
      closeSidebarOnApply: !!options.closeSidebarOnApply,
    });
    return;
  }
  if (options.forceSync) {
    beginSessionSwitch(sessionId, {
      blocking: options.blocking !== false,
      force: true,
      label: options.label,
      context: options.context || null,
      continueFromRequestId: options.continueFromRequestId,
      closeSidebarOnApply: !!options.closeSidebarOnApply,
    });
    return;
  }
  // 订阅已绑定时，在线重选仍需重试上次未完成的磁盘正文校验。
  const restoredFocusPending = isSessionCacheAwaitingRestoredFocus(sessionId);
  if (!options.force && sessionId === sessionState.currentSessionId && !sessionState.activeSessionLoad
    && (connectionState.ws?.readyState !== WebSocket.OPEN || (!restoredFocusPending && isSessionViewConfirmed(sessionId)))) {
    consumeSidebarCloseIntent(options);
    return;
  }

  const memoryDisposition = getSessionCacheDisposition(sessionId);
  // 磁盘正文仅在具备完整身份字段时进入强缓存 focus 确认；其他情况继续原有弱缓存权威校正。
  const disposition = restoredFocusPending && memoryDisposition === 'strong'
    && !canConfirmRestoredDiskWindow(sessionId, sessionState.sessionCache.get(sessionId)?.snapshot)
    ? 'weak' : memoryDisposition;
  const messagesDiv = getMessagesDiv();
  const hasRenderedContent = !!messagesDiv && messagesDiv.children.length > 0;
  const requestedBlocking = options.blocking !== false;
  const isUserInitiatedNavigation = isUserInitiatedSessionNavigation(options);
  const shouldDowngradeMissToNonBlocking = !!(
    !isUserInitiatedNavigation
    && disposition === 'miss'
    && requestedBlocking
    && sessionState.currentSessionId
    && sessionState.currentSessionId !== sessionId
    && hasRenderedContent
  );
  const effectiveBlocking = shouldDowngradeMissToNonBlocking ? false : requestedBlocking;
  logRenderPerformanceDebug('session-render-navigation', {
    targetSessionId: sessionId,
    currentSessionId: sessionState.currentSessionId || null,
    activeLoadSessionId: sessionState.activeSessionLoad?.sessionId || null,
    cacheDisposition: disposition,
    force: options.force === true,
    forceSync: options.forceSync === true,
    requestedBlocking,
    effectiveBlocking,
    downgradedMissToNonBlocking: shouldDowngradeMissToNonBlocking,
    loadContextReason: options.context?.reason || null,
    hasRenderedContent,
  });
  logSessionLoadDebug('load:open-session', {
    sessionId,
    disposition,
    cacheAssessment: getSessionCacheAssessment(sessionId),
    force: !!options.force,
    forceSync: !!options.forceSync,
    blocking: effectiveBlocking,
    requestedBlocking,
    downgradedMissToNonBlocking: shouldDowngradeMissToNonBlocking,
    userInitiatedNavigation: isUserInitiatedNavigation,
    focusComposer: !!options.focusComposer,
    hasRenderedContent,
    currentSessionId: sessionState.currentSessionId || null,
    activeLoadSessionId: sessionState.activeSessionLoad?.sessionId || null,
  });
  logSessionFlow('open-session:disposition', {
    sessionId,
    disposition,
    force: !!options.force,
    forceSync: !!options.forceSync,
    blocking: effectiveBlocking,
    requestedBlocking,
    downgradedMissToNonBlocking: shouldDowngradeMissToNonBlocking,
    userInitiatedNavigation: isUserInitiatedNavigation,
    hasRenderedContent,
    currentSessionId: sessionState.currentSessionId,
    activeLoadSessionId: sessionState.activeSessionLoad?.sessionId || null,
  });
  if (disposition === 'strong') {
    // 强缓存恢复保持原语义；只有弱缓存“先预览、后权威同步”才补刷新上下文。
    showCachedSession(sessionId, options);
    const presentationRevision = Number(getMessagesDiv()?.dataset.sessionPresentationRevision);
    // 缓存完整度只决定正文复用；完整缓存也要确认当前连接的 viewer 与版本。
    const cached = sessionState.sessionCache.get(sessionId)?.snapshot;
    if (cached && (restoredFocusPending || !isSessionViewConfirmed(sessionId))) {
      const intent = sessionOpenIntent, token = connectionState.authToken;
      const epoch = getSessionCacheEpoch();
      const loadRequestId = sessionLoadTiming.begin(sessionId, 'active_session_refresh', { scope: token, transport: 'ws' });
      setSessionLoading(sessionId, { blocking: false, loadRequestId });
      const isCurrent = () => intent === sessionOpenIntent && token === connectionState.authToken
        && epoch === getSessionCacheEpoch() && sessionState.currentSessionId === sessionId
        && sessionState.sessionCache.has(sessionId) && sessionState.activeSessionLoad?.loadRequestId === loadRequestId;
      void runCachedSessionFocus({ sessionId, loadRequestId, updated: cached.updated, eventSequence: cached.eventSequence,
        notificationVersion: cached.notificationVersion,
        requireExactVersionEvidence: restoredFocusPending,
        onCancelled: () => { clearSessionLoading(sessionId, loadRequestId, 'cancelled'); sessionLoadTiming.cancel(sessionId, loadRequestId); },
        isCurrent, send: sendSessionViewRequest, wait: waitForCachedFocusAck, canSend: isSocketOpen,
        log: logSessionLoadDebug,
        canReuse: () => !sessionSyncRecovery.needsSnapshot(sessionId) && getSessionCacheDisposition(sessionId) === 'strong'
          && sessionState.sessionCache.get(sessionId)?.snapshot.updated === cached.updated
          && sessionState.sessionCache.get(sessionId)?.snapshot.eventSequence === cached.eventSequence
          && sessionState.sessionCache.get(sessionId)?.snapshot.notificationVersion === cached.notificationVersion
          && (!restoredFocusPending || (isSessionCacheAwaitingRestoredFocus(sessionId)
            && canConfirmRestoredDiskWindow(sessionId, sessionState.sessionCache.get(sessionId)?.snapshot))),
        onRefresh: () => {
          // 错误示范：先 cancel 再当普通刷新，会把已经等待的 focus 时间从 E2E 和提示里抹掉。
          openSession(sessionId, { forceSync: true, blocking: false, continueFromRequestId: loadRequestId,
            context: { reason: 'active_session_refresh' } });
        },
        onConfirmed: (confirmedEventSequence) => {
          confirmCachedSessionBaseline(sessionId, confirmedEventSequence ?? cached.eventSequence);
          if (restoredFocusPending) finishRestoredCachePresentation(sessionId, cached, presentationRevision);
          sessionLoadTiming.complete({ sessionId, loadRequestId, receivedAt: Date.now(), payloadBytes: null,
            messageCount: cached.messages.length });
          clearSessionLoading(sessionId, loadRequestId, 'cached_window_confirmed');
        },
        onError: error => {
          console.error('[session-cache-focus]', { sessionId, loadRequestId }, error);
          if (isCurrent()) { clearSessionLoading(sessionId, loadRequestId, 'focus_failed'); sessionLoadTiming.cancel(sessionId, loadRequestId); }
        },
      });
    }
    if (options.focusComposer) {
      logComposerFocusDebug('open-session:focus-after-strong-cache', { sessionId });
      focusComposerInput();
    }
    return;
  }
  const cachedSnapshot = disposition === 'weak' ? sessionState.sessionCache.get(sessionId)?.snapshot : null;
  if (disposition === 'weak' && cachedSnapshot?.historyPending) {
    logRenderPerformanceDebug('session-render-cache-preview', {
      sessionId,
      reason: 'show_preview_then_background_authoritative_window',
      messageCount: Array.isArray(cachedSnapshot?.messages) ? cachedSnapshot.messages.length : 0,
      historyBuffered: Number.isFinite(cachedSnapshot?.historyBuffered) ? cachedSnapshot.historyBuffered : null,
      historyTotal: Number.isFinite(cachedSnapshot?.historyTotal) ? cachedSnapshot.historyTotal : null,
      historyPending: !!cachedSnapshot?.historyPending,
    });
  }
  const weakCacheLoadContext = buildWeakCacheOpenLoadContext({
    targetSessionId: sessionId,
    currentSessionId: sessionState.currentSessionId,
    focusComposerAfterLoad: !!options.focusComposer,
    context: options.context || null,
  });
  if (disposition === 'weak' && showCachedSession(sessionId, options, weakCacheLoadContext, () => {
    beginSessionSwitch(sessionId, {
      blocking: false,
      force: true,
      preserveRenderEpoch: true,
      label: options.label,
      context: weakCacheLoadContext,
      closeSidebarOnApply: !!options.closeSidebarOnApply,
    });
  })) {
    if (options.focusComposer) {
      logComposerFocusDebug('open-session:focus-after-weak-cache', { sessionId });
      focusComposerInput();
    }
    return;
  }
  beginSessionSwitch(sessionId, {
    blocking: effectiveBlocking,
    force: options.force === true || sessionId === sessionState.currentSessionId,
    label: options.label,
    context: {
      ...(options.context || {}),
      focusComposerAfterLoad: !!options.focusComposer,
    },
    closeSidebarOnApply: !!options.closeSidebarOnApply,
  });
}
