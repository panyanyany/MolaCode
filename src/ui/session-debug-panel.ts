import {
  type DebugEntry,
  type DebugGroup,
  DEBUG_GROUP_LABELS,
  getDebugEntriesForGroup,
  getDebugEntryCount,
  getDefaultDebugGroup,
  getOrderedDebugGroups,
  stringifyDebugPayload,
  formatSessionDebugCopy,
  getDebugCopyInputDelay,
} from './session-debug-model';
import { DEBUG_SETTING_LABELS, type DebugSettings } from './debug-settings';
import type { ToolbarPanelController } from './toolbar-panel-controller';
import { getSessionDiagnosticsRuntime } from '../diagnostics/session-diagnostics-registry';
import { createSlowOperationBudget } from '../diagnostics/slow-operation-budget';
import { createSessionRecordingPanel } from './session-recording-panel';

type SessionDebugPanelOptions = {
  getCurrentSessionId?: () => string | null;
  entries: DebugEntry[];
  getSettings: () => DebugSettings;
  onSettingsChange: (settings: DebugSettings) => void;
  onClearGroup: (group: DebugGroup) => void;
  onCopyDiagnostic?: (event: string, details: Record<string, unknown>) => void;
  onSlowRefresh?: (details: Record<string, unknown>) => void;
};

export type SessionDebugPanelController = ToolbarPanelController & {
  refresh: () => void;
  closeTopmost: () => boolean;
};

let panel: HTMLDivElement | null = null;
let toolbarButton: HTMLButtonElement | null = null;
let tabsEl: HTMLDivElement | null = null;
let bodyEl: HTMLDivElement | null = null;
let copyButton: HTMLButtonElement | null = null;
let copyFiveMinuteButton: HTMLButtonElement | null = null;
let copyTenMinuteButton: HTMLButtonElement | null = null;
let clearButton: HTMLButtonElement | null = null;
let settingsButton: HTMLButtonElement | null = null;
let settingsMenu: HTMLDivElement | null = null;
let settingsBackdrop: HTMLDivElement | null = null;
let activeGroup: DebugGroup = 'connection-efficiency';
let isOpen = false;
let optionsRef: SessionDebugPanelOptions | null = null;
let recordingPanel: ReturnType<typeof createSessionRecordingPanel> | null = null;
const copyStatusTimers = new WeakMap<HTMLButtonElement, number>();

