/** 大消息传输只延迟工具详情；对话文字、工具顺序和稳定身份仍是权威事实。 */
export interface ToolDetailRef {
  sessionId: string;
  messageId: string;
  revision: string;
}

/** 详情引用来自网络或持久缓存，使用前验证，禁止拼接任意外部 URL。 */
export function isToolDetailRef(value: unknown): value is ToolDetailRef {
  const ref = value as ToolDetailRef | null;
  return !!ref && typeof ref.sessionId === 'string' && /^[\w-]{1,256}$/.test(ref.sessionId)
    && typeof ref.messageId === 'string' && ref.messageId.length > 0 && ref.messageId.length <= 512
    && typeof ref.revision === 'string' && /^[a-f0-9]{64}$/.test(ref.revision);
}
