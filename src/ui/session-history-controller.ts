import {
  failHistoryTask,
  getHistoryTask,
  hasHistoryProgressBeyond,
  seedHistoryTask,
  startHistoryTask,
} from '../session/history-task-queue';
import {
  countRenderedMessages,
  getMessagesDiv,
  getOldestRenderedMessageIdentity,
  isMessageRenderComplete,
} from './chat/dom';
import { createHistoryBannerController } from './history-banner';
import { shouldAutoloadHistory, shouldShowCompleteHistoryBanner } from './history-autoload';
import { logScrollDebug, logSessionDebug, logSessionLoadDebug } from './session-debug';
import { reportHistoryWindowDivergence } from '../session/history-window-diagnostics';

/** 历史分页的互斥、计时、提示和事件统一管理；不负责登录或连接生命周期。 */
export type SessionHistoryControllerOptions = {
  sessionState: Pick<typeof import('../state').sessionState, 'currentSessionId' | 'activeSessionLoad'
    | 'currentHistoryPending' | 'currentHistoryLoading' | 'currentHistoryTotal'
    | 'currentHistoryBuffered' | 'currentHistoryRequestSeq'>;
  composeState: Pick<typeof import('../state').composeState, 'isGenerating'>;
  send: (payload: unknown) => void;
  sessionExportSnapshots: Map<string, { messages?: unknown[] }>;
  updateSessionItemLoadedMessageCount?: (sessionId: string) => void;
};

const HISTORY_REQUEST_TIMEOUT_MS = 6000;

