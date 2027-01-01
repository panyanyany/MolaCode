import { syncReplyClock } from '../session/reply-time';
// === WebSocket Connection ===
// connect / send / scheduleReconnect
// 依赖注入模式避免与 session/render 模块的循环引用

import { connectionState } from '../state';
import { WS_URL, RECONNECT_MAX_ATTEMPTS } from '../constants';
import { showToast } from '../ui/toast';
import { logCodexBubbleDebug, logCodexSteeringDebug, logConnectionDebug } from '../ui/session-debug';
import { captureSessionInfoFrameBytes } from './frame-size';
import { composeState as stateComposeState, sessionState as stateSessionState } from '../state';
import { WS_PROBE_INTERVAL_MS, decideProbeAction } from './liveness';
import { isSessionWsFrame, recordWsConnection, recordWsFrame } from '../diagnostics/recording-ws';
import { getActiveHttpSessionDownload } from '../session/http-session-loader';
import { emitWsEvent } from './events';
import { recordPendingSessionCreation } from '../session/session-create-intent';

// 注入回调（由 app.ts 在初始化时设置）
let _handleMessage: ((msg: unknown) => void) | null = null;
let _clearSessionLoading: (() => void) | null = null;
let _appendError: ((msg: string, opts?: { type?: string; dismissible?: boolean }) => void) | null = null;
let _getPendingAuthPassword: (() => string | null) | null = null;
let _onDisconnected: (() => void) | null = null;
let connectStartedAt = 0;
let authStartedAt = 0;
/** 最近一次收到任意服务端消息的时间；0 表示尚未收到。仅用于 force-reconnect 的日志。 */
let lastMessageAt = 0;
/** 已经发出、但还没等到任何回复的探测次数；收到任何服务端消息都会清零。 */
let pendingProbes = 0;
let connectionId = 0;
let lastMessageType: string | null = null;
let livenessTimer: ReturnType<typeof setInterval> | null = null;
let livenessResumeTimer: ReturnType<typeof setTimeout> | null = null;
let nextProbeAt = 0;
let livenessListenerAttached = false;

export type ConnectionRecordingCheckpoint = { version: 1; watching: boolean; probeInMs: number;
  pendingProbes: number; visibilityState: DocumentVisibilityState };

/** 录制可能从连接中途开始，必须保存剩余探活时间和未回复次数。 */
export function captureConnectionCheckpoint(): ConnectionRecordingCheckpoint {
  return { version: 1, watching: !!(livenessTimer || livenessResumeTimer), pendingProbes,
    probeInMs: Math.max(0, Math.min(WS_PROBE_INTERVAL_MS, nextProbeAt - Date.now())),
    visibilityState: typeof document !== 'undefined' && document.visibilityState === 'visible' ? 'visible' : 'hidden' };
}

/** 隔离回放恢复计时相位；探测、超时判定和重连仍走生产函数。 */
export function restoreConnectionCheckpoint(value: ConnectionRecordingCheckpoint): void {
  if (value?.version !== 1 || typeof value.watching !== 'boolean' || !Number.isFinite(value.probeInMs)
    || value.probeInMs < 0 || value.probeInMs > WS_PROBE_INTERVAL_MS || !Number.isInteger(value.pendingProbes)
    || value.pendingProbes < 0 || value.pendingProbes > 2 || !['visible', 'hidden'].includes(value.visibilityState)) throw new Error('invalid connection recording checkpoint');
  if (livenessTimer) clearInterval(livenessTimer);
  if (livenessResumeTimer) clearTimeout(livenessResumeTimer);
  livenessTimer = null; livenessResumeTimer = null; pendingProbes = value.pendingProbes;
  nextProbeAt = Date.now() + value.probeInMs;
  if (value.watching) livenessResumeTimer = setTimeout(() => {
    livenessResumeTimer = null;
    livenessTimer = setInterval(livenessTick, WS_PROBE_INTERVAL_MS);
    livenessTick();
  }, value.probeInMs);
}

/** 统一真实探活回调，记录下一次截止点供稀疏检查点恢复。 */
function livenessTick(): void {
  nextProbeAt = Date.now() + WS_PROBE_INTERVAL_MS;
  if (document.visibilityState === 'visible') probeOnce('interval');
}

