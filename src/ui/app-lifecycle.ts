import { createSessionLoadContext } from '../session/session-load-context';
import { createSessionHistoryController } from './session-history-controller';
import { logCodexSteeringDebug, logSessionLoadDebug } from './session-debug';
import { isProjectedSnapshot } from '../session/snapshot-projection';

type AppLifecycleOptions = {
  loginForm: HTMLFormElement;
  loginPassword: HTMLInputElement;
  loginError: HTMLElement;
  loginOverlay: HTMLElement;
  app: HTMLElement;
  rememberPw: HTMLInputElement | null;
  getLoginPending: () => boolean;
  setLoginPendingState: (pending: boolean, message?: string) => void;
  clearLoginPendingState: () => void;
  getLoginAttemptToken: () => number;
  setLoginAttemptToken: (value: number) => void;
  setPendingAuthPassword: (value: string | null) => void;
  setLoginTimeoutId: (value: number | null) => void;
  waitForSocketOpen: () => Promise<void>;
  getSocket: () => { readyState?: number } | null;
  send: (payload: any) => void;
  requestNotificationPermission: () => void;
  clearRememberedPassword: () => void;
  restoreRememberedPasswordInput: () => void;
  connect: () => void;
  connectionState: any;
  sessionState: any;
  composeState: any;
  getPendingOutgoingMessage: () => any;
  retryPendingOutgoingMessage: (reason?: string) => void;
  requiresSessionBeforeMessageSubmit?: () => boolean;
  sessionExportSnapshots: Map<string, any>;
  deepClone: (value: any) => any;
  maybeConfirmPendingOutgoingMessage: (messages: any[]) => void;
  openSession: (id: string, options?: any) => void;
  getLastVisibilityResyncAt: () => number;
  setLastVisibilityResyncAt: (value: number) => void;
  visibilityResyncThrottleMs: number;
  updateCwdBadge: () => void;
  updateSessionItemLoadedMessageCount?: (sessionId: string) => void;
  requestProjectsGitStatus?: (opts?: { force?: boolean }) => void;
  rememberedPasswordStorageKey: string;
};

