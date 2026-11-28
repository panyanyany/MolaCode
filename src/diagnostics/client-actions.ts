import { reportDiagnosticFailure, type DiagnosticFailureReporter } from '../shared/diagnostic-errors';
import { validateDiagnosticParams, validateDiagnosticTarget } from '../shared/client-diagnostics-protocol';
import type { SessionRecorder } from './session-recorder';
import { uploadRecording } from './recording-upload';

type Frame = Record<string, unknown>;
export type RecentDiagnosticCall = { requestId: string; method: string; at: number;
  status: 'running' | 'completed' | 'failed' | 'cancelled'; error?: string; stage?: string };
type Running = { controller: AbortController; token: string; epoch: number; row: RecentDiagnosticCall; timer: ReturnType<typeof setTimeout> };
type Options = { recorder: Pick<SessionRecorder, 'getStatus' | 'listSegments' | 'exportSample'>;
  getToken: () => string | null; send: (frame: Frame) => void | boolean; fetch?: typeof fetch; now?: () => number;
  report?: DiagnosticFailureReporter;
  getMetadata?: () => { label?: string; sessionId?: string } };

/** 纯装配的前端动作白名单；模块导入不注册连接，也不执行后端提供的代码。 */
export function createClientActions(options: Options) {
  const now = options.now ?? Date.now, running = new Map<string, Running>(), seen = new Map<string, number>();
  const listeners = new Set<() => void>();
  let recentCalls: RecentDiagnosticCall[] = [], targetId: string | null = null, token: string | null = null;
  let online = false, disposed = false, epoch = 0, error: string | null = null;
  const notify = () => { for (const listener of listeners) { try { listener(); } catch { /* 面板失败不影响会话。 */ } } };
  const send = (frame: Frame) => { try { return options.send(frame) !== false; } catch { return false; } };
  function reply(requestId: string, result: unknown, code?: string) {
    const frame = { type: 'diagnostic_result', version: 1, requestId, ok: !code, ...(code ? { error: { code } } : { result }) };
    if (new TextEncoder().encode(JSON.stringify(frame)).byteLength > 65_536) { send({ type: 'diagnostic_result', version: 1, requestId, ok: false, error: { code: 'result_limit' } }); error = 'result_limit'; return false; }
    return send(frame);
  }
  function finish(id: string, status: RecentDiagnosticCall['status'], reason?: string) {
    const call = running.get(id); if (!call) return;
    clearTimeout(call.timer); running.delete(id);
    call.row.status = status; if (reason) { call.row.error = reason; error = reason; }
    if (status !== 'completed') call.controller.abort();
    notify();
  }
  /** 断线或换身份先结束旧调用，迟到导出不得复活并向新连接回传。 */
  function disconnected() {
    online = false; targetId = null; token = null; epoch++;
    for (const id of running.keys()) finish(id, 'cancelled', 'disconnected');
    notify();
  }
  function register() {
    if (!online || !token || token !== options.getToken()) { error = 'offline'; notify(); return; }
    try {
      const target = validateDiagnosticTarget({ pageId: options.recorder.getStatus().sourceId, ...options.getMetadata?.() });
      if (!send({ type: 'diagnostic_register', version: 1, target })) throw new Error();
    } catch { error = 'registration_failed'; notify(); }
  }
  function connected() {
    disconnected(); if (disposed) return;
    token = options.getToken(); online = !!token; error = online ? null : 'offline'; register(); notify();
  }
  /** 身份、目标、期限和并发均在执行函数之前校验；请求墓碑限制重复动作。 */
  function execute(message: Frame) {
    const id = message.requestId;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(id)) return;
    for (const [key, expiry] of seen) if (expiry <= now()) seen.delete(key);
    const invalid = message.version !== 1 ? 'unsupported_version' : !online || !token || token !== options.getToken() ? 'offline'
      : !targetId || message.targetId !== targetId ? 'invalid_target' : typeof message.deadline !== 'number' || !Number.isFinite(message.deadline) || message.deadline <= now() ? 'expired'
      : running.size >= 4 || seen.size >= 128 ? 'busy' : null;
    // 重复传输不能以同 requestId 的错误回复提前终止原本仍在运行的调用。
    if (seen.has(id)) { error = 'duplicate_request'; notify(); return; }
    if (invalid) { error = invalid; reply(id, null, invalid); notify(); return; }
    let params: ReturnType<typeof validateDiagnosticParams>;
    try { params = validateDiagnosticParams(message.method, message.params); }
    catch { error = 'unsupported_action_or_params'; reply(id, null, error); notify(); return; }
    seen.set(id, now() + 600_000);
    const row: RecentDiagnosticCall = { requestId: id, method: String(message.method), at: now(), status: 'running' };
    recentCalls = [row, ...recentCalls].slice(0, 20);
    const controller = new AbortController(), callEpoch = epoch, callToken = token ?? '', deadline = Math.min(Number(message.deadline), now() + 30_000);
    const timer = setTimeout(() => { if (running.get(id) === call) { if (online && token === options.getToken()) reply(id, null, 'expired'); finish(id, 'failed', 'expired'); } }, deadline - now());
    const call: Running = { controller, token: callToken, epoch: callEpoch, row, timer };
    running.set(id, call); notify();
    const live = () => running.get(id) === call && online && !disposed && epoch === callEpoch && options.getToken() === callToken && !controller.signal.aborted && now() < deadline;
    void (async () => {
      row.stage = 'recording_status';
      if (message.method !== 'recording.getStatus' && !options.recorder.getStatus().recording) throw new Error('recording_unavailable');
      let result: unknown;
      if (message.method === 'recording.getStatus') result = options.recorder.getStatus();
      else if (message.method === 'recording.listSegments') { row.stage = 'recording_list'; result = await options.recorder.listSegments(params); }
      else {
        row.stage = 'recording_export';
        const sample = await options.recorder.exportSample(params);
        if (!live()) return;
        row.stage = 'recording_upload';
        result = await uploadRecording({ requestId: id, sample, token: callToken, signal: controller.signal, fetch: options.fetch });
      }
      if (!live()) { if (running.get(id) === call) finish(id, 'cancelled', 'identity_changed'); return; }
      if (!reply(id, result)) { finish(id, 'failed', error === 'result_limit' ? error : 'send_failed'); return; }
      finish(id, 'completed');
    })().catch(cause => { if (live()) {
        const code = `${row.stage}_failed`;
        reportDiagnosticFailure({ code, stage: row.stage ?? 'recording_action', requestId: id }, cause, options.report);
        reply(id, null, code); finish(id, 'failed', code); }
      else if (running.get(id) === call) finish(id, 'cancelled', 'identity_changed'); });
  }
  function handleMessage(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const message = value as Frame;
    if (typeof message.type !== 'string' || !message.type.startsWith('diagnostic_')) return false;
    if (disposed) return true;
    if (message.type === 'diagnostic_call') execute(message);
    else if (message.type === 'diagnostic_registered' && message.version === 1 && online && token === options.getToken()
      && typeof message.targetId === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(message.targetId)) { targetId = message.targetId; error = null; notify(); }
    else if (message.type === 'diagnostic_cancel' && message.version === 1 && typeof message.requestId === 'string') finish(message.requestId, 'cancelled', 'cancelled');
    else if (message.type === 'diagnostic_error') { error = 'server_diagnostic_error'; notify(); }
    return true;
  }
  return { connected, register, handleMessage, disconnected,
    getState: () => ({ connected: online, targetId, error, recentCalls: recentCalls.map(row => ({ ...row })) }),
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispose() { disconnected(); disposed = true; seen.clear(); listeners.clear(); },
  };
}
