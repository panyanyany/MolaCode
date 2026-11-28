// 会话消息协议：定义长期稳定身份和 assistant 生命周期事件。
// 该模块必须保持无 DOM、无 cache、无 WebSocket 依赖，供 server/client 共用。

export type SessionMessageRole = 'user' | 'assistant' | 'system';

export type SessionMessageStatus = 'streaming' | 'completed' | 'failed';

export type SessionMessageIdentity = {
  messageId: string;
  sessionId: string;
  role: SessionMessageRole;
  status: SessionMessageStatus;
  turnId?: string | null;
  assistantItemId?: string | null;
  replyToClientMessageId?: string | null;
};

export type AssistantStartedEvent = {
  type: 'assistant_started';
  sessionId: string;
  messageId: string;
  assistantItemId: string;
  turnId?: string | null;
  replyToClientMessageId?: string | null;
};

export type AssistantCompletedEvent = {
  type: 'assistant_completed';
  sessionId: string;
  messageId: string;
};

export type AssistantFailedEvent = {
  type: 'assistant_failed';
  sessionId: string;
  messageId: string;
};

export type AssistantLifecycleEvent =
  | AssistantStartedEvent
  | AssistantCompletedEvent
  | AssistantFailedEvent;

const ASSISTANT_LIFECYCLE_TYPES = new Set([
  'assistant_started',
  'assistant_completed',
  'assistant_failed',
]);

// 运行时消息可能来自外部输入；这里只做协议字段收窄，不隐藏非法形状。
export function hasMessageId(value: unknown): value is { messageId: string } {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { messageId?: unknown }).messageId === 'string'
    && (value as { messageId: string }).messageId.trim().length > 0;
}

export function isAssistantLifecycleEvent(value: unknown): value is AssistantLifecycleEvent {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<AssistantLifecycleEvent> & {
    assistantItemId?: unknown;
    messageId?: unknown;
    sessionId?: unknown;
  };
  const hasRequiredIdentity = typeof candidate.sessionId === 'string'
    && candidate.sessionId.trim().length > 0
    && typeof candidate.messageId === 'string'
    && candidate.messageId.trim().length > 0;
  if (!hasRequiredIdentity) return false;

  // started 必须能关联 runtime assistant item；completed/failed 只需 messageId。
  if (candidate.type === 'assistant_started') {
    return typeof candidate.assistantItemId === 'string'
      && candidate.assistantItemId.trim().length > 0;
  }
  return candidate.type === 'assistant_completed'
    || candidate.type === 'assistant_failed';
}