function copyDebugText(text: string): boolean {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function setCopyStatus(button: HTMLButtonElement | null, text: string, originalText: string): void {
  if (!button) return;
  const existingTimer = copyStatusTimers.get(button);
  if (existingTimer) window.clearTimeout(existingTimer);
  button.textContent = text;
  const timer = window.setTimeout(() => {
    button.textContent = originalText;
    copyStatusTimers.delete(button);
  }, 1200);
  copyStatusTimers.set(button, timer);
}

let copyAttemptSequence = 0;
const COPY_PENDING_DIAGNOSTIC_MS = 2000;

/** 记录点击、剪贴板启动和结算的边界；避免把日志正文写进诊断。 */
function copyEntries(button: HTMLButtonElement | null, event: MouseEvent, minutes: number | null, originalText: string): void {
  if (!button) return;
  const startedAt = performance.now();
  const sessionId = optionsRef?.getCurrentSessionId?.() ?? null;
  const group = activeGroup;
  const copyAttemptId = ++copyAttemptSequence;
  const diagnose = optionsRef?.getSettings().sessionReply ? optionsRef.onCopyDiagnostic : undefined;
  const identity = { sessionId, group, minutes, copyAttemptId };
  const base = getActiveGroupEntries();
  const entries = minutes === null ? base : getRecentEntries(base, minutes);
  // 先截取日志列表，诊断事件不会混进当前复制的文本。
  diagnose?.('debug-copy:click', { ...identity, visibility: document.visibilityState,
    inputDelayMs: getDebugCopyInputDelay(event.timeStamp, startedAt) });
  const text = formatSessionDebugCopy(entries, sessionId);
  if (!text) {
    diagnose?.('debug-copy:empty', identity);
    return;
  }
  const clipboard = navigator.clipboard;
  let method = typeof clipboard?.writeText === 'function' ? 'clipboard_api' : 'fallback';
  const writeStartedAt = performance.now();
  diagnose?.('debug-copy:write-start', { ...identity, method, entryCount: entries.length, textLength: text.length,
    prepareMs: Math.round(writeStartedAt - startedAt) });
  const pendingTimer = diagnose && window.setTimeout(() => {
    const elapsedMs = Math.round(performance.now() - writeStartedAt);
    diagnose('debug-copy:pending', { ...identity, method, elapsedMs,
      timerLateMs: Math.max(0, elapsedMs - COPY_PENDING_DIAGNOSTIC_MS), visibility: document.visibilityState });
  }, COPY_PENDING_DIAGNOSTIC_MS);
  let done: Promise<boolean>;
  try {
    done = method === 'clipboard_api'
      ? clipboard.writeText(text).then(() => true).catch(error => {
        diagnose?.('debug-copy:fallback', { ...identity, errorName: error instanceof DOMException ? error.name : null,
          elapsedMs: Math.round(performance.now() - writeStartedAt) });
        method = 'fallback';
        return copyDebugText(text);
      })
      : Promise.resolve(copyDebugText(text));
  } catch (error) {
    if (pendingTimer !== undefined) window.clearTimeout(pendingTimer);
    diagnose?.('debug-copy:finished', { ...identity, method, ok: false, synchronousError: true,
      elapsedMs: Math.round(performance.now() - writeStartedAt) });
    throw error;
  }
  done.then(ok => {
    if (pendingTimer !== undefined) window.clearTimeout(pendingTimer);
    setCopyStatus(button, ok ? '已复制' : '失败', originalText);
    diagnose?.('debug-copy:finished', { ...identity, method, ok,
      elapsedMs: Math.round(performance.now() - writeStartedAt) });
  });
}

function getActiveGroupEntries(): DebugEntry[] {
  return optionsRef ? getDebugEntriesForGroup(optionsRef.entries, activeGroup) : [];
}

function getRecentEntries(entries: DebugEntry[], minutes: number): DebugEntry[] {
  const cutoff = Date.now() - minutes * 60 * 1000;
  return entries.filter((entry) => {
    const time = new Date(entry.time).getTime();
    return Number.isFinite(time) && time >= cutoff;
  });
}

function ensureActiveGroup(): void {
  if (!optionsRef) return;
  const groups = getOrderedDebugGroups(optionsRef.entries);
  if (!groups.includes(activeGroup)) {
    activeGroup = getDefaultDebugGroup(optionsRef.entries);
  }
}

function renderTabs(): void {
  if (!tabsEl || !optionsRef) return;
  tabsEl.innerHTML = '';
  const groups = getOrderedDebugGroups(optionsRef.entries);
  for (const group of groups) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'session-debug-tab';
    tab.dataset.group = group;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', group === activeGroup ? 'true' : 'false');
    tab.textContent = `${DEBUG_GROUP_LABELS[group] || group} (${getDebugEntryCount(optionsRef.entries, group)})`;
    if (group === activeGroup) tab.classList.add('active');
    tab.addEventListener('click', () => {
      activeGroup = group;
      renderPanel();
    });
    tabsEl.appendChild(tab);
  }
}

function renderSettingsMenu(): void {
  if (!settingsMenu || !optionsRef) return;
  settingsMenu.innerHTML = '';
  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'session-debug-settings-close';
  closeButton.textContent = '关闭';
  closeButton.setAttribute('aria-label', '关闭日志开关');
  closeButton.addEventListener('click', closeSettingsMenu);
  settingsMenu.appendChild(closeButton);
  const title = document.createElement('div');
  title.className = 'session-debug-settings-title';
  title.textContent = '日志开关';
  settingsMenu.appendChild(title);
  const settings = optionsRef.getSettings();
  (Object.keys(DEBUG_SETTING_LABELS) as Array<keyof DebugSettings>).forEach((key) => {
    const label = document.createElement('label');
    label.className = 'session-debug-setting-row';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = settings[key];
    input.addEventListener('change', () => {
      optionsRef?.onSettingsChange({ ...optionsRef.getSettings(), [key]: input.checked });
      renderSettingsMenu();
    });
    const text = document.createElement('span');
    text.textContent = DEBUG_SETTING_LABELS[key];
    label.appendChild(input);
    label.appendChild(text);
    settingsMenu.appendChild(label);
  });
}

function closeSettingsMenu(): void {
  if (!settingsMenu) return;
  settingsMenu.hidden = true;
  settingsBackdrop?.setAttribute('hidden', '');
  settingsButton?.setAttribute('aria-expanded', 'false');
}

