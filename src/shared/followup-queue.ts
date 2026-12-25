// 运行中追加与待发送队列的共享协议类型，前后端共用单一真源。

export type QueuePausedReason = 'user_abort' | 'turn_failed' | null;

export type SteerDisposition = 'steered' | 'queued' | 'rejected';

export interface QueuedAttachmentSummary {
  id: string;
  kind?: string;
  filename?: string;
  mime?: string;
  size?: number;
}

export interface QueuedFollowUpSummary {
  clientMessageId: string;
  text: string;
  attachmentCount: number;
  attachments?: QueuedAttachmentSummary[];
  createdAt: string;
}

export interface SessionQueueSnapshot {
  items: QueuedFollowUpSummary[];
  pausedReason: QueuePausedReason;
}

/** 支持运行中实时注入当前回合的 Agent。 */
export function canSteerAgent(agent: string): boolean {
  return ['codex', 'opencode', 'agy'].includes(agent);
}

/** 运行中允许排入待发队列的交互式 Agent（中转沙箱保持原控制流）。 */
export function canQueueWhileRunning(agent: string): boolean {
  return ['codex', 'opencode', 'agy', 'claude', 'genericagent', 'hermes'].includes(agent);
}
