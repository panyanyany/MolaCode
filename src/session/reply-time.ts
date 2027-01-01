/** 使用心跳往返中点校正本机时差，忽略后台挂起或网络拥塞的样本。 */
let offsetMs = 0;
export function syncReplyClock(sent: unknown, server: unknown, received = Date.now()): void {
  if (typeof sent !== 'number' || typeof server !== 'number' || !Number.isFinite(sent + server)) return;
  const rtt = received - sent;
  if (rtt >= 0 && rtt <= 2000) offsetMs = server - (sent + rtt / 2);
}

export function replyNow(): number {
  return Date.now() + offsetMs;
}

/** 让本地生成的回合起点、首响、增量与校准后的当前读数使用同一时基。 */
export function replyIso(): string {
  return new Date(replyNow()).toISOString();
}
