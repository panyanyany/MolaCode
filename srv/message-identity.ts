import { randomUUID } from 'node:crypto';

const MESSAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// messageId 必须由服务端生成；不要用前端时间戳、数组下标或内容 hash 替代。
export function createMessageId(): string {
  return randomUUID();
}

// 非法身份立即失败，避免后续把不同 runtime assistant 合并到同一个气泡。
export function assertMessageId(value: unknown): string {
  if (typeof value !== 'string' || !MESSAGE_ID_PATTERN.test(value)) {
    const error = new Error(`invalid messageId: ${String(value)}`);
    Error.captureStackTrace?.(error, assertMessageId);
    throw error;
  }
  return value;
}
