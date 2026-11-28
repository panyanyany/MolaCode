export type DebugSettings = {
  sessionReply: boolean;
  codexBubble: boolean;
  renderPerformance: boolean;
  composerFocus: boolean;
  sessionFlow: boolean;
  scroll: boolean;
};

export const DEFAULT_DEBUG_SETTINGS: DebugSettings = {
  sessionReply: true,
  codexBubble: false,
  renderPerformance: false,
  composerFocus: false,
  sessionFlow: true,
  scroll: true,
};

export const DEBUG_SETTING_LABELS: Record<keyof DebugSettings, string> = {
  sessionReply: '会话回复日志',
  codexBubble: 'Codex 气泡逐增量日志',
  renderPerformance: '渲染性能日志',
  composerFocus: '输入框焦点日志',
  sessionFlow: '会话流程日志',
  scroll: '滚动日志',
};

export function normalizeDebugSettings(value: unknown): DebugSettings {
  const source = value && typeof value === 'object' ? value as Partial<Record<keyof DebugSettings, unknown>> : {};
  return (Object.keys(DEFAULT_DEBUG_SETTINGS) as Array<keyof DebugSettings>).reduce((result, key) => {
    result[key] = typeof source[key] === 'boolean' ? source[key] as boolean : DEFAULT_DEBUG_SETTINGS[key];
    return result;
  }, {} as DebugSettings);
}

