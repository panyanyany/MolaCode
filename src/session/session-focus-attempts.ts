/** 两条 focus 路径共用有界等待；业务版本判断与 HTTP 收尾仍留在各自调用方。 */
export type FocusAttemptTiming = { attempt: number; maxAttempts: number; attemptMs: number; elapsedMs: number };

type FocusWaitOptions = {
  sessionId: string; loadRequestId: string; timeoutMs: number;
  isCurrent(): boolean;
  /** 连接已断开或正在重连时短路无效的 3 次 focus 空转等待。 */
  canSend?(): boolean;
  wait(input: { sessionId: string; loadRequestId: string; timeoutMs: number }): Promise<unknown>;
  send(message: Record<string, unknown>): void;
  fields?: Record<string, unknown>;
  onTimeout(timing: FocusAttemptTiming, error: unknown): void;
  onAcknowledged?(timing: FocusAttemptTiming): void;
};

type FocusWaitResult = { status: 'acknowledged'; value: unknown } | { status: 'cancelled' } | { status: 'failed' };

/** 监听先于发送；取消或旧 generation 的结果不能确认新连接，发送异常保留原始堆栈。 */
export async function waitForSessionFocus(options: FocusWaitOptions): Promise<FocusWaitResult> {
  const maxAttempts = 3, startedAt = Date.now();
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!options.isCurrent()) return { status: 'cancelled' };
    if (options.canSend && !options.canSend()) return { status: 'failed' };
    const attemptStartedAt = Date.now();
    const timing = (): FocusAttemptTiming => ({ attempt, maxAttempts,
      attemptMs: Date.now() - attemptStartedAt, elapsedMs: Date.now() - startedAt });
    const ack = options.wait({ sessionId: options.sessionId, loadRequestId: options.loadRequestId, timeoutMs: options.timeoutMs });
    try {
      options.send({ type: 'focus_session', ...options.fields, sessionId: options.sessionId,
        loadRequestId: options.loadRequestId, ...(attempt > 1 ? { focusRetry: true, focusAttempt: attempt } : {}) });
    } catch (error) { void ack.catch(() => {}); throw error; }
    let value: unknown;
    try { value = await ack; }
    catch (error) {
      if (!options.isCurrent()) return { status: 'cancelled' };
      options.onTimeout(timing(), error);
      continue;
    }
    if (!options.isCurrent()) return { status: 'cancelled' };
    // 错误示范：将业务确认回调放进 ack 的 catch 范围，会把业务异常误报为超时并重试。
    options.onAcknowledged?.(timing());
    return { status: 'acknowledged', value };
  }
  return { status: 'failed' };
}
