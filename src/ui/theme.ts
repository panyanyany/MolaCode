export const THEME_LABELS = {
  molacode: 'MolaCode · 墨绿（默认）',
  'molacode-light': 'MolaCode · 亮色',
  default: '经典主题',
  localhost: '极简主题',
} as const;

export type Theme = keyof typeof THEME_LABELS;
const DEFAULT_THEME: Theme = 'molacode';
const THEME_STORAGE_KEY = 'webcoding-theme';

/** 判断是否属于 MolaCode 紧凑主题家族（深森林炭灰深色或鼠尾草羊皮纸亮色）。 */
export function isMolaCodeTheme(value: unknown): boolean {
  return value === 'molacode' || value === 'molacode-light';
}

/** 快捷在 MolaCode 深色与亮色之间切换。 */
export function toggleMolaCodeLightDark(current: unknown): Theme {
  return resolveTheme(current) === 'molacode-light' ? 'molacode' : 'molacode-light';
}

/** 保留用户显式选择，未知主题或空设置回到当前默认。 */
export function resolveTheme(value: unknown): Theme {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(THEME_LABELS, value)
    ? value as Theme : DEFAULT_THEME;
}

export function getStoredTheme(): Theme {
  return resolveTheme(localStorage.getItem(THEME_STORAGE_KEY));
}

function syncThemeToggleButton(theme: Theme): void {
  const button = document.getElementById('theme-toggle-btn');
  if (!button) return;
  const visible = isMolaCodeTheme(theme);
  button.hidden = !visible;
  const isLight = theme === 'molacode-light';
  const label = isLight ? '切换到深色墨绿主题' : '切换到亮色主题';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-pressed', String(isLight));
}

/** 统一更新根节点；启动时不保存默认值，避免把默认状态变成显式选择。 */
export function applyTheme(value: unknown, { skipPersist = false } = {}): Theme {
  const theme = resolveTheme(value);
  document.documentElement.dataset.theme = theme;
  if (document.body) document.body.dataset.theme = theme;
  syncThemeToggleButton(theme);
  if (!skipPersist) localStorage.setItem(THEME_STORAGE_KEY, theme);
  return theme;
}
