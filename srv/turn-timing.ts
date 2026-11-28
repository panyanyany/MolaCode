// 本轮开始时间投影：assistant 消息只带 firstResponseAt / lastAppendedAt，表达的是「输出阶段」；
// 用户真正等待的时长要用「用户发出这一轮的時刻 → 首响」。这里把 entry.startedAtMs 投影成 ISO 字段供前端计算。

// 允许直接传 runtime entry（字段更多的对象）；索引签名同时关闭弱类型检查。
export function turnStartedAtIso(
  entry: ({ startedAtMs?: unknown } & Record<string, unknown>) | null | undefined,
): string | null {
  const startedAtMs = Number(entry?.startedAtMs || 0);
  if (!startedAtMs || !Number.isFinite(startedAtMs)) return null;
  return new Date(startedAtMs).toISOString();
}

/**
 * 恢复运行中的会话时，`buildStreamingEntry` 会用 `Date.now()` 当起点，等于把「本轮开始」重置成重启时刻。
 * 真实起点应该是会话里最后一条 user 消息的时间——那一轮就是当前正在跑的 turn。
 */
export function resolveRecoveredTurnStartedAtMs(
  session: { messages?: unknown } | null | undefined,
): number | null {
  const messages = Array.isArray((session as { messages?: unknown } | null | undefined)?.messages)
    ? (session as { messages: unknown[] }).messages
    : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object') continue;
    if ((message as { role?: unknown }).role !== 'user') continue;
    const parsed = Date.parse(String((message as { timestamp?: unknown }).timestamp || ''));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
