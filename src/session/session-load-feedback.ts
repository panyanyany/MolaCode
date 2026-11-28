import { sessionState } from '../state';
import type { ActiveSessionLoadState } from '../types';
import { getSessionMeta } from './cache';
import { getDebugSettings, logSessionLoadDebug } from '../ui/session-debug';
import { createSessionHintDelayDiagnostics } from './session-hint-delay-diagnostics';
import { createSessionSyncHintController } from './session-sync-hint';
import type { SessionLoadTimingTracker } from './session-load-timing';
import { setSessionNetworkForeground } from './session-network-priority';
import { matchesSessionLoad } from './session-load-identity';

type SessionLoadingOptions = {
  loadRequestId?: string; blocking?: boolean; label?: string; requestedAt?: number;
  phase?: NonNullable<ActiveSessionLoadState['phase']>;
  context?: ActiveSessionLoadState['context']; closeSidebarOnApply?: boolean;
  completeSyncHint?: boolean; syncHintSessionId?: string | null; endReason?: string;
};

/** 加载反馈唯一入口：状态归属、提示文案、输入禁用、前台优先级和边界日志一起收尾。 */
export function createSessionLoadFeedback(sessionLoadTiming: SessionLoadTimingTracker) {
  // 弱缓存先展示旧内容；2 秒内保持安静，超过后显示同步提示，等待终态收尾。
  const SESSION_SYNC_HINT_DELAY_MS = 2000;
  let sampleHintDelay: ReturnType<typeof createSessionHintDelayDiagnostics> | undefined;
  const sessionSyncHint = createSessionSyncHintController(
    {
      getRoot: () => document.getElementById('session-sync-hint'),
      getLabel: () => document.getElementById('session-sync-hint-label'),
    },
    {
      delayMs: SESSION_SYNC_HINT_DELAY_MS,
      nowMs: () => Date.now(),
      monotonicNowMs: () => performance.now(),
      setTimeoutFn: (handler, timeoutMs) => globalThis.setTimeout(handler, timeoutMs),
      clearTimeoutFn: (timerId) => globalThis.clearTimeout(timerId as Parameters<typeof globalThis.clearTimeout>[0]),
    },
    {
      onShown: (sessionId, delayMs, context) => {
        logSessionLoadDebug('session-sync:shown', { sessionId, delayMs, ...context });
        const lateMs = context.timerLateMs;
        if (typeof lateMs === 'number' && getDebugSettings().sessionReply) {
          sampleHintDelay?.(lateMs, delayDiagnostics =>
            logSessionLoadDebug('session-sync:hint-delay', { sessionId, ...context, delayDiagnostics }));
        }
      },
      onHidden: (sessionId, reason, context) => {
        logSessionLoadDebug('session-sync:hidden', { sessionId, reason, ...context });
      },
      onMissingDom: (sessionId) => {
        logSessionLoadDebug('session-sync-hint:dom-missing', { sessionId });
      },
    },
  );

  function getSessionLoadingOverlay() { return document.getElementById('session-loading-overlay'); }
  function getSessionLoadingLabelEl() { return document.getElementById('session-loading-label'); }
  function getMsgInput() { return document.getElementById('msg-input') as HTMLInputElement | null; }
  function getModeSelect() { return document.getElementById('mode-select') as HTMLSelectElement | null; }
  function getSendBtn() { return document.getElementById('send-btn') as HTMLButtonElement | null; }
  function getAbortBtn() { return document.getElementById('abort-btn') as HTMLButtonElement | null; }

  /** 初始展示、阶段切换和日志共用同一文案解析，显式提示只在当前阶段有效。 */
  function resolveLabel(sessionId: string, phase: NonNullable<ActiveSessionLoadState['phase']>, blocking: boolean, explicit?: string): string {
    if (explicit) return explicit;
    if (phase === 'recovering_connection') return blocking
      ? '连接恢复中，正在等待会话消息…' : '连接恢复中，已显示的消息可继续阅读…';
    if (phase === 'reading_local') return '正在读取本地会话…';
    if (phase === 'checking') {
      const entry = sessionState.sessionCache.get(sessionId);
      // 已完成正文可读，远端确认不能让用户误以为仍在等待消息生成或下载。
      if (entry?.contentAuthority === 'authoritative' && entry.snapshot.updated && !getSessionMeta(sessionId)?.isRunning)
        return '正在确认是否有更新，现有消息可继续阅读…';
      return '正在同步最新状态…';
    }
    const meta = getSessionMeta(sessionId);
    const title = meta?.title ? `"${meta.title}"` : '所选会话';
    return `正在加载 ${title} 的消息…`;
  }

  /** 阶段只随真实传输状态切换，不能将缓存已可读的后台等待标成消息尚未加载。 */
  function updateSessionLoadPhase(phase: NonNullable<ActiveSessionLoadState['phase']>, reason: string, explicitLabel?: string): void {
    const active = sessionState.activeSessionLoad;
    if (!active || active.phase === phase) return;
    const previousPhase = active.phase ?? null;
    active.phase = phase;
    const label = resolveLabel(active.sessionId, phase, active.blocking, explicitLabel);
    if (active.blocking) { const element = getSessionLoadingLabelEl(); if (element) element.textContent = label; }
    else sessionSyncHint.updateLabel(active.sessionId, label, { phase });
    logSessionLoadDebug('session-load:phase', { sessionId: active.sessionId, loadRequestId: active.loadRequestId,
      chainRequestId: active.chainRequestId, ...sessionLoadTiming.describe(active.sessionId, active.loadRequestId),
      phase, previousPhase, reason, blocking: active.blocking, label });
  }

  function setSessionLoading(sessionId: string | null, options: SessionLoadingOptions = {}): void {
    setSessionNetworkForeground(sessionId ? options.loadRequestId || sessionId : null);
    const loading = !!sessionId;
    const blocking = options.blocking !== false;
    const phase = options.phase || (blocking ? 'loading_messages' : 'checking');
    const label = loading ? resolveLabel(sessionId, phase, blocking, options.label) : null;
    const previousLoad = sessionState.activeSessionLoad;
    if (!loading && previousLoad) logSessionLoadDebug('session-load:phase', {
      sessionId: previousLoad.sessionId, loadRequestId: previousLoad.loadRequestId, chainRequestId: previousLoad.chainRequestId,
      ...sessionLoadTiming.describe(previousLoad.sessionId, previousLoad.loadRequestId), phase: 'idle',
      previousPhase: previousLoad.phase ?? null, reason: options.endReason || 'cleared',
    });
    sessionState.activeSessionLoad = loading
      ? {
        sessionId,
        loadRequestId: options.loadRequestId,
        chainRequestId: sessionId ? sessionLoadTiming.describe(sessionId, options.loadRequestId).chainRequestId : undefined,
        blocking,
        context: options.context || null,
        closeSidebarOnApply: !!options.closeSidebarOnApply,
        snapshot: null,
      }
      : null;
    const showOverlay = !!(loading && blocking);
    if (loading && !blocking) {
      if (!sampleHintDelay && getDebugSettings().sessionReply) sampleHintDelay = createSessionHintDelayDiagnostics();
      // 非阻塞加载不抢焦点、不禁用输入，只延迟显示轻量同步状态。
      sessionSyncHint.showAfterDelay(
        sessionId,
        label,
        options.requestedAt ?? Date.now(),
        { loadRequestId: options.loadRequestId, chainRequestId: sessionState.activeSessionLoad?.chainRequestId },
      );
    } else if (options.completeSyncHint) {
      // 成功/失败共用最终信号；终态立即撤掉等待提示，快速加载保持安静。
      sessionSyncHint.complete(options.syncHintSessionId || undefined, options.endReason);
    } else {
      sessionSyncHint.clear();
    }
    // 错误示范：阶段更新再次生成文案，会覆盖本地读取等显式提示，并使日志与 DOM 不一致。
    if (loading) updateSessionLoadPhase(phase, 'request_started', label);
    const overlay = getSessionLoadingOverlay();
    const labelEl = getSessionLoadingLabelEl();
    const msgInput = getMsgInput();
    const modeSelect = getModeSelect();
    const sendBtn = getSendBtn();
    const abortBtn = getAbortBtn();
    document.body.classList.toggle('session-loading-active', showOverlay);
    logSessionLoadDebug('load:set-session-loading', {
      sessionId: sessionId || null,
      loading,
      blocking,
      showOverlay,
      label,
      contextReason: options.context?.reason || null,
      closeSidebarOnApply: !!options.closeSidebarOnApply,
      activeLoadSessionId: sessionState.activeSessionLoad?.sessionId || null,
      currentSessionId: sessionState.currentSessionId || null,
    });
    if (overlay) {
      overlay.hidden = !showOverlay;
      overlay.setAttribute('aria-hidden', showOverlay ? 'false' : 'true');
    }
    if (labelEl) labelEl.textContent = label || '正在整理消息与上下文…';
    if (msgInput) msgInput.disabled = showOverlay;
    if (modeSelect) modeSelect.disabled = showOverlay;
    if (sendBtn) sendBtn.disabled = showOverlay;
    if (abortBtn) abortBtn.disabled = showOverlay;
    if (showOverlay && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  }

  function clearSessionLoading(sessionId?: string, loadRequestId?: string, endReason = 'settled'): void {
    if (loadRequestId && !matchesSessionLoad(sessionState.activeSessionLoad, { sessionId, loadRequestId })) return;
    if (sessionId && sessionState.activeSessionLoad && sessionState.activeSessionLoad.sessionId !== sessionId) return;
    setSessionLoading(null, {
      blocking: false,
      completeSyncHint: true,
      syncHintSessionId: sessionId || null,
      endReason,
    });
  }

  function isBlockingSessionLoad(sessionId?: string): boolean {
    return !!(
      sessionState.activeSessionLoad &&
      sessionState.activeSessionLoad.blocking &&
      (!sessionId || sessionState.activeSessionLoad.sessionId === sessionId)
    );
  }

  return { setSessionLoading, clearSessionLoading, isBlockingSessionLoad, updateSessionLoadPhase };
}
