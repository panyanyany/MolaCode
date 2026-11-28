/** 诊断对外错误码由应用层定义；内部文案与堆栈不得决定 HTTP 状态。 */
export const DIAGNOSTIC_ERROR_STATUS = {
  unauthorized: 401, request_expired: 408, not_found: 404, ambiguous_target: 409,
  duplicate_request: 409, busy: 429, size_limit: 413, invalid_request: 400,
  target_action_failed: 502, target_disconnected: 503, target_unavailable: 404,
  transport_failed: 502, diagnostic_unavailable: 503, diagnostic_failed: 500,
} as const;
export type DiagnosticErrorCode = keyof typeof DIAGNOSTIC_ERROR_STATUS;

export class DiagnosticError extends Error {
  readonly cause?: unknown;
  constructor(readonly code: DiagnosticErrorCode, message: string = code, options?: { cause?: unknown }) {
    super(message);
    this.cause = options?.cause;
    this.name = 'DiagnosticError';
  }
  get status(): number { return DIAGNOSTIC_ERROR_STATUS[this.code]; }
}

export type DiagnosticFailureContext = { code: string; stage: string; requestId?: string };
export type DiagnosticFailureReporter = (context: DiagnosticFailureContext, error: unknown) => void;

/** 保留原始异常供内部处理；输出仅包含调用帧和系统错误码，排除可能含正文的异常消息。 */
export function describeDiagnosticFailure(error: unknown, secrets: string[] = []) {
  const causes: { name: string; systemCode?: string; stack: string[] }[] = [];
  const seen = new Set<unknown>();
  while (error instanceof Error && causes.length < 4 && !seen.has(error)) {
    seen.add(error);
    const systemCode = (error as Error & { code?: unknown }).code;
    const stack = (error.stack ?? '').split('\n').filter(line => /^\s+at /.test(line)).slice(0, 20)
      .map(line => secrets.reduce((text, secret) => secret ? text.split(secret).join('[redacted]') : text, line));
    causes.push({ name: /^[A-Za-z]{1,64}$/.test(error.name) ? error.name : 'Error',
      ...(typeof systemCode === 'string' && /^E[A-Z0-9_]{1,32}$/.test(systemCode) ? { systemCode } : {}), stack });
    error = (error as Error & { cause?: unknown }).cause;
  }
  return { causes };
}

/** 日志接收器失效也不能截断错误响应；默认输出经过隐私裁剪的原因链。 */
export function reportDiagnosticFailure(context: DiagnosticFailureContext, error: unknown, reporter?: DiagnosticFailureReporter): void {
  if (reporter) {
    try { reporter(context, error); return; }
    catch (reporterError) { console.error('diagnostic_reporter_failed', describeDiagnosticFailure(reporterError)); }
  }
  console.error('diagnostic_failure', context, describeDiagnosticFailure(error));
}
