import { connectionState, sessionState, subscribeAuthToken, subscribeWorkspaceContext } from '../state';
import { createRecordingStorage } from './recording-storage';
import { createSessionRecorder, installSessionRecorder, type SlowRecordingCapture } from './session-recorder';
import { createClientActions } from './client-actions';
import { getSessionDiagnosticsRuntime, setSessionDiagnosticsRuntime } from './session-diagnostics-registry';
export { getSessionDiagnosticsRuntime } from './session-diagnostics-registry';

export type SessionDiagnosticsRuntime = ReturnType<typeof createSessionDiagnosticsRuntime>;

/** 只有真正 reload 才复用来源；新标签页可能克隆 sessionStorage，普通导航必须换身份。 */
function resolveRecordingSourceId(): string {
  const key = 'webcoding-recording-source-id';
  let sourceId: string | undefined;
  try {
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const previous = sessionStorage.getItem(key);
    if (navigation?.type === 'reload' && previous && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(previous)) sourceId = previous;
  } catch { /* 隐私模式禁用存储或没有导航计时项时，使用新的独立来源。 */ }
  sourceId ??= crypto.randomUUID();
  try { sessionStorage.setItem(key, sourceId); } catch { /* 存储不可用只影响刷新恢复，不得影响聊天。 */ }
  return sourceId;
}

/** 应用装配与测试共用生命周期；认证清理始终通过真实 state setter 发生。 */
export function createSessionDiagnosticsRuntime(options: { send: (frame: Record<string, unknown>) => void | boolean;
  getInitialState: () => unknown; sourceId?: string; storageName?: string; fetch?: typeof fetch; onSlowCapture?: (sample: SlowRecordingCapture) => void }) {
  const storage = createRecordingStorage({ name: options.storageName });
  const recorder = createSessionRecorder({ storage, sourceId: options.sourceId ?? resolveRecordingSourceId(), getInitialState: options.getInitialState, onSlowCapture: options.onSlowCapture });
  installSessionRecorder(recorder);
  const actions = createClientActions({ recorder, getToken: () => connectionState.authToken, send: options.send, fetch: options.fetch,
    getMetadata: () => ({ ...(sessionState.currentSessionId ? { sessionId: sessionState.currentSessionId } : {}), label: document.title?.slice(0, 120) ?? '' }) });
  let disposed = false, authenticated = false, generation = 0;
  let identityReady = recorder.setOwnerToken(connectionState.authToken);
  const ready = identityReady;
  const stopAuth = subscribeAuthToken(token => {
    generation++; authenticated = false; actions.disconnected();
    // setOwnerToken 在异步指纹计算前同步失效旧队列与捕获回调。
    identityReady = recorder.setOwnerToken(token);
  });
  const stopContext = subscribeWorkspaceContext(() => { if (authenticated && !disposed) actions.register(); });
  const flush = () => { void recorder.flush().catch(() => undefined); };
  if (typeof window !== 'undefined') window.addEventListener('pagehide', flush);

  /** 业务认证处理完成后才注册；断线期间完成的摘要计算不能重注册旧连接。 */
  async function afterMessage(value: unknown): Promise<void> {
    const message = value as { type?: string; success?: boolean; mustChangePassword?: boolean };
    if (!['auth_result', 'password_changed'].includes(message?.type ?? '')) return;
    if (!message.success) { authenticated = false; actions.disconnected(); return; }
    const current = generation;
    await identityReady;
    if (!disposed && generation === current && connectionState.authToken) {
      // 认证帧不录凭据；仅保留会影响自动恢复会话的安全里程碑。
      recorder.record('checkpoint', { name: 'authenticated', mustChangePassword: !!message.mustChangePassword });
      authenticated = true; actions.connected();
    }
  }
  function disconnected() { generation++; authenticated = false; actions.disconnected(); }
  const runtime = { recorder, actions, ready, readyIdentity: () => identityReady, afterMessage,
    handleMessage: actions.handleMessage, disconnected,
    async dispose() {
      if (disposed) return;
      disposed = true; generation++; stopAuth(); stopContext();
      if (typeof window !== 'undefined') window.removeEventListener?.('pagehide', flush);
      actions.dispose(); await recorder.dispose(); await storage.close();
      if (getSessionDiagnosticsRuntime() === runtime) { setSessionDiagnosticsRuntime(null); installSessionRecorder(null); }
    },
  };
  setSessionDiagnosticsRuntime(runtime);
  return runtime;
}
