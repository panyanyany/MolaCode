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

const TOOL_SUBTITLE_MAX_LENGTH = 120;

/** 折叠多行空白并截断超长文本，保证前后端工具单行摘要口径一致。 */
export function formatToolSubtitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  return compact.length > TOOL_SUBTITLE_MAX_LENGTH
    ? `${compact.slice(0, TOOL_SUBTITLE_MAX_LENGTH - 3)}…`
    : compact;
}

/** 从工具输入对象中提取单行紧凑摘要，由前端内联渲染与服务端详情卸载共用。 */
export function extractToolInputSubtitle(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  const rec = input as Record<string, unknown>;
  const candidates = [
    rec.command,
    rec.CommandLine,
    rec.file_path,
    rec.filePath,
    rec.Path,
    rec.path,
    rec.pattern,
    rec.query,
    rec.url,
    rec.description,
  ];
  for (const value of candidates) {
    const formatted = formatToolSubtitle(value);
    if (formatted) return formatted;
  }
  return '';
}
