// 前端与服务端共用的 Provider 目录纯规则；禁止在这里引入 Node 或 DOM I/O。

export type ProviderDirectory = {
  nativeProviders?: readonly unknown[];
  /** claude 会话的 Provider 档案名（~/.claude/settings.<id>.json 的 <id>）。 */
  claudeProviders?: readonly unknown[];
  readError?: {
    message?: string;
  } | null;
} | null | undefined;

/** Codex 会话 Provider 的唯一空值语义：null 表示跟随系统当前生效渠道。 */
export function normalizeSessionProvider(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim();
  return normalized || null;
}

/** 只暴露需要展示或校验的 Provider 名称，避免让调用方依赖完整配置投影。 */
export function getNativeProviders(directory: ProviderDirectory): string[] {
  if (!Array.isArray(directory?.nativeProviders)) return [];
  return directory.nativeProviders
    .map((provider) => String(provider).trim())
    .filter(Boolean);
}

/** claude 档案目录；与 codex 的原生 provider 目录相互独立。 */
export function getClaudeProviders(directory: ProviderDirectory): string[] {
  if (!Array.isArray(directory?.claudeProviders)) return [];
  return directory.claudeProviders
    .map((provider) => String(provider).trim())
    .filter(Boolean);
}

/**
 * 会话级 Provider 覆盖的字段名。
 * 历史原因两个 Agent 各用一个字段；「哪个字段属于哪个 Agent」只在这里出现，
 * 避免再出现「改了 provider 忘了 reasoning-effort」那类漏改。
 */
export function sessionProviderOverrideField(agent: unknown): 'codexProviderOverride' | 'claudeProviderOverride' {
  return String(agent || '') === 'claude' ? 'claudeProviderOverride' : 'codexProviderOverride';
}

/** 读取会话的 Provider 覆盖值（空串归一为 null）。 */
export function getSessionProviderOverride(
  session: Record<string, unknown> | null | undefined,
  agent: unknown,
): string | null {
  if (!session) return null;
  return normalizeSessionProvider(session[sessionProviderOverrideField(agent)]);
}

/** 写入会话的 Provider 覆盖值。 */
export function setSessionProviderOverride(
  session: Record<string, unknown> | null | undefined,
  agent: unknown,
  value: unknown,
): void {
  if (!session) return;
  session[sessionProviderOverrideField(agent)] = normalizeSessionProvider(value);
}
