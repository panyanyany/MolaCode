// 进程终止策略的唯一来源：控制面 abort 与运行时看门狗共用同一套 SIGTERM → SIGKILL 升级逻辑。
// 错误示范：不要在各调用点各写一份 kill 序列——升级条件不一致时，惰性进程会永远等不到 SIGKILL。

export type ProcessStopTarget = {
  proc?: { kill?: (signal: string) => void; exitCode?: number | null } | null;
  pid?: number | null;
  // 允许直接传 runtime entry（字段更多的对象）；索引签名同时关闭弱类型检查。
  [key: string]: unknown;
};

export type ProcessStopLogFn = (level: string, event: string, payload?: Record<string, unknown>) => void;

export type ProcessStopOptions = {
  sessionId?: string | null;
  /** 终止原因，写进日志便于回溯是「用户停止」还是「看门狗终止」。 */
  reason: string;
  graceMs?: number;
  isProcessRunning?: ((pid: number) => boolean) | null;
  plog?: ProcessStopLogFn | null;
  /** 日志事件前缀：控制面用 process_abort，看门狗用各自的语义名。 */
  logEventPrefix?: string;
  /**
   * SIGKILL 前的归属确认：返回 false 表示该 entry 已不是当前被跟踪的实例（进程表里换了新一轮）。
   * 此时不再补发信号——旧 entry 的 pid 可能已被系统复用，杀它等于杀掉无关进程。
   */
  isStillCurrent?: (() => boolean) | null;
};

/** 存活判断：优先用注入的探测函数；无法判断时按「可能还活着」处理，宁可多打一次信号。 */
function isStillAlive(target: ProcessStopTarget, isProcessRunning?: ((pid: number) => boolean) | null): boolean {
  const pid = Number(target?.pid || 0);
  if (pid && typeof isProcessRunning === 'function') {
    try {
      return !!isProcessRunning(pid);
    } catch {
      return true;
    }
  }
  if (target?.proc) return target.proc.exitCode === null;
  // 只有 pid 没有 proc，也没有探测函数：不能判断，按存活处理（对已退出进程发信号无害）。
  return true;
}

/** 发送 SIGTERM，并在 graceMs 后按需升级 SIGKILL。 */
export function requestProcessStop(target: ProcessStopTarget, options: ProcessStopOptions): void {
  if (typeof target.stopOpenCode === 'function') {
    void (target.stopOpenCode as () => Promise<void>)().catch(error => {
      options.plog?.('ERROR', 'opencode_process_stop_failed', {
        sessionId: options.sessionId, reason: options.reason,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : null,
      });
    });
    return;
  }
  const {
    sessionId = null,
    reason,
    graceMs = 1200,
    isProcessRunning = null,
    plog = null,
    logEventPrefix = 'process_stop',
    isStillCurrent = null,
  } = options || ({} as ProcessStopOptions);

  const log = (level: string, event: string, payload: Record<string, unknown> = {}) => {
    if (typeof plog !== 'function') return;
    plog(level, `${logEventPrefix}_${event}`, {
      sessionId,
      reason,
      pid: target?.pid || null,
      hasProc: !!target?.proc,
      ...payload,
    });
  };

  const sendSignal = (signal: 'SIGTERM' | 'SIGKILL'): boolean => {
    try {
      if (typeof target?.proc?.kill === 'function') {
        target.proc.kill(signal);
        return true;
      }
      const pid = Number(target?.pid || 0);
      if (!pid) return false;
      process.kill(pid, signal);
      return true;
    } catch (error) {
      // ESRCH 表示进程已经不存在，对「停止」而言等同于成功；其它错误（如 EPERM）继续上抛给调用方记录。
      if ((error as { code?: string } | null)?.code === 'ESRCH') return false;
      throw error;
    }
  };

  log('INFO', 'sigterm_send');
  sendSignal('SIGTERM');

  const timer = setTimeout(() => {
    if (!isStillAlive(target, isProcessRunning)) {
      log('INFO', 'postcheck_not_alive');
      return;
    }
    // 存活但已不是当前实例：说明这一轮已被后续运行取代，只记录不补发信号。
    if (typeof isStillCurrent === 'function' && !isStillCurrent()) {
      log('INFO', 'postcheck_not_tracked');
      return;
    }
    try {
      const sent = sendSignal('SIGKILL');
      // 已经消失（ESRCH）时不谎报「已发信号」，否则排障时会以为杀掉了一个还活着的进程。
      log(sent ? 'WARN' : 'INFO', sent ? 'sigkill_send' : 'postcheck_already_gone');
    } catch (error) {
      log('ERROR', 'sigkill_failed', {
        message: error instanceof Error ? error.message : String(error || 'unknown error'),
      });
    }
  }, graceMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
}
