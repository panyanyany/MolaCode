/** 当前会话加载期间暂停后续低优先级批次；已在传输的小批次允许自然结束。 */
let foregroundRequest: string | null = null;
const listeners = new Set<() => void>();

export function setSessionNetworkForeground(requestId: string | null): void {
  foregroundRequest = requestId;
  for (const listener of listeners) listener();
}

/** 事件驱动等待，取消时释放订阅；不通过轮询制造额外定时器。 */
export async function waitForSessionNetworkIdle(signal: AbortSignal): Promise<void> {
  // 列表处理会在同一任务稍后启动当前会话，先让该前台意图完成登记。
  await Promise.resolve();
  signal.throwIfAborted();
  if (!foregroundRequest) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => { listeners.delete(changed); signal.removeEventListener('abort', aborted); };
    const changed = () => { if (!foregroundRequest) { cleanup(); resolve(); } };
    const aborted = () => { cleanup(); reject(signal.reason); };
    listeners.add(changed); signal.addEventListener('abort', aborted, { once: true });
  });
  // 同一任务内可能刚结束旧加载又开始新加载，恢复执行前再次确认优先级。
  if (foregroundRequest) await waitForSessionNetworkIdle(signal);
}
