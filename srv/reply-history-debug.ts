// Debug-only summarize helpers for reply-history logging.
// These functions are used exclusively for structured log payloads — not business logic.

type PlogFn = (level: string, event: string, payload?: Record<string, unknown>) => void;

export function summarizeReplyHistoryMessage(message: any, index: number): Record<string, unknown> {
  if (!message || typeof message !== 'object') return { index, role: null, invalid: true };
  return {
    index,
    role: message.role || null,
    contentLength: String(message.content || '').length,
    attachmentCount: Array.isArray(message.attachments) ? message.attachments.length : 0,
    segmentCount: Array.isArray(message.segments) ? message.segments.length : 0,
    toolCallCount: Array.isArray(message.toolCalls) ? message.toolCalls.length : 0,
    timestamp: message.timestamp || null,
    clientMessageId: message.clientMessageId || null,
    firstResponseAt: message.firstResponseAt || null,
    lastAppendedAt: message.lastAppendedAt || null,
  };
}

export function summarizeReplyHistoryMessages(messages: any[]): Record<string, unknown> {
  const list = Array.isArray(messages) ? messages : [];
  const assistantMessages = list.filter((message) => message?.role === 'assistant');
  const userMessages = list.filter((message) => message?.role === 'user');
  return {
    messageCount: list.length,
    userCount: userMessages.length,
    assistantCount: assistantMessages.length,
    systemCount: list.filter((message) => message?.role === 'system').length,
    first: list.length ? summarizeReplyHistoryMessage(list[0], 0) : null,
    lastThree: list.slice(-3).map((message, offset) =>
      summarizeReplyHistoryMessage(message, list.length - Math.min(3, list.length) + offset)),
    lastAssistant: assistantMessages.length
      ? summarizeReplyHistoryMessage(
          assistantMessages[assistantMessages.length - 1],
          // assistantMessages elements are references into list, so lastIndexOf finds the correct index
          list.lastIndexOf(assistantMessages[assistantMessages.length - 1]),
        )
      : null,
  };
}

/** 重建日志只需定位选中的输入，不复制文字和附件路径。 */
export function summarizeRetryInput(message: any): Record<string, unknown> | null {
  if (!message || typeof message !== 'object') return null;
  return {
    clientMessageId: message.clientMessageId || null,
    timestamp: message.timestamp || null,
    contentLength: String(message.content || '').length,
    attachmentCount: Array.isArray(message.attachments) ? message.attachments.length : 0,
  };
}

export function summarizeRebuildRequestedPayload(input: {
  sessionId: string;
  agent: string;
  rebuildAnchor: unknown;
  sourceHistory: any[];
  anchoredHistory: any[];
  modelHistory: any[];
  retryInput: any;
}): Record<string, unknown> {
  return {
    sessionId: input.sessionId,
    agent: input.agent,
    rebuildAnchor: input.rebuildAnchor,
    sourceHistory: summarizeReplyHistoryMessages(input.sourceHistory),
    anchoredHistory: summarizeReplyHistoryMessages(input.anchoredHistory),
    modelHistory: summarizeReplyHistoryMessages(input.modelHistory),
    retryInput: summarizeRetryInput(input.retryInput),
  };
}

/** 参数中可能包含完整续接历史，只记录启动方式。 */
export function summarizeRuntimeArgs(args: any[]): Record<string, unknown> {
  const list = Array.isArray(args) ? args.map((arg) => String(arg)) : [];
  return {
    count: list.length,
    hasResumeFlag: list.includes('--resume') || list.includes('resume') || list.includes('--continue'),
    hasStdinMarker: list.includes('-'),
  };
}

export function makeReplyHistoryServerLogger(plog: PlogFn | undefined) {
  return function logReplyHistoryServer(event: string, payload: Record<string, unknown> = {}): void {
    plog?.('INFO', `reply_history_server:${event}`, payload);
  };
}
