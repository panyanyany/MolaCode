// 本地流式占位 assistant 消息的字段口径。
// status 决定消息 meta 显示「更新 / 等待子代理」，turnStartedAt 决定「等待 Xs」的起点；
// 服务端只在快照 / 广播里带这些字段，本页新起一轮的消息必须由前端自己补上，
// 否则整轮都显示成「完成」，等待子代理的信息也不会出现。

/**
 * 本轮起点 = 会话里最后一条 user 消息的时间，与服务端 `entry.startedAtMs` 的语义一致。
 * 找不到 user 消息时退回 fallbackIso（一般是现在）。
 */
export function resolveTurnStartedAtIso(messages: unknown, fallbackIso: string): string {
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (!message || typeof message !== 'object') continue;
    if ((message as { role?: unknown }).role !== 'user') continue;
    const timestamp = String((message as { timestamp?: unknown }).timestamp || '').trim();
    if (timestamp) return timestamp;
  }
  return fallbackIso;
}

/**
 * 给流式占位消息打上本轮身份。
 * status 只在缺失或已是 streaming 时写入：终态（completed / failed）是服务端的权威结论，
 * 迟到的事件不能把一条已完成的气泡改标成「更新 / 已耗时」。
 * turnStartedAt 只在缺失、或传入值更早时才覆盖——起点只能往前修正，不能被推后（否则等待时长会被算短）。
 */
export function markStreamingAssistantMessage(message: unknown, turnStartedAt: string): void {
  if (!message || typeof message !== 'object') return;
  const target = message as { status?: unknown; turnStartedAt?: unknown };
  const currentStatus = String(target.status || '').trim();
  if (!currentStatus || currentStatus === 'streaming') {
    target.status = 'streaming';
  }
  const next = Date.parse(String(turnStartedAt || ''));
  if (!Number.isFinite(next)) return;
  const current = Date.parse(String(target.turnStartedAt || ''));
  if (!Number.isFinite(current) || next < current) {
    target.turnStartedAt = turnStartedAt;
  }
}
