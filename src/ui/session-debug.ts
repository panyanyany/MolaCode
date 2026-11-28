import { appendDebugEntry, clearDebugEntriesForGroup, createDebugEntry, getConnectionDebugGroup, type DebugEntry, type DebugGroup } from './session-debug-model';
import { bindSessionDebugPanel } from './session-debug-panel';
import { DEFAULT_DEBUG_SETTINGS, type DebugSettings, normalizeDebugSettings } from './debug-settings';
import type { SessionDebugPanelController } from './session-debug-panel';

function readBooleanDebugFlag(key: string, fallback = false): boolean {
  try {
    const value = localStorage.getItem(key);
    if (value === null) return fallback;
    return value === '1' || value === 'true' || value === 'yes';
  } catch {
    return fallback;
  }
}

let debugSettings: DebugSettings = {
  ...DEFAULT_DEBUG_SETTINGS,
  sessionReply: readBooleanDebugFlag('webcoding-debug-session-reply', DEFAULT_DEBUG_SETTINGS.sessionReply),
  codexBubble: readBooleanDebugFlag('webcoding-debug-codex-bubble', DEFAULT_DEBUG_SETTINGS.codexBubble),
  renderPerformance: readBooleanDebugFlag('webcoding-debug-render-performance', DEFAULT_DEBUG_SETTINGS.renderPerformance),
};
const MAX_DEBUG_LINES = 80;

const entries: DebugEntry[] = [];
let panelController: SessionDebugPanelController | null = null;
let copyDiagnosticRefreshPending = false;
let syncDebugSettings: ((settings: DebugSettings) => void) | null = null;
let getCurrentSessionId: () => string | null = () => null;

/** 状态由 App 注入，调试面板单独导入不能反向拉起认证、缓存或连接模块。 */
export function setSessionDebugSessionProvider(provider: () => string | null): void {
  getCurrentSessionId = provider;
}
const lastScrollLogAt = new Map<string, number>();

function ensurePanelController(): void {
  if (panelController || typeof document === 'undefined') return;
  const bind = () => {
    if (panelController) return;
    panelController = bindSessionDebugPanel({
      entries,
      getCurrentSessionId: () => getCurrentSessionId(),
      getSettings: () => debugSettings,
      onCopyDiagnostic: logCopyDiagnostic,
      // 超预算日志只入缓冲区，不能再次触发被测面板。下一次常规刷新会显示它。
      onSlowRefresh: details => logMainThreadBudget('debug-panel:slow-refresh', details),
      onSettingsChange: (settings) => {
        applyDebugSettings(settings);
        syncDebugSettings?.(settings);
      },
      onClearGroup: (group: DebugGroup) => {
        clearDebugEntriesForGroup(entries, group);
        panelController?.refresh();
      },
    });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind, { once: true });
  } else {
    bind();
  }
}

export function getDebugSettings(): DebugSettings {
  return { ...debugSettings };
}

export function isRenderPerformanceDebugEnabled(): boolean {
  return debugSettings.renderPerformance && debugSettings.sessionReply;
}

// Codex 气泡日志需要两级开关都生效，调用方必须先判断再构造 payload。
export function isCodexBubbleDebugEnabled(): boolean {
  return debugSettings.codexBubble && debugSettings.sessionReply;
}

export function setDebugSettingsSync(handler: ((settings: DebugSettings) => void) | null): void {
  syncDebugSettings = handler;
}

export function applyDebugSettings(value: unknown): void {
  debugSettings = normalizeDebugSettings(value);
  try {
    localStorage.setItem('webcoding-debug-session-reply', debugSettings.sessionReply ? '1' : '0');
    localStorage.setItem('webcoding-debug-codex-bubble', debugSettings.codexBubble ? '1' : '0');
    localStorage.setItem('webcoding-debug-render-performance', debugSettings.renderPerformance ? '1' : '0');
  } catch {}
  ensurePanelController();
  panelController?.refresh();
}

