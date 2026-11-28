import { DiagnosticError, reportDiagnosticFailure, type DiagnosticFailureReporter } from '../src/shared/diagnostic-errors';
import { z } from 'zod';
import { createClientDiagnosticsBroker, type DiagnosticSocket } from './client-diagnostics-broker';
import { createDiagnosticArtifactStore } from './diagnostic-artifact-store';
import { createClientDiagnosticsHttp } from './client-diagnostics-http';
import type { WriteHeadWithSecurity } from './http-api-utils';
import { sendDiagnosticFrame } from './diagnostic-transport';

type Options = { directory: string; hasActiveToken: (token: string) => boolean;
  wsSend?: (socket: DiagnosticSocket, frame: Record<string, unknown>) => void | Promise<void>;
  writeHeadWithSecurity: WriteHeadWithSecurity; report?: DiagnosticFailureReporter };
const registration = z.object({ type: z.literal('diagnostic_register'), version: z.literal(1), target: z.unknown() }).strict();

/** 生产入口与隔离浏览器共用单一装配；不接触会话权威事件或 Agent 运行。 */
export function createClientDiagnosticsRuntime(options: Options) {
  const send = options.wsSend ?? sendDiagnosticFrame;
  const broker = createClientDiagnosticsBroker({ hasActiveToken: options.hasActiveToken, send });
  const store = createDiagnosticArtifactStore({ directory: options.directory });
  const api = createClientDiagnosticsHttp({ broker, store, hasActiveToken: options.hasActiveToken, writeHeadWithSecurity: options.writeHeadWithSecurity, report: options.report });
  let disposed = false, cleaning = false;
  /** 启动和定期维护都报告阶段、稳定错误码及私有原因链，不泄露样本内容或认证值。 */
  async function cleanup() {
    if (disposed || cleaning) return;
    cleaning = true;
    try { await store.cleanup(); } catch (error) { reportDiagnosticFailure({ code: 'artifact_cleanup_failed', stage: 'artifact_cleanup' }, error, options.report); }
    finally { cleaning = false; }
  }
  void cleanup();
  const cleanupTimer = setInterval(() => { void cleanup(); }, 15 * 60 * 1000);
  cleanupTimer.unref();

  /** 仅识别专用信封，注册动作和回复绝不从普通聊天文本中提取。 */
  function handleDiagnosticMessage(socket: DiagnosticSocket, value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const message = value as Record<string, unknown>;
    if (typeof message.type !== 'string' || !message.type.startsWith('diagnostic_')) return false;
    const reply = (frame: Record<string, unknown>) => {
      const failed = (cause: unknown) => {
        broker.disconnect(socket);
        reportDiagnosticFailure({ code: 'transport_failed', stage: 'diagnostic_reply_send' }, cause, options.report);
      };
      try { void Promise.resolve(send(socket, frame)).catch(failed); } catch (cause) { failed(cause); }
    };
    const fail = (code: string) => reply({ type: 'diagnostic_error', version: 1, code });
    if (message.type === 'diagnostic_register') {
      try {
        const request = registration.parse(message);
        broker.register(socket, request.target);
      } catch (cause) {
        if (!(cause instanceof z.ZodError) && !(cause instanceof DiagnosticError)) {
          reportDiagnosticFailure({ code: 'diagnostic_failed', stage: 'registration' }, cause, options.report);
          fail('diagnostic_failed');
        } else fail('invalid_registration');
        return true;
      }
      reply({ type: 'diagnostic_registered', version: 1, targetId: socket.wsId });
    } else if (message.type === 'diagnostic_result') {
      if (message.version !== 1 || typeof message.requestId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(message.requestId)) fail('invalid_result');
      else broker.handleResult(socket, message);
    } else fail('unsupported_message');
    return true;
  }
  /** 重认证与关闭连接共用清理，旧令牌即使认证失败也不能保留调用归属。 */
  function handleDiagnosticDisconnect(socket: DiagnosticSocket) { broker.disconnect(socket); }
  function refreshAuthorization() { broker.list(); }
  function dispose() {
    if (disposed) return;
    disposed = true; clearInterval(cleanupTimer); broker.dispose();
  }
  return { handleHttpRequest: api.handle, handleDiagnosticMessage, handleDiagnosticDisconnect, refreshAuthorization, dispose };
}
