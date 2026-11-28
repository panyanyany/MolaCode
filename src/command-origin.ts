// 统一判断消息是否来自工具栏系统指令入口，避免用文本前缀误判普通消息。
export function isSystemCommandPayload(payload: unknown): boolean {
  return !!payload && typeof payload === 'object' && (payload as { command?: unknown }).command === true;
}