function closeTopmost(): boolean {
  if (settingsMenu && !settingsMenu.hidden) {
    closeSettingsMenu();
    return true;
  }
  if (isOpen) {
    isOpen = false;
    renderPanel();
    return true;
  }
  return false;
}

function closePanel(): void {
  if (!isOpen && (!settingsMenu || settingsMenu.hidden)) return;
  isOpen = false;
  renderPanel();
}

function renderBody(): void {
  if (!bodyEl || !optionsRef) return;
  bodyEl.innerHTML = '';
  const groupEntries = getActiveGroupEntries();
  for (const entry of groupEntries) {
    const row = document.createElement('div');
    row.className = 'session-debug-log-row';

    const meta = document.createElement('div');
    meta.className = 'session-debug-log-meta';

    const time = document.createElement('span');
    time.className = 'session-debug-log-time';
    time.textContent = formatDebugTime(entry.time);

    const event = document.createElement('span');
    event.className = 'session-debug-log-event';
    event.textContent = entry.event;

    meta.appendChild(time);
    meta.appendChild(event);

    const payload = document.createElement('div');
    payload.className = 'session-debug-log-payload';
    payload.textContent = stringifyDebugPayload(entry.payload);

    row.appendChild(meta);
    row.appendChild(payload);
    bodyEl.appendChild(row);
  }
  const hasEntries = groupEntries.length > 0;
  if (copyButton) copyButton.disabled = !hasEntries;
  if (copyFiveMinuteButton) copyFiveMinuteButton.disabled = getRecentEntries(groupEntries, 5).length === 0;
  if (copyTenMinuteButton) copyTenMinuteButton.disabled = getRecentEntries(groupEntries, 10).length === 0;
  if (clearButton) clearButton.disabled = !hasEntries;
  if (!hasEntries) {
    const empty = document.createElement('div');
    empty.className = 'session-debug-empty';
    empty.textContent = '本组暂无调试信息';
    bodyEl.appendChild(empty);
  }
  if (isOpen) bodyEl.scrollTop = bodyEl.scrollHeight;
}