function appendDebugLog(group: DebugGroup, event: string, payload: unknown = {}, refreshPanel = true): void {
  if (group === 'connection-efficiency') group = getConnectionDebugGroup(event);
  if (group === 'render-performance' && !isRenderPerformanceDebugEnabled()) return;
  const entry = createDebugEntry(group, event, payload);
  console.info(entry.text);
  appendDebugEntry(entries, entry, MAX_DEBUG_LINES);
  if (!refreshPanel) return;
  ensurePanelController();
  panelController?.refresh();
}

/** 保存慢操作摘要，避免诊断过程中同步刷新日志面板。 */
export function logMainThreadBudget(event: string, details: Record<string, unknown>): void {
  if (debugSettings.sessionReply) appendDebugLog('connection-efficiency', event, details, false);
}

/** 剪贴板调用仍在原点击任务中，诊断面板绘制留给下一帧。 */
function logCopyDiagnostic(event: string, payload: Record<string, unknown>): void {
  if (!debugSettings.sessionReply) return;
  appendDebugLog('connection-efficiency', event, payload, false);
  if (copyDiagnosticRefreshPending) return;
  copyDiagnosticRefreshPending = true;
  requestAnimationFrame(() => {
    copyDiagnosticRefreshPending = false;
    panelController?.refresh();
  });
}

ensurePanelController();

export function logSessionDebug(event: string, payload: unknown = {}): void {
  if (!debugSettings.sessionReply) return;
  appendDebugLog('connection-efficiency', event, payload);
}

export function logAssistantCopyDebug(event: string, payload: unknown = {}): void {
  void event;
  void payload;
}

export function logAssistantRebuildDebug(event: string, payload: unknown = {}): void {
  void event;
  void payload;
}

export function logSessionLoadDebug(event: string, payload: unknown = {}): void {
  if (!debugSettings.sessionReply) return;
  appendDebugLog('connection-efficiency', event, payload);
}

export function clearSessionDebugLog(): void {
  entries.length = 0;
  console.clear();
  panelController?.refresh();
}

export function closeSessionDebugPanel(): void {
  panelController?.closePanel();
}

export function closeTopmostSessionDebugPanel(): boolean {
  return panelController?.closeTopmost() ?? false;
}

export function isSessionDebugPanelOpen(): boolean {
  return panelController?.isPanelOpen() ?? false;
}

export function logComposerFocusDebug(event: string, payload: unknown = {}): void {
  if (!debugSettings.composerFocus) return;
  appendDebugLog('connection-efficiency', `composer:${event}`, payload);
}

export function logSessionFlowDebug(event: string, payload: unknown = {}): void {
  if (!debugSettings.sessionFlow) return;
  if (!debugSettings.sessionReply) return;
  appendDebugLog('connection-efficiency', event, payload);
}

export function logCodexBubbleDebug(event: string, payload: unknown = {}): void {
  if (!debugSettings.codexBubble) return;
  logCodexSteeringDebug(`bubble:${event}`, payload);
}

export function logCodexSteeringDebug(event: string, payload: unknown = {}): void {
  if (!debugSettings.sessionReply) return;
  appendDebugLog('codex-steering', event, payload);
}

export function logRenderPerformanceDebug(event: string, payload: unknown = {}): void {
  if (!isRenderPerformanceDebugEnabled()) return;
  appendDebugLog('render-performance', event, payload);
}

export function logScrollDebug(event: string, payload: unknown = {}): void {
  if (!debugSettings.scroll) return;
  if (event.startsWith('capture-scroll-snapshot')) {
    // 连续滚动只保留采样点，加载和连接事件仍完整记录。
    const now = Date.now();
    const previous = lastScrollLogAt.get(event) || 0;
    if (now - previous < 200) return;
    lastScrollLogAt.set(event, now);
  }
  if (!debugSettings.sessionReply) return;
  appendDebugLog('connection-efficiency', event, payload);
}

export function logConnectionDebug(event: string, payload: unknown = {}): void {
  if (!debugSettings.sessionReply) return;
  appendDebugLog('connection-efficiency', `ws:${event}`, payload);
}
