/** 请求归属独立于 HTTP 完成：成功后仍可能等待 focus 确认。 */
const requests = new Map<string, SnapshotRequest>();
export const snapshotEtags = new Map<string, string>();

export interface SnapshotRequest {
  controller: AbortController;
  timeoutReason: Error;
  isCurrent(): boolean;
  isLive(): boolean;
  clearDeadline(): void;
  headersReceived(): void;
  progress(): void;
  timeoutKind: 'headers' | 'body_idle' | 'total';
  finish(): void;
  cancel(reason: Error, notifyCancellation?: boolean): void;
}

/** 新权威请求可以替换预取；预取调用方先检查是否已有请求。 */
export function beginSnapshotRequest(sessionId: string, timeoutMs: number, onCancelled?: () => void,
  budget?: { bodyIdleMs: number; totalMs: number }): SnapshotRequest {
  cancelSnapshotRequest(sessionId);
  const controller = new AbortController();
  const timeoutReason = new Error('timeout');
  const expire = (kind: SnapshotRequest['timeoutKind']) => {
    if (controller.signal.aborted) return;
    request.timeoutKind = kind;
    controller.abort(timeoutReason);
  };
  let timer = setTimeout(() => expire('headers'), timeoutMs);
  const totalTimer = budget ? setTimeout(() => expire('total'), budget.totalMs) : undefined;
  const clearDeadline = () => { clearTimeout(timer); clearTimeout(totalTimer); };
  const progress = () => {
    if (!budget || !request.isLive()) return;
    clearTimeout(timer);
    timer = setTimeout(() => expire('body_idle'), budget.bodyIdleMs);
  };
  const request: SnapshotRequest = {
    controller, timeoutReason,
    isCurrent: () => requests.get(sessionId) === request,
    isLive: () => request.isCurrent() && !controller.signal.aborted,
    timeoutKind: 'headers',
    clearDeadline,
    headersReceived: progress,
    progress,
    finish() {
      clearDeadline();
      if (request.isCurrent()) requests.delete(sessionId);
    },
    cancel(reason, notifyCancellation = false) {
      request.finish(); controller.abort(reason);
      // 外部撤销才通知加载 UI；协议错误和 WS 恢复仍需保留原请求身份完成自己的收尾。
      if (notifyCancellation) onCancelled?.();
    },
  };
  requests.set(sessionId, request);
  return request;
}

export function hasSnapshotRequest(sessionId: string): boolean { return requests.has(sessionId); }

/** 取消必须同时终止传输与后续回写，不能只删除 Map。 */
export function cancelSnapshotRequest(sessionId: string): void {
  requests.get(sessionId)?.cancel(new Error('superseded'), true);
}

/** 删除同时撤销请求归属和 validator；迟到传输即使忽略 abort 也无法再提交。 */
export function invalidateSnapshotRequest(sessionId: string): void {
  cancelSnapshotRequest(sessionId);
  snapshotEtags.delete(sessionId);
}

/** 列表确认会话不存在时，也要清理仅在预取、尚未进入内存 LRU 的请求。 */
export function retainSnapshotRequests(knownIds: Set<string>): void {
  for (const id of new Set([...requests.keys(), ...snapshotEtags.keys()])) {
    if (!knownIds.has(id)) invalidateSnapshotRequest(id);
  }
}

/** 错误示范：登出时只 clear Map，忽略 abort 的迟到响应仍可能污染下次登录缓存。 */
export function resetSnapshotRequests(): void {
  for (const request of requests.values()) request.cancel(new Error('auth_reset'), true);
  snapshotEtags.clear();
}