/**
 * 探测一次：发 `{type:'ping'}`，等服务器回 `{type:'pong'}`（任何服务端消息都算回应）。
 * 非 OPEN 状态交给 onclose/onerror 的重连路径，不在这里抢。
 */
function probeOnce(reason: string): void {
  const socket = connectionState.ws;
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  if (decideProbeAction(pendingProbes) === 'reconnect') {
    forceReconnect(`probe:${pendingProbes}-missed:${reason}`);
    return;
  }
  pendingProbes += 1;
  try {
    send({ type: 'ping', ts: Date.now() });
  } catch {
    // 发送失败说明连接已经坏了；交给 onerror/onclose 的重连路径处理。
  }
}

/** 前台可见时每 3s 探测一次；页面隐藏时不发，避免后台标签页白白耗电。 */
function startLivenessWatch(): void {
  if (typeof document === 'undefined') return;
  if (!livenessListenerAttached) {
    livenessListenerAttached = true;
    document.addEventListener('visibilitychange', () => {
      recordWsConnection('visibility', connectionId, { visibilityState: document.visibilityState });
      if (document.visibilityState !== 'visible') return;
      // 回到前台先探一次：隐藏期间不发探测，这里能立刻发现「其实早就断了」。
      pendingProbes = 0;
      probeOnce('visibilitychange');
    });
  }
  if (livenessTimer || livenessResumeTimer) return;
  nextProbeAt = Date.now() + WS_PROBE_INTERVAL_MS;
  livenessTimer = setInterval(livenessTick, WS_PROBE_INTERVAL_MS);
}

/**
 * 主动丢弃当前 socket 并立刻重建。
 * connect() 在 readyState 为 OPEN/CONNECTING 时会直接 return，换不掉僵尸连接，所以这里先摘引用再连。
 */
export function forceReconnect(reason: string): void {
  const stale = connectionState.ws;
  emitWsEvent('connection_disconnected', null);
  try { _onDisconnected?.(); } catch { /* 诊断取消失败不能阻止重连。 */ }
  recordWsConnection('close', connectionId, { reason: `forced-reconnect:${reason}` });
  logConnectionDebug('force-reconnect', {
    reason,
    readyState: stale?.readyState ?? null,
    idleMs: lastMessageAt ? Date.now() - lastMessageAt : null,
    pendingProbes,
    connectionId,
    lastMessageType,
    activeLoadSessionId: stateSessionState.activeSessionLoad?.sessionId ?? null,
    loadRequestId: stateSessionState.activeSessionLoad?.loadRequestId ?? null,
    // bufferedAmount 只表示客户端待发送队列，不是正在下载的大包大小。
    outgoingBufferedBytes: stale?.bufferedAmount ?? null,
  });
  // 先摘掉引用：旧 socket 的 close/error 回调会因为身份不匹配而被忽略，不会和这次重连打架。
  connectionState.ws = null;
  if (connectionState.reconnectTimer) {
    clearTimeout(connectionState.reconnectTimer);
    connectionState.reconnectTimer = null;
  }
  connectionState.reconnectAttempts = 0;
  pendingProbes = 0;
  try {
    stale?.close();
  } catch {
    // 已经关闭的 socket 再 close 无害，忽略即可。
  }
  connect();
}

/** 在 app 初始化时注入需要的回调，避免循环依赖 */
export function setupConnectionHandlers(handlers: {
  handleMessage: (msg: unknown) => void;
  clearSessionLoading: () => void;
  appendError: (msg: string, opts?: { type?: string; dismissible?: boolean }) => void;
  getPendingAuthPassword: () => string | null;
  onDisconnected?: () => void;
}): void {
  _handleMessage = handlers.handleMessage;
  _clearSessionLoading = handlers.clearSessionLoading;
  _appendError = handlers.appendError;
  _getPendingAuthPassword = handlers.getPendingAuthPassword;
  _onDisconnected = handlers.onDisconnected ?? null;
}

export type SessionLoadDelivery = 'sent' | 'reconnecting' | 'exhausted';

