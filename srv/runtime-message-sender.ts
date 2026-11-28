type RuntimeEntryLike = Record<string, any>;
type RuntimeMessage = Record<string, any>;

// runtime 模块统一发送 assistant 消息；身份补齐只由 process-runner 注入的 sendRuntimeMessage 负责。
// 兼容旧 entry：此 fallback 仅服务未经过 setupProcessRunner 的历史 entry，Slice B 完成后可删除。
export function sendAgentRuntimeMessage(
  entry: RuntimeEntryLike | null | undefined,
  sessionId: string,
  message: RuntimeMessage,
  fallbackSend: (socket: RuntimeEntryLike | null, enriched: RuntimeMessage) => void,
): void {
  if (typeof entry?.sendRuntimeMessage === 'function') {
    entry.sendRuntimeMessage(message);
    return;
  }
  // 旧 entry 没有 coordinator 分配的身份，不能在 fallback 中伪造；直接透传原始消息。
  fallbackSend(entry?.ws || null, message);
}
