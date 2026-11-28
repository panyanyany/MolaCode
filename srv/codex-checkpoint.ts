import { projectTurnModel } from './turn-model';
// @ts-nocheck

// Codex 流式回复的临时历史消息使用独立标记，便于重启恢复和最终结果收敛。
import { turnStartedAtIso } from './turn-timing';

export function isCodexStreamingCheckpoint(message) {
  return !!String(message?.meta?.streamingCheckpointId || '').trim();
}

// 从会话历史中删除指定运行条目的旧 checkpoint，避免节流保存产生重复消息。
export function removeCodexStreamingCheckpoint(messages, checkpointId) {
  const id = String(checkpointId || '').trim();
  if (!id || !Array.isArray(messages)) return Array.isArray(messages) ? messages : [];
  return messages.filter((message) => message?.meta?.streamingCheckpointId !== id);
}

// 生成可直接写入 session.messages 的 checkpoint 消息。
export function buildCodexStreamingCheckpoint(entry, checkpointId, timestamp = new Date().toISOString()) {
  return {
    // streaming checkpoint 必须复用 runtime entry 的稳定身份，避免客户端再次写入旧气泡。
    messageId: entry?.assistantMessageId || null,
    assistantItemId: entry?.assistantItemId || null,
    turnId: entry?.codexTurnId || null,
    status: 'streaming',
    role: 'assistant',
    content: String(entry?.fullText || ''),
    toolCalls: Array.isArray(entry?.toolCalls) ? entry.toolCalls : [],
    segments: Array.isArray(entry?.segments) ? entry.segments : [],
    ...projectTurnModel(entry),
    timestamp: entry?.firstResponseAt || entry?.lastAppendedAt || timestamp,
    firstResponseAt: entry?.firstResponseAt || null,
    lastAppendedAt: entry?.lastAppendedAt || null,
    turnStartedAt: turnStartedAtIso(entry),
    meta: {
      streamingCheckpointId: checkpointId,
      ...(entry?.clientMessageId ? { clientMessageId: entry.clientMessageId } : {}),
    },
  };
}

// 未完成回复只用于 UI 恢复，续接模型历史时排除。
export function filterCodexStreamingCheckpointsForRetry(messages) {
  return (Array.isArray(messages) ? messages : []).filter((message) => !isCodexStreamingCheckpoint(message));
}
