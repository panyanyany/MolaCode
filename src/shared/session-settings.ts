import type { AgySessionOptions } from './agy-session-options';
import { normalizeSessionProvider } from './provider-directory';
import { normalizeReasoningEffort } from './reasoning-effort';

/** 工具栏的完整设置，版本只描述设置，不参与消息序号、正文版本和权限确认。 */
export interface SessionSettings {
  sessionId: string;
  agent: string;
  settingsRevision: number;
  mode: string;
  model: string;
  reasoningEffort: string | null;
  codexProviderOverride: string | null;
  claudeProviderOverride: string | null;
  permissionModeRevision?: number;
  agyOptions?: AgySessionOptions;
}

export type SettingsInput = Partial<SessionSettings> & { sessionId: string; agent: string };

/** 旧会话的初始版本为零，快照与独立查询共用归一化。 */
export function sessionSettings(input: SettingsInput): SessionSettings {
  const { agent, sessionId, settingsRevision } = input;
  return {
    sessionId, agent,
    settingsRevision: Number.isSafeInteger(settingsRevision) && settingsRevision > 0 ? settingsRevision : 0,
    mode: input.mode || (agent === 'agy' ? 'default' : 'yolo'),
    model: input.model || '',
    reasoningEffort: normalizeReasoningEffort(input.reasoningEffort, agent),
    codexProviderOverride: normalizeSessionProvider(input.codexProviderOverride),
    claudeProviderOverride: normalizeSessionProvider(input.claudeProviderOverride),
    ...(agent === 'agy' ? {
      permissionModeRevision: input.permissionModeRevision ?? 0,
      ...(input.agyOptions ? { agyOptions: input.agyOptions } : {}),
    } : {}),
  };
}

/** 正文与设置可能逆序到达。相同版本的正文只补缺失值，实时查询可更新预热目录。 */
export function mergeSettings(previous: SessionSettings | undefined, next: SessionSettings, fromSnapshot = false): SessionSettings {
  if (!previous || previous.sessionId !== next.sessionId || previous.agent !== next.agent) return next;
  if (previous.settingsRevision > next.settingsRevision) return previous;
  const result = { ...next };
  if (previous.agyOptions && (!next.agyOptions || (fromSnapshot && previous.settingsRevision === next.settingsRevision))) {
    result.agyOptions = previous.agyOptions;
  }
  if ((previous.permissionModeRevision ?? -1) > (next.permissionModeRevision ?? -1)) {
    result.mode = previous.mode;
    result.permissionModeRevision = previous.permissionModeRevision;
  }
  return result;
}

export type SettingKind = 'model' | 'effort' | 'provider' | 'mode';

/** 控件提交语义值，适配器负责旧协议和各 Agent 的命令差异。 */
export function settingCommand(sessionId: string, agent: string, kind: SettingKind, value: string | null) {
  if (kind === 'mode') return { type: 'set_mode', sessionId, mode: value };
  if (agent === 'agy' && (kind === 'model' || kind === 'effort')) {
    return { type: 'set_agy_session_option', sessionId, kind, value };
  }
  if (kind === 'effort') return { type: 'set_session_reasoning_effort', sessionId, agent, reasoningEffort: value };
  if (kind === 'provider' && agent !== 'opencode') return { type: 'set_session_provider', sessionId, agent, provider: value };
  // OpenCode 的渠道选择已由目录解析为 provider/model。
  return { type: 'set_session_model', sessionId, agent, model: value ?? 'default' };
}