// 后台自动同步与保活帧在断线跳过发送时只记诊断日志，不弹「连接已断开」toast，避免与顶部重连状态条叠加刷屏。
const SILENT_DISCONNECT_MESSAGE_TYPES = new Set([
  'focus_session',
  'load_session',
  'preload_session',
  'list_sessions',
  'session_event_ack',
  'session_read',
  'ping',
  'auth',
  'get_projects_git_status',
]);

export function shouldToastOnSendSkip(data: unknown): boolean {
  const messageType = typeof (data as { type?: unknown })?.type === 'string'
    ? (data as { type: string }).type
    : '';
  return !SILENT_DISCONNECT_MESSAGE_TYPES.has(messageType);
}

export function isSocketOpen(): boolean {
  return connectionState.ws?.readyState === WebSocket.OPEN;
}

/** 校正降级要知道是否仍有重连机会，普通消息继续使用既有发送反馈。 */
export function sendSessionLoad(data: Record<string, unknown>): SessionLoadDelivery {
  if (connectionState.ws?.readyState === WebSocket.OPEN) {
    send(data);
    return 'sent';
  }
  if (connectionState.reconnectAttempts >= RECONNECT_MAX_ATTEMPTS && !connectionState.reconnectTimer
    && connectionState.ws?.readyState !== WebSocket.CONNECTING) return 'exhausted';
  send(data);
  return 'reconnecting';
}

export function send(data: unknown): void {
  if ((data as { type?: unknown })?.type === 'steer') {
    const steerData = data as { sessionId?: string; clientMessageId?: string; text?: string };
    logCodexSteeringDebug('client:ws-send', {
      sessionId: steerData.sessionId || null,
      clientMessageId: steerData.clientMessageId || null,
      textLength: typeof steerData.text === 'string' ? steerData.text.length : 0,
      currentSessionId: stateSessionState.currentSessionId || null,
      currentSessionRunning: !!stateSessionState.currentSessionRunning,
      isGenerating: !!stateComposeState.isGenerating,
    });
  }
  if (connectionState.ws && connectionState.ws.readyState === WebSocket.OPEN) {
    try {
      connectionState.ws.send(JSON.stringify(data));
      if ((data as { type?: unknown })?.type === 'new_session') recordPendingSessionCreation(connectionState.ws);
      recordWsFrame('send', data);
    } catch (cause) {
      if (isSessionWsFrame('send', data)) recordWsConnection('send-failed', connectionId, { reason: 'send-threw', messageType: (data as { type?: string })?.type ?? null });
      throw cause;
    }
  } else {
    if (isSessionWsFrame('send', data)) recordWsConnection('send-failed', connectionId, { reason: 'socket-not-open', messageType: (data as { type?: string })?.type ?? null });
    logConnectionDebug('send-skipped', {
      readyState: connectionState.ws?.readyState ?? null,
      messageType: (data as { type?: unknown })?.type || null,
    });
    if (shouldToastOnSendSkip(data)) showToast('连接已断开，正在重连…');
  }
}

export function scheduleReconnect(): void {
  if (connectionState.reconnectTimer) {
    logConnectionDebug('reconnect-skipped', { reason: 'already-scheduled' });
    return;
  }
  if (connectionState.reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) {
    logConnectionDebug('reconnect-give-up', { attempts: connectionState.reconnectAttempts });
    // 错误示范：只追加错误气泡，会留下已经不会重试的同步提示和前台占用。
    emitWsEvent('connection_recovery_failed', null);
    _appendError?.('连接已断开且重连失败，请刷新页面重试。', { type: 'connection', dismissible: false });
    return;
  }
  if (navigator.onLine === false) {
    logConnectionDebug('reconnect-waiting-offline', { attempts: connectionState.reconnectAttempts });
    showToast('网络已断开，等待恢复…');
    return;
  }

  document.body.classList.add('ws-reconnecting');

  const delay = Math.min(1000 * Math.pow(2, connectionState.reconnectAttempts), 30000);
  connectionState.reconnectAttempts++;
  logConnectionDebug('reconnect-scheduled', {
    attempt: connectionState.reconnectAttempts,
    delayMs: delay,
    maxAttempts: RECONNECT_MAX_ATTEMPTS,
  });

  if (connectionState.reconnectAttempts <= 3 || connectionState.reconnectAttempts % 3 === 0) {
    showToast(`正在重连 (${connectionState.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS})…`);
  }

  connectionState.reconnectTimer = setTimeout(() => {
    connectionState.reconnectTimer = null;
    logConnectionDebug('reconnect-attempt', { attempt: connectionState.reconnectAttempts });
    connect();
  }, delay);
}