/** 保留既有滚动意图和锚点协议，仅移动职责边界，不能额外触发历史请求。 */
export function createSessionHistoryController(options: SessionHistoryControllerOptions) {
  let pendingHistoryAutoloadFrame = 0;
  let historyRequestTimeoutId = 0;
  let historyRequestSessionId = '';
  const historyBanner = createHistoryBannerController({
    onRetry: () => requestMoreHistory('banner_retry'),
  });

  /** 权威首屏先确定窗口，避免按缓存锚点并发拉取旧历史并竞争网络/磁盘。 */
  function isCurrentSnapshotLoading(): boolean {
    return !!options.sessionState.currentSessionId
      && options.sessionState.activeSessionLoad?.sessionId === options.sessionState.currentSessionId;
  }

  function clearHistoryRequestTimeout(): void {
    if (!historyRequestTimeoutId) return;
    clearTimeout(historyRequestTimeoutId);
    historyRequestTimeoutId = 0;
    historyRequestSessionId = '';
  }

  function scheduleHistoryRequestTimeout(sessionId: string, requestSeq: number): void {
    clearHistoryRequestTimeout();
    historyRequestSessionId = sessionId;
    historyRequestTimeoutId = window.setTimeout(() => {
      historyRequestTimeoutId = 0;
      if (historyRequestSessionId !== sessionId) return;
      if (options.sessionState.currentSessionId !== sessionId) return;
      if (!options.sessionState.currentHistoryLoading) return;
      failHistoryTask(sessionId, requestSeq);
      options.sessionState.currentHistoryRequestSeq = 0;
      options.sessionState.currentHistoryLoading = false;
      logSessionDebug('history-banner:request-timeout', {
        sessionId,
        historyBuffered: options.sessionState.currentHistoryBuffered,
        historyTotal: options.sessionState.currentHistoryTotal,
      });
      historyBanner.showError(
        options.sessionState.currentHistoryBuffered,
        options.sessionState.currentHistoryTotal,
      );
    }, HISTORY_REQUEST_TIMEOUT_MS);
  }

  function syncHistoryUi(reason: string): void {
    requestAnimationFrame(() => {
      const messagesDiv = getMessagesDiv();
      if (!messagesDiv || !options.sessionState.currentSessionId) {
        logSessionDebug('history-banner:sync-skip', {
          reason,
          skipReason: !messagesDiv ? 'missing_messages_div' : 'missing_current_session',
        });
        historyBanner.hide();
        return;
      }
      const autoloadEligible = shouldAutoloadHistory({
        historyPending: !!options.sessionState.currentHistoryPending,
        currentHistoryLoading: !!options.sessionState.currentHistoryLoading,
        snapshotLoading: isCurrentSnapshotLoading(),
        scrollTop: messagesDiv.scrollTop,
        scrollHeight: messagesDiv.scrollHeight,
        clientHeight: messagesDiv.clientHeight,
      });
      logSessionDebug('history-banner:sync', {
        reason,
        sessionId: options.sessionState.currentSessionId,
        historyPending: !!options.sessionState.currentHistoryPending,
        currentHistoryLoading: !!options.sessionState.currentHistoryLoading,
        historyBuffered: options.sessionState.currentHistoryBuffered,
        historyTotal: options.sessionState.currentHistoryTotal,
        isGenerating: !!options.composeState.isGenerating,
        scrollTop: messagesDiv.scrollTop,
        scrollHeight: messagesDiv.scrollHeight,
        clientHeight: messagesDiv.clientHeight,
        autoloadEligible,
        bannerStatus: historyBanner.getStatus(),
      });
      if (options.sessionState.currentHistoryLoading) {
        historyBanner.showLoading(
          options.sessionState.currentHistoryBuffered,
          options.sessionState.currentHistoryTotal,
        );
        return;
      }
      if (!options.sessionState.currentHistoryPending) {
        clearHistoryRequestTimeout();
        const shouldShowComplete = shouldShowCompleteHistoryBanner({
          reason,
          previousStatus: historyBanner.getStatus(),
          historyPending: false,
        });
        if (shouldShowComplete && options.sessionState.currentHistoryTotal > 0) {
          historyBanner.showComplete(
            options.sessionState.currentHistoryBuffered,
            options.sessionState.currentHistoryTotal,
          );
        } else {
          // 进入会话、缓存恢复或普通刷新时，没有真实分页完成就不能显示 complete 提示。
          historyBanner.hide();
        }
        return;
      }
      if (
        reason === 'session_history_chunk'
        && historyBanner.getStatus() === 'loading'
      ) {
        historyBanner.showProgress(
          options.sessionState.currentHistoryBuffered,
          options.sessionState.currentHistoryTotal,
        );
        return;
      }
      if (historyBanner.getStatus() === 'error') return;
      if (historyBanner.getStatus() === 'progress') return;
      if (!autoloadEligible) {
        logSessionDebug('history-banner:hide-noneligible', {
          reason,
          sessionId: options.sessionState.currentSessionId,
          historyBuffered: options.sessionState.currentHistoryBuffered,
          historyTotal: options.sessionState.currentHistoryTotal,
          scrollTop: messagesDiv.scrollTop,
          scrollHeight: messagesDiv.scrollHeight,
          clientHeight: messagesDiv.clientHeight,
          bannerStatus: historyBanner.getStatus(),
        });
        historyBanner.hide();
        return;
      }
      // 会话快照和历史块只同步状态，不能把切换动作误判成滚动到顶部。
      // 下一页历史只能由真实的顶部滚动或用户手动重试触发。
      if (reason !== 'top_visible' && reason !== 'banner_retry') return;
      requestMoreHistory(reason);
    });
  }

  function requestMoreHistory(reason: string) {
    if (!options.sessionState.currentSessionId) {
      logSessionDebug('history-banner:request-skip', {
        reason,
        skipReason: 'missing_current_session',
      });
      return;
    }
    if (!options.sessionState.currentHistoryPending) {
      logSessionDebug('history-banner:request-skip', {
        reason,
        sessionId: options.sessionState.currentSessionId,
        skipReason: 'history_not_pending',
        historyBuffered: options.sessionState.currentHistoryBuffered,
        historyTotal: options.sessionState.currentHistoryTotal,
      });
      return;
    }
    const sessionId = options.sessionState.currentSessionId;
    if (isCurrentSnapshotLoading()) {
      logSessionDebug('history-banner:request-skip', { reason, sessionId, skipReason: 'snapshot_loading' });
      return;
    }
    if (options.sessionState.currentHistoryLoading) {
      logSessionDebug('history-banner:request-skip', {
        reason,
        sessionId: options.sessionState.currentSessionId,
        skipReason: 'already_loading',
        historyBuffered: options.sessionState.currentHistoryBuffered,
        historyTotal: options.sessionState.currentHistoryTotal,
      });
      return;
    }
    const task = startHistoryTask(sessionId, {
      pending: !!options.sessionState.currentHistoryPending,
      total: options.sessionState.currentHistoryTotal,
      buffered: options.sessionState.currentHistoryBuffered,
    });
    if (!task.started || task.requestSeq === null) {
      logSessionDebug('history-banner:request-skip', {
        reason,
        sessionId,
        skipReason: task.state.loading ? 'task_already_loading' : 'task_not_pending',
        requestSeq: task.requestSeq,
        historyBuffered: task.state.buffered,
        historyTotal: task.state.total,
      });
      options.sessionState.currentHistoryLoading = task.state.loading;
      options.sessionState.currentHistoryRequestSeq = task.requestSeq || 0;
      return;
    }
    const historyRequestSeq = task.requestSeq;
    const currentSessionId = String(options.sessionState.currentSessionId || '').trim();
    const isInSession = sessionId === currentSessionId;
    const loadKind = reason === 'top_visible'
      ? 'scroll_top'
      : reason === 'banner_retry'
        ? 'retry'
        : reason === 'initial_history_window'
          ? 'initial_window'
          : reason;
    const loadedCount = Number(options.sessionState.currentHistoryBuffered) || 0;
    const historyTotal = Number(options.sessionState.currentHistoryTotal) || 0;
    // 画面最旧一条消息的身份才是真实分页锚点；loadedCount 只作为服务端回退和诊断基准。
    const loadedAnchor = getOldestRenderedMessageIdentity();
    const loadedRange = {
      start: Math.max(0, historyTotal - loadedCount),
      end: historyTotal,
    };
    const requestedRange = {
      start: Math.max(0, loadedRange.start - 24),
      end: loadedRange.start,
    };
    options.sessionState.currentHistoryRequestSeq = historyRequestSeq;
    const requestStartedAt = Date.now();
    const activeLoad = options.sessionState.activeSessionLoad;
    if (activeLoad?.sessionId === options.sessionState.currentSessionId) {
      activeLoad.historyRequestSeq = historyRequestSeq;
      activeLoad.historyRequestStartedAt = requestStartedAt;
    }
    logSessionDebug('history-banner:request', {
      requestSeq: historyRequestSeq,
      reason,
      sessionId,
      historyPending: !!options.sessionState.currentHistoryPending,
      currentHistoryLoading: !!options.sessionState.currentHistoryLoading,
      historyBuffered: options.sessionState.currentHistoryBuffered,
      historyTotal: options.sessionState.currentHistoryTotal,
      isGenerating: !!options.composeState.isGenerating,
    });
    options.sessionState.currentHistoryLoading = true;
    historyBanner.showLoading(
      options.sessionState.currentHistoryBuffered,
      options.sessionState.currentHistoryTotal,
    );
    scheduleHistoryRequestTimeout(sessionId, historyRequestSeq);
    logScrollDebug('history-autoload:request', {
      requestSeq: historyRequestSeq,
      reason,
      sessionId,
      historyBuffered: options.sessionState.currentHistoryBuffered,
      historyTotal: options.sessionState.currentHistoryTotal,
    });
    logSessionLoadDebug('history:request-sent', {
      requestSeq: historyRequestSeq,
      reason,
      sessionId,
      loadSource: reason,
      loadKind,
      loadScope: isInSession ? 'in_session' : 'out_of_session',
      loadMode: 'history_page',
      requestedCount: requestedRange.end - requestedRange.start,
      requestedRange,
      loadedCount,
      loadedRange,
      loadedAnchor,
      historyRemaining: Math.max(0, historyTotal - loadedCount),
    });
    // 分页范围由 loadedCount 推算；发出前复核它是否超过消息区真实渲染的窗口。
    reportHistoryWindowDivergence({
      stage: 'request_history',
      sessionId,
      declaredBuffered: options.sessionState.currentHistoryBuffered,
      renderedMessageCount: countRenderedMessages(),
      historyTotal: options.sessionState.currentHistoryTotal,
      historyPending: !!options.sessionState.currentHistoryPending,
      reason,
      requestSeq: historyRequestSeq,
      renderComplete: isMessageRenderComplete(),
    });
    options.send({
      type: 'request_session_history',
      sessionId,
      loadedCount,
      loadedAnchor,
      requestSeq: historyRequestSeq,
      loadSource: reason,
      loadKind,
      loadScope: isInSession ? 'in_session' : 'out_of_session',
      requestedCount: requestedRange.end - requestedRange.start,
      requestedRange,
      loadedRange,
    });
  }

  function scheduleHistoryAutoload(reason: string) {
    if (pendingHistoryAutoloadFrame) cancelAnimationFrame(pendingHistoryAutoloadFrame);
    pendingHistoryAutoloadFrame = requestAnimationFrame(() => {
      pendingHistoryAutoloadFrame = 0;
      syncHistoryUi(reason);
    });
  }

  /** 统一注册分页事实，调用方只负责一次性绑定页面生命周期。 */
  function bindEvents(): void {
    document.addEventListener('webcoding-session-history-chunk', (event: any) => {
      const sessionId = String(event?.detail?.sessionId || '').trim();
      const messages = Array.isArray(event?.detail?.messages) ? event.detail.messages : [];
      if (!sessionId || messages.length === 0) return;
      logSessionDebug('history-banner:chunk-received', {
        sessionId,
        messageCount: messages.length,
        currentHistoryBuffered: options.sessionState.currentHistoryBuffered,
        currentHistoryTotal: options.sessionState.currentHistoryTotal,
      });
      const existing = options.sessionExportSnapshots.get(sessionId);
      if (existing) {
        existing.messages = messages.concat(Array.isArray(existing.messages) ? existing.messages : []);
        options.sessionExportSnapshots.set(sessionId, existing);
      }
      if (sessionId === options.sessionState.currentSessionId) {
        const activeLoad = options.sessionState.activeSessionLoad;
        const requestStartedAt = activeLoad?.sessionId === sessionId ? activeLoad.historyRequestStartedAt : 0;
        logSessionLoadDebug('history:response-received', {
          requestSeq: event?.detail?.requestSeq
            ?? (activeLoad?.sessionId === sessionId ? activeLoad.historyRequestSeq : null),
          sessionId,
          messageCount: messages.length,
          durationMs: requestStartedAt ? Date.now() - requestStartedAt : null,
          remaining: event?.detail?.remaining ?? null,
        });
        clearHistoryRequestTimeout();
      }
    });
    document.addEventListener('webcoding-history-state-changed', (event: any) => {
      const sessionId = String(event?.detail?.sessionId || '').trim();
      if (!sessionId) return;
      const snapshotBuffered = Number.isFinite(event?.detail?.historyBuffered)
        ? Number(event.detail.historyBuffered)
        : 0;
      const existingHistoryTask = getHistoryTask(sessionId);
      const hasExistingHistoryProgress = hasHistoryProgressBeyond(sessionId, snapshotBuffered);
      seedHistoryTask(sessionId, {
        pending: !!event?.detail?.historyPending,
        total: event?.detail?.historyTotal,
        buffered: event?.detail?.historyBuffered,
      });
      if (sessionId !== options.sessionState.currentSessionId) return;
      const source = String(event?.detail?.source || 'history_state_changed');
      logSessionDebug('history-banner:state-changed', {
        source,
        sessionId,
        historyTotal: event?.detail?.historyTotal ?? null,
        historyBuffered: event?.detail?.historyBuffered ?? null,
        historyPending: event?.detail?.historyPending ?? null,
        historyLoading: event?.detail?.historyLoading ?? null,
        activeLoadSessionId: options.sessionState.activeSessionLoad?.sessionId || null,
      });
      options.updateSessionItemLoadedMessageCount?.(sessionId);
      if (
        source === 'apply_session_snapshot'
        && event?.detail?.historyPending
        && options.sessionState.activeSessionLoad?.sessionId === sessionId
        && !existingHistoryTask?.loading
        && !hasExistingHistoryProgress
      ) {
        logSessionDebug('history-banner:initial-window-skipped', {
          sessionId,
          reason: 'await_user_scroll',
          historyBuffered: event?.detail?.historyBuffered ?? null,
          historyTotal: event?.detail?.historyTotal ?? null,
          currentHistoryLoading: !!event?.detail?.historyLoading,
          activeLoadSessionId: options.sessionState.activeSessionLoad?.sessionId || null,
        });
      }
      // 后续分页仍由滚动位置驱动，避免后台恢复或空闲刷新时自动拉取全部历史。
      scheduleHistoryAutoload(source);
    });
    document.addEventListener('webcoding-history-top-visible', (event: any) => {
      logSessionDebug('history-banner:top-visible', {
        sessionId: options.sessionState.currentSessionId || null,
        source: event?.detail?.source || null,
        userIntentGeneration: event?.detail?.userIntentGeneration ?? null,
        historyPending: !!options.sessionState.currentHistoryPending,
        currentHistoryLoading: !!options.sessionState.currentHistoryLoading,
        historyBuffered: options.sessionState.currentHistoryBuffered,
        historyTotal: options.sessionState.currentHistoryTotal,
        scrollTop: event?.detail?.scrollTop ?? null,
        scrollHeight: event?.detail?.scrollHeight ?? null,
        clientHeight: event?.detail?.clientHeight ?? null,
      });
      syncHistoryUi('top_visible');
    });

  }

  return {
    bindEvents,
    scheduleAutoload: scheduleHistoryAutoload,
    hide: () => historyBanner.hide(),
    reset: () => { clearHistoryRequestTimeout(); historyBanner.hide(); },
  };
}
