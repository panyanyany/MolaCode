import {
  getClaudeProviders,
  getNativeProviders,
  getSessionProviderOverride,
  normalizeSessionProvider,
  sessionProviderOverrideField,
  setSessionProviderOverride,
} from '../src/shared/provider-directory';
import { createSessionSettingHandler } from './session-setting-handler';

type ProviderDirectory = Parameters<typeof getNativeProviders>[0];
type WsClient = { readyState?: number };
type ProviderSession = {
  id?: string;
  agent?: unknown;
  codexProviderOverride?: unknown;
  claudeProviderOverride?: unknown;
  updated?: string;
};
type ProviderMessage = {
  agent?: unknown;
  provider?: unknown;
};

type SessionProviderDeps = {
  loadSession: (sessionId: string) => ProviderSession | null;
  saveSession: (session: ProviderSession) => void;
  getSessionAgent: (session: ProviderSession) => string;
  /** codex 的原生 provider 目录（~/.codex/config.toml）。 */
  getProviderDirectory: () => ProviderDirectory;
  /** claude 的 Provider 档案目录（~/.claude/settings.<id>.json）。 */
  getClaudeProviderDirectory: () => { claudeProviders?: readonly unknown[]; readError?: { message?: string } | null };
  getAuthenticatedClients: () => WsClient[];
  wsSessionMap: Map<WsClient, string>;
  wsSend: (client: WsClient, message: Record<string, unknown>) => void;
  sendSessionList: (client: WsClient, options?: { forceRefresh?: boolean }) => void;
};

export function setupSessionProvider(deps: SessionProviderDeps) {
  const {
    loadSession,
    saveSession,
    getSessionAgent,
    getProviderDirectory,
    getClaudeProviderDirectory,
    getAuthenticatedClients,
    wsSessionMap,
    wsSend,
    sendSessionList,
  } = deps;

  /**
   * 两种 Agent 的 Provider 来源不同，但校验规则完全相同：读目录 → 目录不可读 → 取值必须存在。
   * 用一张表驱动，避免两份逐行相同的分支各自漂移。
   */
  const PROVIDER_SOURCES = {
    codex: {
      list: () => getNativeProviders(getProviderDirectory()),
      readError: () => getProviderDirectory()?.readError || null,
      readErrorPrefix: 'Codex 原生 Provider 配置不可读',
      missingMessage: '原生 Provider 不存在',
      changedType: 'codex_provider_changed',
    },
    claude: {
      list: () => getClaudeProviders(getClaudeProviderDirectory()),
      readError: () => getClaudeProviderDirectory()?.readError || null,
      readErrorPrefix: 'Claude Provider 档案不可读',
      missingMessage: 'Claude Provider 档案不存在',
      changedType: 'claude_provider_changed',
    },
  } as const;

  /** 只有 codex / claude 能走到这里（getSupportedAgent 已过滤其它 Agent）。 */
  function providerSourceFor(session: ProviderSession) {
    return getSessionAgent(session) === 'claude' ? PROVIDER_SOURCES.claude : PROVIDER_SOURCES.codex;
  }

  const { handleSetSessionSetting: handleSetSessionProvider } = createSessionSettingHandler<
    ProviderSession,
    string | null,
    ProviderMessage
  >(deps, {
    label: 'Provider 覆盖',
    // codex 与 claude 都支持会话级 Provider，但来源不同：
    // codex 用 ~/.codex/config.toml 的原生 provider；claude 用 ~/.claude/settings.<id>.json 档案。
    getSupportedAgent: (session) => {
      const agent = getSessionAgent(session);
      return agent === 'codex' || agent === 'claude' ? agent : null;
    },
    normalize: (message) => normalizeSessionProvider(message.provider),
    validateSetting: (session, provider) => {
      const source = providerSourceFor(session);
      const readError = source.readError();
      if (readError) return `${source.readErrorPrefix}: ${readError.message || '未知错误'}`;
      if (provider && !source.list().includes(provider)) return source.missingMessage;
      return null;
    },
    getSetting: (session) => getSessionProviderOverride(session, getSessionAgent(session)),
    applySetting: (session, provider) => setSessionProviderOverride(session, getSessionAgent(session), provider),
    changedMessage: (session, provider) => ({
      type: providerSourceFor(session).changedType,
      sessionId: session.id,
      // 字段名由 shared 层统一决定，客户端按同一规则读取（避免再出现「改了 provider 忘了几处」）。
      [sessionProviderOverrideField(getSessionAgent(session))]: provider,
    }),
  });

  return { handleSetSessionProvider };
}