export function connect(): void {
  if (
    connectionState.ws &&
    (connectionState.ws.readyState === WebSocket.CONNECTING ||
      connectionState.ws.readyState === WebSocket.OPEN)
  ) return;

  connectionId += 1;
  lastMessageType = null;
  logConnectionDebug('connect-start', {
    connectionId,
    reconnectAttempt: connectionState.reconnectAttempts,
    hadSocket: !!connectionState.ws,
    sessionId: stateSessionState.activeSessionLoad?.sessionId ?? stateSessionState.currentSessionId,
    loadRequestId: stateSessionState.activeSessionLoad?.loadRequestId ?? null,
    chainRequestId: stateSessionState.activeSessionLoad?.chainRequestId ?? null,
  });
  connectStartedAt = Date.now();
  const socket = new WebSocket(WS_URL);
  connectionState.ws = socket;

  socket.onopen = () => {
    // 旧 socket 的迟到回调必须忽略，否则会和 forceReconnect 之后的新连接抢状态。
    if (connectionState.ws !== socket) return;
    recordWsConnection('open', connectionId);
    lastMessageAt = Date.now();
    // 任何服务端消息都说明这条连接是活的（包括 pong / heartbeat / 业务事件）。
    pendingProbes = 0;
    startLivenessWatch();
    const wasReconnecting = document.body.classList.contains('ws-reconnecting');
    logConnectionDebug('open', {
      connectionId,
      wasReconnecting,
      reconnectAttempt: connectionState.reconnectAttempts,
      durationMs: Date.now() - connectStartedAt,
      loadRequestId: stateSessionState.activeSessionLoad?.loadRequestId ?? null,
      chainRequestId: stateSessionState.activeSessionLoad?.chainRequestId ?? null,
    });
    connectionState.reconnectAttempts = 0;
    if (wasReconnecting) {
      document.body.classList.remove('ws-reconnecting');
      showToast('连接已恢复');
    }
    if (connectionState.authToken) {
      authStartedAt = Date.now();
      logConnectionDebug('auth-send', { method: 'token' });
      send({ type: 'auth', token: connectionState.authToken });
    } else {
      const pending = _getPendingAuthPassword?.() ?? null;
      if (pending !== null) {
        authStartedAt = Date.now();
        logConnectionDebug('auth-send', { method: 'password' });
        send({ type: 'auth', password: pending });
      }
    }
  };

  socket.onmessage = (e) => {
    if (connectionState.ws !== socket) return;
    lastMessageAt = Date.now();
    pendingProbes = 0;
    let msg: unknown;
    try { msg = JSON.parse(e.data); } catch { return; }
    recordWsFrame('receive', msg);
    // 用 WeakMap 替代消息对象上的魔法属性；只采样权威快照，不给高频消息增加编码成本。
    captureSessionInfoFrameBytes(msg, e.data);
    const typedMessage = msg as { type?: string; sessionId?: string; text?: string };
    // 第一轮发送前先用认证往返校时，随后由探针持续校准。
    if (typedMessage.type === 'auth_result' && authStartedAt > 0) {
      syncReplyClock(authStartedAt, (msg as { serverTime?: unknown }).serverTime);
    }
    if (typedMessage.type === 'pong') {
      const probe = msg as { ts?: unknown; serverTime?: unknown };
      syncReplyClock(probe.ts, probe.serverTime);
    }
    lastMessageType = typedMessage.type ?? null;
    if (typedMessage.type === 'session_info') {
      const sessionInfo = msg as { messages?: Array<{ role?: string; clientMessageId?: string; timestamp?: string; content?: string }>; updated?: string; isRunning?: boolean; historyTotal?: number; historyBuffered?: number };
      const messages = Array.isArray(sessionInfo.messages) ? sessionInfo.messages : [];
      logCodexSteeringDebug('client:session-info-received-raw', {
        sessionId: typedMessage.sessionId || null,
        updated: sessionInfo.updated || null,
        isRunning: !!sessionInfo.isRunning,
        messageCount: messages.length,
        userMessageCount: messages.filter((message) => message?.role === 'user').length,
        historyTotal: Number.isFinite(sessionInfo.historyTotal) ? sessionInfo.historyTotal : null,
        historyBuffered: Number.isFinite(sessionInfo.historyBuffered) ? sessionInfo.historyBuffered : null,
        messageIdentities: messages.slice(-6).map((message) => ({
          role: message?.role || null,
          identity: message?.clientMessageId || message?.timestamp || null,
          contentLength: String(message?.content || '').length,
        })),
      });
    }
    if (typedMessage.type === 'codex_turn_boundary' || typedMessage.type === 'text_delta') {
      logCodexBubbleDebug('message-received', {
        type: typedMessage.type,
        sessionId: typedMessage.sessionId || null,
        textLength: typeof typedMessage.text === 'string' ? typedMessage.text.length : 0,
      });
    }
    _handleMessage?.(msg);
  };

  socket.onclose = event => {
    if (connectionState.ws !== socket) return;
    emitWsEvent('connection_disconnected', null);
    try { _onDisconnected?.(); } catch { /* 诊断取消失败不能阻止关闭收尾。 */ }
    recordWsConnection('close', connectionId);
    logConnectionDebug('close', { reconnectAttempt: connectionState.reconnectAttempts,
      code: event?.code ?? null, wasClean: event?.wasClean ?? null });
    // 缓存已可读的 WS 等待保留恢复提示；无正文的冷加载必须释放旧归属，允许恢复入口重发。
    const activeLoad = stateSessionState.activeSessionLoad;
    const hasVisibleSession = activeLoad?.sessionId === stateSessionState.currentSessionId && !activeLoad?.blocking;
    const downloading = activeLoad && getActiveHttpSessionDownload(activeLoad.sessionId, connectionState.authToken);
    if (!downloading && !hasVisibleSession) _clearSessionLoading?.();
    scheduleReconnect();
  };

  socket.onerror = () => {
    if (connectionState.ws !== socket) return;
    recordWsConnection('error', connectionId);
    logConnectionDebug('error', { reconnectAttempt: connectionState.reconnectAttempts });
    if (connectionState.reconnectAttempts === 0) {
      document.body.classList.add('ws-reconnecting');
    }
  };
}

