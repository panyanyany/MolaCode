import { DiagnosticError } from '../src/shared/diagnostic-errors';
import { createHash, randomUUID } from 'node:crypto';
import { DIAGNOSTIC_TIMEOUT_MS, validateDiagnosticParams, validateDiagnosticTarget,
  type DiagnosticTargetMetadata } from '../src/shared/client-diagnostics-protocol';

export type DiagnosticSocket = { wsId: string; isAuthenticated: boolean; authToken?: string;
  readyState?: number; send?: (data: string, callback: (error?: Error) => void) => void };
type Message = Record<string, unknown>;
type Target = { socket: DiagnosticSocket; token: string; metadata: DiagnosticTargetMetadata };
type Call = { callerToken: string; target: Target; method: string; deadline: number;
  finish: (error?: Error, result?: unknown) => void };
type Options = { hasActiveToken: (token: string) => boolean; send: (socket: DiagnosticSocket, message: Message) => void | Promise<void>;
  now?: () => number; timeoutMs?: number; maxInflight?: number };
type CallInput = { targetId?: string; method: string; params?: unknown; requestId?: string };

/** 诊断控制独立于会话事件；仅向选中且仍获认证的连接发送白名单动作。 */
export function createClientDiagnosticsBroker(options: Options) {
  const targets = new Map<string, Target>();
  const pending = new Map<string, Call>();
  const seen = new Map<string, number>();
  const now = options.now ?? Date.now;
  const timeoutMs = Math.min(30_000, Math.max(1, options.timeoutMs ?? DIAGNOSTIC_TIMEOUT_MS));
  let disposed = false;
  const reasonCodes = {
    unauthorized: 'unauthorized', 'invalid target': 'invalid_request', 'target limit': 'busy',
    'ambiguous target': 'ambiguous_target', 'target unavailable': 'target_unavailable',
    'invalid request id': 'invalid_request', 'duplicate request': 'duplicate_request', 'call limit': 'busy',
    cancelled: 'request_expired', timeout: 'request_expired', 'send failed': 'transport_failed',
    'target disconnected': 'target_disconnected', disposed: 'diagnostic_unavailable',
    'invalid result': 'invalid_request', 'result limit': 'size_limit', 'target action failed': 'target_action_failed',
    'upload unavailable': 'not_found',
  } as const;
  const error = (reason: keyof typeof reasonCodes, cause?: unknown) => new DiagnosticError(reasonCodes[reason], `diagnostic ${reason}`, { cause });
  const active = (target: Target) => target.socket.isAuthenticated && target.socket.authToken === target.token
    && options.hasActiveToken(target.token) && targets.get(target.socket.wsId) === target;
  const authorized = (call: Call) => active(call.target) && options.hasActiveToken(call.callerToken);

  /** 结束时清理监听器；断线或超时后绝不自动重发旧请求。 */
  function cancel(requestId: string, reason: keyof typeof reasonCodes, cause?: unknown) {
    const call = pending.get(requestId);
    if (!call) return;
    call.finish(error(reason, cause));
    try { void Promise.resolve(options.send(call.target.socket, { type: 'diagnostic_cancel', version: 1, requestId })).catch(() => undefined); }
    catch { /* 取消通知失败不影响已经完成的本地收尾。 */ }
  }

  function disconnect(socket: DiagnosticSocket) {
    const target = targets.get(socket.wsId);
    if (target?.socket !== socket) return;
    targets.delete(socket.wsId);
    for (const [requestId, call] of pending) if (call.target === target) cancel(requestId, 'target disconnected');
  }

  function register(socket: DiagnosticSocket, metadata: unknown) {
    if (disposed || !socket.isAuthenticated || !socket.authToken || !options.hasActiveToken(socket.authToken)) throw error('unauthorized');
    if (!socket.wsId || socket.wsId.length > 128) throw error('invalid target');
    const validated = validateDiagnosticTarget(metadata);
    const previous = targets.get(socket.wsId);
    if (!previous && targets.size >= 128) throw error('target limit');
    if (previous && previous.socket === socket && previous.token === socket.authToken) {
      previous.metadata = { ...validated, connectedAt: previous.metadata.connectedAt };
    } else {
      if (previous) disconnect(previous.socket);
      targets.set(socket.wsId, { socket, token: socket.authToken, metadata: { ...validated, connectedAt: now() } });
    }
  }

  function list(filter: { sessionId?: string } = {}) {
    for (const target of targets.values()) if (!active(target)) disconnect(target.socket);
    return [...targets.values()].filter((target) => !filter.sessionId || target.metadata.sessionId === filter.sessionId)
      .map((target) => ({ ...target.metadata, targetId: target.socket.wsId }));
  }

  async function call(callerToken: string, input: CallInput, signal?: AbortSignal): Promise<unknown> {
    if (disposed || !options.hasActiveToken(callerToken)) throw error('unauthorized');
    const params = validateDiagnosticParams(input.method, input.params);
    const candidates = list();
    const targetId = input.targetId ?? (candidates.length === 1 ? candidates[0].targetId : undefined);
    if (!targetId) throw error(candidates.length ? 'ambiguous target' : 'target unavailable');
    const target = targets.get(targetId);
    if (!target || !active(target)) throw error('target unavailable');
    const requestId = input.requestId ?? randomUUID();
    if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId)) throw error('invalid request id');
    // 有限墓碑保留近期请求，拒绝重复执行；待决请求永远不能被淘汰。
    for (const [id, expiry] of seen) if (expiry <= now()) seen.delete(id);
    if (seen.has(requestId) || pending.has(requestId)) throw error('duplicate request');
    if (pending.size >= Math.min(128, options.maxInflight ?? 32) || seen.size >= 2048) throw error('call limit');
    if (signal?.aborted) throw error('cancelled');
    seen.set(requestId, now() + 600_000);
    return new Promise((resolve, reject) => {
      const deadline = now() + timeoutMs;
      const abort = () => cancel(requestId, 'cancelled');
      const timer = setTimeout(() => cancel(requestId, 'timeout'), timeoutMs);
      pending.set(requestId, { callerToken, target, method: input.method, deadline,
        finish: (failure, result) => {
          pending.delete(requestId);
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          if (failure) reject(failure); else resolve(result);
        } });
      signal?.addEventListener('abort', abort, { once: true });
      try { void Promise.resolve(options.send(target.socket, { type: 'diagnostic_call', version: 1, requestId, targetId,
        method: input.method, params, deadline })).catch(cause => cancel(requestId, 'send failed', cause)); }
      catch (cause) { cancel(requestId, 'send failed', cause); }
    });
  }

  /** 来源连接和双方令牌都必须仍有效，目标不能用 WS 伪造上传成功。 */
  function handleResult(socket: DiagnosticSocket, message: unknown): boolean {
    if (!message || typeof message !== 'object') return false;
    const msg = message as Message;
    const call = typeof msg.requestId === 'string' ? pending.get(msg.requestId) : undefined;
    if (!call || call.target.socket !== socket) return false;
    if (!authorized(call)) { call.finish(error('unauthorized')); return true; }
    if (now() >= call.deadline) { call.finish(error('timeout')); return true; }
    let encoded: string;
    try { encoded = JSON.stringify(msg); } catch { call.finish(error('invalid result')); return true; }
    if (Buffer.byteLength(encoded) > 65_536) { call.finish(error('result limit')); return true; }
    if (msg.ok !== true) { call.finish(error('target action failed')); return true; }
    if (call.method !== 'recording.export') call.finish(undefined, msg.result);
    return true;
  }

  function authorizeUpload(targetToken: string, requestId: string) {
    const call = pending.get(requestId);
    if (!call || call.method !== 'recording.export') throw error('upload unavailable');
    // 错误令牌不得取消其他设备的合法调用。
    if (targetToken !== call.target.token) throw error('unauthorized');
    if (!authorized(call)) { call.finish(error('unauthorized')); throw error('unauthorized'); }
    if (now() >= call.deadline) { call.finish(error('timeout')); throw error('timeout'); }
    return { owner: createHash('sha256').update(call.callerToken).digest('hex'), requestId, targetId: call.target.socket.wsId };
  }

  function completeUpload(targetToken: string, requestId: string, artifact: unknown) {
    authorizeUpload(targetToken, requestId);
    pending.get(requestId)!.finish(undefined, artifact);
  }

  function dispose() {
    disposed = true;
    for (const requestId of pending.keys()) cancel(requestId, 'disposed');
    targets.clear();
    seen.clear();
  }
  return { register, list, call, handleResult, disconnect, dispose, authorizeUpload, completeUpload };
}
