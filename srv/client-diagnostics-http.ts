import { DiagnosticError, reportDiagnosticFailure, type DiagnosticFailureContext, type DiagnosticFailureReporter } from '../src/shared/diagnostic-errors';
import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { createClientDiagnosticsBroker } from './client-diagnostics-broker';
import { createDiagnosticArtifactStore } from './diagnostic-artifact-store';
import { readBearerToken, type WriteHeadWithSecurity } from './http-api-utils';

type Options = { broker: ReturnType<typeof createClientDiagnosticsBroker>; store: ReturnType<typeof createDiagnosticArtifactStore>;
  hasActiveToken: (token: string) => boolean; writeHeadWithSecurity: WriteHeadWithSecurity; report?: DiagnosticFailureReporter };
const id = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const callSchema = z.object({ targetId: id.optional(), method: z.string().max(64), params: z.unknown().optional(), requestId: id.optional() }).strict();
class ApiError extends Error { constructor(readonly status: number, readonly code: string) { super(code); } }

/** 所有异常只映射到稳定错误码，不把凭据、原始请求或异常堆栈送回页面。 */
function classify(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof DiagnosticError) return new ApiError(error.status, error.code);
  if (error instanceof z.ZodError) return new ApiError(400, 'invalid_request');
  return new ApiError(500, 'diagnostic_failed');
}

/** 小型控制正文按上限读取；取消会立即结束等待，超限后不积存剩余正文。 */
async function readCallBody(req: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const buffers: Buffer[] = []; let bytes = 0;
    const cleanup = () => { req.off('data', data); req.off('end', end); req.off('error', fail); signal.removeEventListener('abort', aborted); };
    const fail = (error: unknown) => { cleanup(); req.resume(); reject(error); };
    const aborted = () => fail(new ApiError(408, 'request_expired'));
    const data = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 65_536) fail(new ApiError(413, 'size_limit')); else buffers.push(chunk);
    };
    const end = () => {
      cleanup();
      try { resolve(JSON.parse(Buffer.concat(buffers).toString())); } catch { reject(new ApiError(400, 'invalid_request')); }
    };
    req.on('data', data); req.once('end', end); req.once('error', fail);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
  });
}

/** 专用认证诊断路由；大样本直接流入私有临时存储，不进入会话广播。 */
export function createClientDiagnosticsHttp(options: Options) {
  const { broker, store } = options;
  function send(res: ServerResponse, status: number, payload: unknown, raw = false) {
    if (res.destroyed || res.writableEnded) return;
    options.writeHeadWithSecurity(res, status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(raw ? payload : JSON.stringify(payload));
  }
  async function dispatch(req: IncomingMessage, res: ServerResponse, url: URL, context: DiagnosticFailureContext) {
    const token = readBearerToken(req);
    if (!token || !options.hasActiveToken(token)) throw new ApiError(401, 'unauthorized');
    context.stage = 'routing';
    const controller = new AbortController();
    const abort = () => controller.abort();
    const closed = () => { if (!res.writableEnded) abort(); };
    const timer = setTimeout(abort, 30_000);
    req.on('aborted', abort); res.on('close', closed);
    try {
      const path = url.pathname;
      const upload = path.match(/^\/api\/diagnostics\/uploads\/([a-zA-Z0-9_.:-]{1,128})$/);
      const artifact = path.match(/^\/api\/diagnostics\/artifacts\/([a-f0-9]{32})$/);
      const expected = path === '/api/diagnostics/targets' || artifact ? 'GET'
        : path === '/api/diagnostics/call' ? 'POST' : upload ? 'PUT' : undefined;
      if (!expected) throw new ApiError(404, 'not_found');
      if (req.method !== expected) throw new ApiError(405, 'method_not_allowed');
      if (expected !== 'GET' && !/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] ?? ''))) throw new ApiError(415, 'json_required');
      if (path === '/api/diagnostics/targets') {
        if ([...url.searchParams.keys()].some(key => key !== 'sessionId')) throw new ApiError(400, 'invalid_request');
        const sessionId = url.searchParams.get('sessionId');
        if (sessionId !== null) id.parse(sessionId);
        send(res, 200, { ok: true, targets: broker.list(sessionId ? { sessionId } : {}) });
      } else if (artifact) {
        const owner = createHash('sha256').update(token).digest('hex');
        context.stage = 'artifact_read';
        const stored = await store.read(owner, artifact[1]);
        if (!options.hasActiveToken(token)) throw new ApiError(401, 'unauthorized');
        send(res, 200, stored.body, true);
      } else if (upload) {
        context.stage = 'artifact_upload';
        context.requestId = upload[1];
        const requestId = upload[1], binding = broker.authorizeUpload(token, requestId);
        const isLive = () => {
          try { broker.authorizeUpload(token, requestId); return !controller.signal.aborted; } catch { return false; }
        };
        let saved: Awaited<ReturnType<typeof store.save>>;
        try {
          saved = await store.save(binding.owner, requestId, req.iterator({ destroyOnReturn: false }), { signal: controller.signal, isLive });
        } catch (error) { req.resume(); throw error; }
        try {
          if (!isLive()) throw new ApiError(408, 'request_expired');
          broker.completeUpload(token, requestId, saved);
        } catch (error) { await store.remove(binding.owner, saved.id); throw error; }
        send(res, 200, { ok: true, artifact: saved });
      } else {
        context.stage = 'call_input';
        const input = callSchema.parse(await readCallBody(req, controller.signal));
        if (typeof input.method !== 'string') throw new ApiError(400, 'invalid_request');
        context.stage = 'target_call';
        // 默认 CLI 未指定 ID 时也必须在入口生成，不能让 broker 内部身份脱离 HTTP 故障上下文。
        context.requestId = input.requestId ?? randomUUID();
        const result = await broker.call(token, { ...input, method: input.method, requestId: context.requestId }, controller.signal);
        send(res, 200, { ok: true, result });
      }
    } finally { clearTimeout(timer); req.off('aborted', abort); res.off('close', closed); }
  }
  /** 同步返回归属，异步处理请求；未知诊断路径也不能回落到静态目录。 */
  function handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    if (url.pathname !== '/api/diagnostics' && !url.pathname.startsWith('/api/diagnostics/')) return false;
    const context: DiagnosticFailureContext = { code: 'diagnostic_failed', stage: 'authorization' };
    void dispatch(req, res, url, context).catch(error => {
      const failure = classify(error);
      // 错误示范：向页面隐藏堆栈，不等于服务端可以静默丢弃真实异常。
      if (failure.status >= 500) reportDiagnosticFailure({ ...context, code: failure.code }, error, options.report);
      send(res, failure.status, { ok: false, error: { code: failure.code } });
    });
    return true;
  }
  return { handle };
}
