export const CODEX_ACTIVITY_MARKER = 'codex-active.json';
const CODEX_INTERRUPTED_NOTICE = 'Webcoding 服务在本次 Codex 任务完成前重启，原任务已中断。';

type InterruptedMessage = {
  role?: unknown;
  retryAction?: { type?: unknown } | null;
  meta?: { codexInterrupted?: boolean; codexInterruptedClientMessageId?: string; codexInterruptedStartedAt?: string } | null;
};

/** 新旧通知共用结构化身份；正文可以独立调整。 */
export function isCodexInterruptedMessage(message: InterruptedMessage | null | undefined): boolean {
  return message?.role === 'system' && (message.meta?.codexInterrupted === true
    || Boolean(message.meta?.codexInterruptedClientMessageId || message.meta?.codexInterruptedStartedAt)
    || message.retryAction?.type === 'codex_interrupted_retry');
}

export function buildCodexActivityMarker(sessionId: string, startedAt: string, clientMessageId = ''): string {
  return JSON.stringify({ sessionId, startedAt, clientMessageId });
}

/** 保留重启中断提示和去重身份。 */
export function buildCodexInterruptedMessage(
  timestamp: string,
  clientMessageId = '',
  startedAt = '',
) {
  return {
    role: 'system',
    content: CODEX_INTERRUPTED_NOTICE,
    timestamp,
    meta: {
      codexInterrupted: true,
      ...(clientMessageId ? { codexInterruptedClientMessageId: clientMessageId } : {}),
      ...(startedAt ? { codexInterruptedStartedAt: startedAt } : {}),
    },
  };
}