function formatDebugTime(value: string): string {
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return value;
  const date = new Date(time);
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function renderButton(): void {
  if (!toolbarButton || !optionsRef) return;
  toolbarButton.textContent = '调试面板';
  toolbarButton.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  toolbarButton.classList.toggle('active', isOpen);
}

const sampleSlowPanelRefresh = createSlowOperationBudget();

/** 测量一次面板刷新，包括日志行重建和滚动高度读取。 */
function renderPanel(): void {
  const startedAt = performance.now();
  applyPanelRender();
  if (!optionsRef?.onSlowRefresh || !optionsRef.getSettings().sessionReply) return;
  const durationMs = sampleSlowPanelRefresh(startedAt, performance.now());
  if (durationMs === null) return;
  optionsRef.onSlowRefresh({ durationMs, open: isOpen, group: activeGroup,
    sessionId: optionsRef.getCurrentSessionId?.() ?? null, entryCount: getDebugEntryCount(optionsRef.entries, activeGroup) });
}

function applyPanelRender(): void {
  ensureActiveGroup();
  renderButton();
  if (!panel) return;
  panel.hidden = !isOpen;
  recordingPanel?.setOpen(isOpen);
  recordingPanel?.refresh();
  if (!isOpen) {
    closeSettingsMenu();
    return;
  }
  renderSettingsMenu();
  renderTabs();
  renderBody();
}

function createToolbarButton(toolbar: Element): void {
  if (toolbarButton) return;
  toolbarButton = document.createElement('button');
  toolbarButton.type = 'button';
  toolbarButton.id = 'session-debug-toggle';
  toolbarButton.className = 'input-toolbar-btn session-debug-toolbar-btn';
  toolbarButton.textContent = '调试面板';
  toolbarButton.title = '打开调试面板';
  toolbarButton.setAttribute('aria-controls', 'session-debug-panel');
  toolbarButton.setAttribute('aria-expanded', 'false');
  toolbarButton.addEventListener('click', () => {
    isOpen = !isOpen;
    renderPanel();
  });
  toolbar.appendChild(toolbarButton);
}

function createPanel(toolbar: Element): void {
  if (panel) return;
  panel = document.createElement('div');
  panel.id = 'session-debug-panel';
  panel.className = 'session-debug-panel';
  panel.hidden = true;

  const header = document.createElement('div');
  header.className = 'session-debug-header';

  const title = document.createElement('div');
  title.className = 'session-debug-title';
  title.textContent = '调试面板';

  copyButton = document.createElement('button');
  copyButton.type = 'button';
  copyButton.className = 'session-debug-action';
  copyButton.textContent = '复制本组';
  copyButton.addEventListener('click', event => copyEntries(copyButton, event, null, '复制本组'));

  copyFiveMinuteButton = document.createElement('button');
  copyFiveMinuteButton.type = 'button';
  copyFiveMinuteButton.className = 'session-debug-action';
  copyFiveMinuteButton.textContent = '复制5分钟';
  copyFiveMinuteButton.addEventListener('click', event => copyEntries(copyFiveMinuteButton, event, 5, '复制5分钟'));

  copyTenMinuteButton = document.createElement('button');
  copyTenMinuteButton.type = 'button';
  copyTenMinuteButton.className = 'session-debug-action';
  copyTenMinuteButton.textContent = '复制10分钟';
  copyTenMinuteButton.addEventListener('click', event => copyEntries(copyTenMinuteButton, event, 10, '复制10分钟'));

  clearButton = document.createElement('button');
  clearButton.type = 'button';
  clearButton.className = 'session-debug-action';
  clearButton.textContent = '清空本组';
  clearButton.addEventListener('click', () => {
    if (!optionsRef) return;
    optionsRef.onClearGroup(activeGroup);
    activeGroup = getDefaultDebugGroup(optionsRef.entries);
    renderPanel();
  });

  settingsButton = document.createElement('button');
  settingsButton.type = 'button';
  settingsButton.className = 'session-debug-action session-debug-settings-button';
  settingsButton.textContent = '开关';
  settingsButton.setAttribute('aria-label', '打开日志开关');
  settingsButton.setAttribute('aria-expanded', 'false');
  settingsButton.addEventListener('click', () => {
    if (!settingsMenu) return;
    if (settingsMenu.hidden) {
      settingsMenu.hidden = false;
      settingsBackdrop?.removeAttribute('hidden');
      settingsButton?.setAttribute('aria-expanded', 'true');
      renderSettingsMenu();
    } else {
      closeSettingsMenu();
    }
  });

  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'session-debug-action session-debug-close';
  closeButton.textContent = '关闭';
  closeButton.setAttribute('aria-label', '关闭调试窗口');
  closeButton.addEventListener('click', () => {
    isOpen = false;
    renderPanel();
  });

  header.appendChild(title);
  header.appendChild(copyButton);
  header.appendChild(copyFiveMinuteButton);
  header.appendChild(copyTenMinuteButton);
  header.appendChild(clearButton);
  header.appendChild(closeButton);

  const tabsWrap = document.createElement('div');
  tabsWrap.className = 'session-debug-tabs-wrap';

  const tabsLabel = document.createElement('span');
  tabsLabel.className = 'session-debug-tabs-label';
  tabsLabel.textContent = '分组：';

  tabsEl = document.createElement('div');
  tabsEl.className = 'session-debug-tabs';
  tabsEl.setAttribute('role', 'tablist');
  tabsWrap.appendChild(tabsLabel);
  tabsWrap.appendChild(tabsEl);
  tabsWrap.appendChild(settingsButton);

  bodyEl = document.createElement('div');
  bodyEl.className = 'session-debug-body';
  bodyEl.setAttribute('role', 'tabpanel');

  panel.appendChild(header);
  recordingPanel = createSessionRecordingPanel(panel, { getRuntime: getSessionDiagnosticsRuntime });
  settingsMenu = document.createElement('div');
  settingsMenu.className = 'session-debug-settings-menu';
  settingsMenu.hidden = true;
  settingsBackdrop = document.createElement('div');
  settingsBackdrop.className = 'session-debug-settings-backdrop';
  settingsBackdrop.hidden = true;
  settingsBackdrop.addEventListener('click', closeSettingsMenu);
  panel.appendChild(settingsBackdrop);
  panel.appendChild(settingsMenu);
  panel.appendChild(tabsWrap);
  panel.appendChild(bodyEl);
  toolbar.parentElement?.insertBefore(panel, toolbar);
}

export function bindSessionDebugPanel(options: SessionDebugPanelOptions): SessionDebugPanelController {
  optionsRef = options;
  if (typeof document !== 'undefined') {
    const toolbar = document.querySelector('.input-toolbar');
    if (toolbar) {
      createToolbarButton(toolbar);
      createPanel(toolbar);
    }
  }
  renderPanel();
  return {
    refresh: renderPanel,
    closeTopmost,
    closePanel,
    isPanelOpen: () => isOpen,
  };
}