export function createAppLifecycleController(options: AppLifecycleOptions) {
  const history = createSessionHistoryController(options);

  async function doLogin() {
    if (options.getLoginPending()) return;
    const pw = options.loginPassword.value;
    if (!pw) return;
    const attemptToken = Date.now();
    options.setLoginAttemptToken(attemptToken);
    options.setPendingAuthPassword(pw);
    options.loginError.hidden = true;
    options.setLoginPendingState(true);
    const timeoutId = window.setTimeout(() => {
      if (options.getLoginAttemptToken() !== attemptToken) return;
      options.setPendingAuthPassword(null);
      options.setLoginPendingState(false, '登录超时，请重试');
    }, 12000);
    options.setLoginTimeoutId(timeoutId);
    try {
      await options.waitForSocketOpen();
      if (options.getLoginAttemptToken() !== attemptToken) return;
      const socket = options.getSocket();
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        throw new Error('连接未就绪，请稍后重试');
      }
      options.send({ type: 'auth', password: pw });
    } catch (error: any) {
      if (options.getLoginAttemptToken() !== attemptToken) return;
      options.setPendingAuthPassword(null);
      options.setLoginPendingState(false, error?.message || '连接失败，请稍后重试');
    }
    options.requestNotificationPermission();
  }

  function bindLoginHandlers() {
    options.loginForm.addEventListener('submit', (e) => {
      e.preventDefault();
      doLogin();
    });
    options.loginForm.querySelector('button[type="submit"]')?.addEventListener('click', (e) => {
      e.preventDefault();
      doLogin();
    });
    options.rememberPw?.addEventListener('change', () => {
      if (!options.rememberPw?.checked) options.clearRememberedPassword();
    });
  }

  function bindGlobalLifecycleHandlers() {
    document.addEventListener('webcoding-auth-restored', () => {
      options.clearLoginPendingState();
      const pendingOutgoingMessage = options.getPendingOutgoingMessage();
      if (!pendingOutgoingMessage) return;
      if (
        pendingOutgoingMessage.sessionId &&
        options.sessionState.currentSessionId &&
        pendingOutgoingMessage.sessionId !== options.sessionState.currentSessionId
      ) return;
      const clientMessageId = pendingOutgoingMessage.clientMessageId;
      const sessionId = pendingOutgoingMessage.sessionId ?? null;
      setTimeout(() => {
        const currentPending = options.getPendingOutgoingMessage();
        // 定时器只属于触发认证恢复时的消息与目标，避免命中新消息或首页草稿。
        if (!currentPending || currentPending.clientMessageId !== clientMessageId) return;
        if ((currentPending.sessionId ?? null) !== sessionId) return;
        const currentSessionId = options.sessionState.currentSessionId ?? null;
        if (sessionId && currentSessionId && currentSessionId !== sessionId) return;
        if (options.requiresSessionBeforeMessageSubmit?.()) return;
        options.retryPendingOutgoingMessage('auth-restored');
      }, 1200);
    });
    document.addEventListener('webcoding-auth-failed', () => {
      options.clearLoginPendingState();
    });
    document.addEventListener('webcoding-session-snapshot', (event: any) => {
      const snapshot = event?.detail?.snapshot || null;
      const messages = Array.isArray(snapshot?.messages) ? snapshot.messages : [];
      const pending = options.getPendingOutgoingMessage();
      logCodexSteeringDebug('ui:session-snapshot-received', {
        sessionId: snapshot?.sessionId || null,
        currentSessionId: options.sessionState.currentSessionId || null,
        messageCount: messages.length,
        userMessageCount: messages.filter((message: any) => message?.role === 'user').length,
        pendingClientMessageId: pending?.clientMessageId || null,
        pendingMessagePresent: !!pending && messages.some((message: any) => message?.clientMessageId === pending.clientMessageId),
        isRunning: !!snapshot?.isRunning,
      });
      // projection 只用于低载荷预览/运行通知，不能降低导出快照的完整性。
      if (snapshot?.sessionId && !isProjectedSnapshot(snapshot)) {
        options.sessionExportSnapshots.set(snapshot.sessionId, options.deepClone(snapshot));
      }
      options.maybeConfirmPendingOutgoingMessage(event?.detail?.messages || []);
      const shouldCheckAutoload = !!(
        snapshot?.sessionId
        && (
          snapshot.sessionId === options.sessionState.currentSessionId
          || snapshot.sessionId === options.sessionState.activeSessionLoad?.sessionId
        )
      );
      if (shouldCheckAutoload) {
        history.scheduleAutoload('session_snapshot');
      }
    });
    history.bindEvents();

    window.addEventListener('resize', options.updateCwdBadge);
    window.addEventListener('online', () => {
      options.connectionState.reconnectAttempts = 0;
      if (!options.connectionState.ws || options.connectionState.ws.readyState > WebSocket.OPEN) options.connect();
    });

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch((error) => {
        console.warn('[WEBCODING-SW]', 'service worker register failed', error);
      });
    }

    localStorage.removeItem('webcoding-pw');
    localStorage.removeItem(options.rememberedPasswordStorageKey);
    options.restoreRememberedPasswordInput();

    /** 页面生命周期只记录边界；恢复可见时合并记录实际采取的动作。 */
    const logPageLifecycle = (event: string, action?: string) => logSessionLoadDebug(`page:${event}`, {
      sessionId: options.sessionState.currentSessionId || null,
      visibility: document.visibilityState,
      wsReadyState: options.connectionState.ws?.readyState ?? null,
      isGenerating: !!options.composeState.isGenerating,
      currentSessionRunning: !!options.sessionState.currentSessionRunning,
      ...(action ? { action } : {}),
    });
    document.addEventListener('freeze', () => logPageLifecycle('freeze'));
    document.addEventListener('resume', () => logPageLifecycle('resume'));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') {
        logPageLifecycle('hidden');
        return;
      }
      const now = Date.now();
      if (now - options.getLastVisibilityResyncAt() < options.visibilityResyncThrottleMs) {
        logPageLifecycle('visible', 'throttled');
        return;
      }
      options.setLastVisibilityResyncAt(now);
      const readyState = options.connectionState.ws?.readyState;
      const sessionId = options.sessionState.currentSessionId;
      if (readyState === undefined || readyState > WebSocket.OPEN) {
        logPageLifecycle('visible', 'connect');
        options.connect();
      } else if (readyState === WebSocket.OPEN && sessionId) {
        logPageLifecycle('visible', 'foreground_resync');
        history.hide();
        options.openSession(sessionId, {
          forceSync: true,
          blocking: false,
          context: createSessionLoadContext('foreground_resync'),
        });
        options.requestProjectsGitStatus?.();
      } else {
        if (readyState === WebSocket.OPEN) options.requestProjectsGitStatus?.();
        logPageLifecycle('visible', 'none');
      }
    });

    if (!options.connectionState.authToken) {
      history.reset();
      options.loginOverlay.hidden = false;
      options.app.hidden = true;
      options.restoreRememberedPasswordInput();
    } else {
      options.loginOverlay.hidden = true;
      options.app.hidden = false;
    }
  }

  return {
    bindLoginHandlers,
    bindGlobalLifecycleHandlers,
  };
}