/** 与连接打开和关闭日志使用同一页面本地编号。 */
export function getWsConnectionId(): number {
  return connectionId;
}

export function getAuthStartedAt(): number {
  // 供消息处理层计算认证响应耗时，避免跨模块共享可变状态。
  return authStartedAt;
}

export function waitForSocketOpen(timeoutMs = 8000): Promise<void> {
  const existing = connectionState.ws;
  if (existing?.readyState === WebSocket.OPEN) return Promise.resolve();

  connect();

  return new Promise((resolve, reject) => {
    const ws = connectionState.ws;
    if (!ws) {
      reject(new Error('无法建立连接'));
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      resolve();
      return;
    }

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      cleanup();
      reject(new Error('连接超时，请稍后重试'));
    }, timeoutMs);

    function cleanup(): void {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      ws.removeEventListener('open', handleOpen);
      ws.removeEventListener('close', handleClose);
      ws.removeEventListener('error', handleError);
    }

    function handleOpen(): void {
      cleanup();
      resolve();
    }

    function handleClose(): void {
      cleanup();
      reject(new Error('连接已断开，正在重连'));
    }

    function handleError(): void {
      cleanup();
      reject(new Error('连接失败，请稍后重试'));
    }

    ws.addEventListener('open', handleOpen, { once: true });
    ws.addEventListener('close', handleClose, { once: true });
    ws.addEventListener('error', handleError, { once: true });
  });
}
