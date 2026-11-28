/** 只记录 session_info 的应用层原始帧大小，避免给高频 delta 消息增加编码成本。 */
const sessionInfoFrameBytes = new WeakMap<object, number>();

export function captureSessionInfoFrameBytes(message: unknown, raw: unknown): void {
  if (!message || typeof message !== 'object') return;
  if ((message as { type?: unknown }).type !== 'session_info') return;
  if (typeof raw !== 'string') return;
  sessionInfoFrameBytes.set(message, new TextEncoder().encode(raw).length);
}

export function getSessionInfoFrameBytes(message: unknown): number | null {
  if (!message || typeof message !== 'object') return null;
  const size = sessionInfoFrameBytes.get(message);
  return typeof size === 'number' && Number.isFinite(size) ? size : null;
}
