// === Sidebar UI ===
// Session/project list rendering, sidebar open/close/swipe/resize, width helpers

import { compareSearchMatches, findSearchMatch, renderSearchText, type SearchMatch } from './search-match';
import { send } from '../ws/connection';
import { requestSessionPreviewIntent } from '../ws/handlers';
import { createSessionTitleEditor } from './session-title-editor';
import { createSessionRow, syncSessionRowAriaLabel } from './sidebar-session-row';
import { PROJECT_PIN_ICON_MARKUP, SESSION_FLAG_ICON_MARKUP } from './sidebar-icons';
import { showToast } from '../ui/toast';
import {
  normalizeAgent, invalidateSessionCache, getLastSessionForAgent, getAgentSessionStorageKey,
} from '../session/cache';
import { sessionState } from '../state';
import {
  SIDEBAR_SWIPE_TRIGGER, SIDEBAR_SWIPE_MAX_VERTICAL_DRIFT,
  SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY, DESKTOP_INSIGHTS_BREAKPOINT,
  AGENT_LABELS,
  AGENT_ORDER,
} from '../constants';
import { logProjectRemoveDebug } from './project-remove-debug';
import { isMolaCodeTheme } from './theme';
import {
  applyProjectGitBadgeElement,
  createProjectGitBadgeElement,
  createProjectGitStatusStore,
  syncProjectGitBadgeInteractivity,
  type ProjectGitStatusResultInput,
  type ProjectGitSummary,
} from './sidebar-project-git';

import { getSidebarSortMode, compareProjectGroups, compareProjectSessions, getSessionUpdatedTimestamp, getLatestSessionTimestamp, type SidebarSortMode } from './sidebar-ordering';
export { getSessionUpdatedTimestamp, getLatestSessionTimestamp } from './sidebar-ordering';

// --- DI callbacks ---
let _getProjects: (() => any[]) | null = null;
let _getSelectedAgent: (() => string) | null = null;
let _getSavedModeForAgent: ((agent: string) => string) | null = null;
let _getSkipDeleteConfirm: (() => boolean) | null = null;
let _setPendingProjectSaveCallback: ((cb: ((projects: any[]) => void) | null) => void) | null = null;
let _openSession: ((id: string, opts?: any) => void) | null = null;
let _resetChatView: ((agent?: string) => void) | null = null;
let _renderWorkspaceInsights: (() => void) | null = null;
let _showDeleteConfirm: ((agent: string, cb: () => void) => void) | null = null;
let _getVisibleSessions: (() => any[]) | null = null;
let _openGitPanel: (() => void) | null = null;
let _exportSession: ((sessionId: string, title?: string) => void) | null = null;

export function setupSidebarHandlers(handlers: {
  getProjects: () => any[];
  getSelectedAgent: () => string;
  getSavedModeForAgent: (agent: string) => string;
  getSkipDeleteConfirm: () => boolean;
  setPendingProjectSaveCallback: (cb: ((projects: any[]) => void) | null) => void;
  openSession: (id: string, opts?: any) => void;
  resetChatView: (agent?: string) => void;
  renderWorkspaceInsights: () => void;
  showDeleteConfirm: (agent: string, cb: () => void) => void;
  getVisibleSessions: () => any[];
  exportSession: (sessionId: string, title?: string) => void;
  openGitPanel?: () => void;
}): void {
  _getProjects = handlers.getProjects;
  _getSelectedAgent = handlers.getSelectedAgent;
  _getSavedModeForAgent = handlers.getSavedModeForAgent;
  _getSkipDeleteConfirm = handlers.getSkipDeleteConfirm;
  _setPendingProjectSaveCallback = handlers.setPendingProjectSaveCallback;
  _openSession = handlers.openSession;
  _resetChatView = handlers.resetChatView;
  _renderWorkspaceInsights = handlers.renderWorkspaceInsights;
  _showDeleteConfirm = handlers.showDeleteConfirm;
  _getVisibleSessions = handlers.getVisibleSessions;
  _exportSession = handlers.exportSession;
  _openGitPanel = handlers.openGitPanel || null;
}

/** 项目 `+` 菜单的固定 Agent 顺序；不在此处新增或重排运行时。 */
export function getProjectAgentMenuOptions(): Array<{ value: string; label: string }> {
  // 顺序来自共享常量，避免对象键顺序成为隐式业务契约。
  return AGENT_ORDER.map((value) => ({ value, label: AGENT_LABELS[value] || value }));
}

/** 根据项目身份和所选 Agent 构造唯一的 new_session 请求。 */
export function buildProjectNewSessionPayload(
  project: any,
  agent: string,
  getSavedModeForAgent?: (nextAgent: string) => string,
) {
  // Antigravity 每次新建都从默认审批开始，YOLO 仅由会话内操作开启。
  const nextMode = agent === 'agy' ? 'default' : getSavedModeForAgent?.(agent) || 'yolo';
  // 会话必绑定项目：一切项目都是真实项目，统一按 projectId 新建。
  return { type: 'new_session', projectId: project.id, agent, mode: nextMode };
}

// --- Module-level state ---
const sessionTitleEditor = createSessionTitleEditor(
  (sessionId, title) => send({ type: 'rename_session', sessionId, title }),
  syncSessionRowAriaLabel,
);
let sidebarSwipe: any = null;
let sidebarResizeState: any = null;
const collapsedProjects: Set<string> = new Set(parseStoredCollapsedProjects());
let nextProjectSessionOrder = 1;
const projectSessionOrder = new Map<string, number>();
// 项目名搜索：仅按项目名过滤，命中项目的会话随项目一起保留。
let projectSearchQuery = '';
// 侧边栏项目级 Git 状态管理器：原地修补 DOM，不打断重命名或滚动。
const projectGitStatusStore = createProjectGitStatusStore();

/** 批量写入项目 Git 状态并原地刷新当前 DOM 中的侧边栏徽标。 */
export function setProjectGitStatuses(statuses: Record<string, ProjectGitSummary> | null | undefined): void {
  projectGitStatusStore.setAll(statuses, getSessionList(), _getProjects?.() || []);
}

/** 在单项目 git status 回执到达时立即同步对应侧边栏项目徽标，无需额外往返。 */
export function updateProjectGitStatusByPath(input: ProjectGitStatusResultInput): void {
  projectGitStatusStore.updateByStatusResult(_getProjects?.() || [], getSessionList(), input);
}

/** 设置侧边栏项目名搜索词并重渲染；空串表示不过滤。 */
export function setProjectSearchQuery(value: unknown): void {
  projectSearchQuery = String(value || '').trim().toLowerCase();
  renderSessionList();
}

/** 旧项目配置可能缺少名称，搜索和展示使用同一份文字。 */
function projectDisplayName(project: { name?: unknown }): string {
  return String(project.name ?? '');
}

/** 项目过滤时同时记录原文命中位置，不改动项目数据或用户保存的排序。 */
export function filterProjectsByName<T extends { name?: unknown }>(
  projects: T[], query: string, hits = new Map<T, SearchMatch>(),
): T[] {
  const normalized = query.trim();
  if (!normalized) return projects;
  return projects.filter(project => {
    const hit = findSearchMatch(projectDisplayName(project), normalized);
    if (hit) hits.set(project, hit);
    return !!hit;
  });
}

// --- Lazy DOM helpers ---
function getSessionList(): HTMLElement | null { return document.getElementById('session-list'); }
function getSidebar(): HTMLElement | null { return document.getElementById('sidebar'); }
function getSidebarOverlay(): HTMLElement | null { return document.getElementById('sidebar-overlay'); }
function getSidebarResizer(): HTMLElement | null { return document.getElementById('sidebar-resizer'); }

// ============================================================
// Sidebar width helpers
// ============================================================

function getSidebarMinimumWidth(): number {
  return isMolaCodeTheme(document.documentElement.dataset.theme) ? 224 : SIDEBAR_MIN_WIDTH;
}

export function getSidebarWidthLimit(): number {
  const reserveWidth = window.matchMedia(`(min-width: ${DESKTOP_INSIGHTS_BREAKPOINT}px)`).matches ? 860 : 440;
  const viewportMax = Math.max(getSidebarMinimumWidth(), window.innerWidth - reserveWidth);
  return Math.min(SIDEBAR_MAX_WIDTH, viewportMax);
}

export function clampSidebarWidth(width: number): number {
  const numericWidth = Number(width);
  if (!Number.isFinite(numericWidth)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.max(getSidebarMinimumWidth(), Math.min(getSidebarWidthLimit(), Math.round(numericWidth)));
}

export function applySidebarWidth(width: number, options: any = {}): number {
  const nextWidth = clampSidebarWidth(width);
  document.documentElement.style.setProperty('--sidebar-width', `${nextWidth}px`);
  if (!options.skipPersist) {
    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(nextWidth));
  }
  return nextWidth;
}

export function canResizeSidebar(): boolean {
  return !!getSidebarResizer() && window.matchMedia('(min-width: 769px) and (pointer: fine)').matches;
}

export function syncSidebarWidthForViewport(): void {
  if (!canResizeSidebar()) {
    document.body.classList.remove('sidebar-resizing');
    sidebarResizeState = null;
    return;
  }
  const savedWidth = parseInt(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY) ?? '', 10);
  // 只固定用户拖动保存的宽度；未设置时随主题切换默认宽度。
  if (Number.isFinite(savedWidth)) applySidebarWidth(savedWidth, { skipPersist: true });
  else document.documentElement.style.removeProperty('--sidebar-width');
}

// ============================================================
// Collapsed projects persistence
// ============================================================

function parseStoredCollapsedProjects(): string[] {
  try {
    const raw = localStorage.getItem('webcoding-collapsed-projects') || '[]';
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveCollapsedProjects(): void {
  localStorage.setItem('webcoding-collapsed-projects', JSON.stringify([...collapsedProjects]));
}

function rememberProjectSessionOrder(sessions: any[]): void {
  const seenIds = new Set<string>();
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const sessionId = String(session?.id || '').trim();
    if (!sessionId) continue;
    seenIds.add(sessionId);
    if (!projectSessionOrder.has(sessionId)) {
      projectSessionOrder.set(sessionId, nextProjectSessionOrder++);
    }
  }
  for (const sessionId of Array.from(projectSessionOrder.keys())) {
    if (!seenIds.has(sessionId)) projectSessionOrder.delete(sessionId);
  }
}

// ============================================================
// Session/project list utilities
// ============================================================

export function normalizeComparablePath(pathValue: any): string {
  if (!pathValue) return '';
  const normalized = String(pathValue).trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized || '/';
}

export function getPathLeaf(pathValue: any): string {
  const normalized = normalizeComparablePath(pathValue);
  if (!normalized || normalized === '/') return pathValue || '/';
  const parts = normalized.split('/');
  return parts[parts.length - 1] || normalized;
}

export function decodeClaudeProjectDir(projectDir: any): string | null {
  const raw = String(projectDir || '').trim();
  if (!raw) return null;
  if (raw.startsWith('-') && !raw.includes('/') && !raw.includes('\\')) {
    const parts = raw.split('-').filter(Boolean);
    if (parts.length > 0) return `/${parts.join('/')}`;
  }
  return raw;
}

export function formatClaudeImportGroupPath(projectDir: any): string {
  const raw = String(projectDir || '').trim();
  if (!raw) return '/';
  const decoded = decodeClaudeProjectDir(raw);
  if (decoded && decoded !== raw) {
    return normalizeComparablePath(decoded);
  }
  let readablePath = raw.replace(/-/g, '/');
  if (!readablePath.startsWith('/')) readablePath = '/' + readablePath;
  return readablePath.replace(/\/+/g, '/');
}

export function findBestProjectForSession(session: any, projectsById: Map<string, any>): any {
  // 会话必绑定项目：分组只信任服务端写入的 projectId，不再按 cwd 做父子路径回退（D8）。
  if (session?.projectId && projectsById.has(session.projectId)) {
    return projectsById.get(session.projectId);
  }
  return null;
}

function getProjectParentPath(project: any): string {
  const p = project.path;
  if (!p) return '';
  const idx = p.lastIndexOf('/');
  if (idx <= 0) return p;
  return p.substring(0, idx);
}

function findProjectGroupElement(projectId: string): Element | null {
  const sessionList = getSessionList();
  if (!sessionList) return null;
  return [...sessionList.querySelectorAll('.project-group')].find((node) => (node as HTMLElement).dataset.projectId === projectId) || null;
}

export function focusProjectGroup(projectId: string, options: any = {}): boolean {
  if (!projectId) return false;

  if (collapsedProjects.has(projectId)) {
    collapsedProjects.delete(projectId);
    saveCollapsedProjects();
    renderSessionList();
  }

  let target = findProjectGroupElement(projectId);
  // 若目标项目被搜索词过滤隐藏，先清空搜索再定位，避免顶栏胶囊点击无反馈。
  if (!target && projectSearchQuery) {
    projectSearchQuery = '';
    const searchInput = document.getElementById('project-search-input') as HTMLInputElement | null;
    if (searchInput) searchInput.value = '';
    renderSessionList();
    target = findProjectGroupElement(projectId);
  }
  if (!target) return false;
  // 键盘定位后可继续用 Tab 选择会话，不让焦点停在已收起的搜索框。
  if (options.focusHeader) target.querySelector<HTMLButtonElement>('.project-group-chevron')?.focus({ preventScroll: true });

  requestAnimationFrame(() => {
    target.scrollIntoView({ block: 'nearest', behavior: options.instant ? 'auto' : 'smooth' });
    target.classList.remove('project-group-focused');
    void (target as HTMLElement).offsetWidth;
    target.classList.add('project-group-focused');
    window.setTimeout(() => target.classList.remove('project-group-focused'), 1400);
  });

  if (options.toast) showToast(options.toast);
  return true;
}

export function showSidebarContextMenu(anchor: HTMLElement, items: any[]): void {
  document.querySelector('.sidebar-ctx-menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'sidebar-ctx-menu';
  for (const item of items) {
    const btn = document.createElement('button');
    btn.className = 'sidebar-ctx-menu-item' + (item.danger ? ' danger' : '');
    btn.type = 'button';
    btn.textContent = item.label;
    // 项目 Agent 菜单复用会话行的图标映射，名称继续提供可访问标签。
    if (item.agent) {
      const icon = document.createElement('span');
      icon.className = 'session-item-agent-icon';
      icon.dataset.agent = item.agent;
      icon.setAttribute('aria-hidden', 'true');
      btn.classList.add('has-agent-icon');
      btn.prepend(icon);
    }
    if (item.disabled) btn.disabled = true;
    btn.addEventListener('click', (e) => { e.stopPropagation(); if (item.disabled) return; menu.remove(); item.action(); });
    menu.appendChild(btn);
  }
  document.body.appendChild(menu);
  const rect = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth || 160;
  let left = rect.right - mw;
  if (left < 8) left = rect.left;
  let top = rect.bottom + 4;
  if (top + menu.offsetHeight + 8 > window.innerHeight) top = rect.top - menu.offsetHeight - 4;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  // Escape 是菜单取消路径；清除当前菜单后同步移除两类全局监听。
  const dismiss = (e: Event) => {
    if (!(menu.contains(e.target as Node))) {
      menu.remove();
      document.removeEventListener('click', dismiss, { capture: true });
      document.removeEventListener('keydown', onEscape, { capture: true });
    }
  };
  const onEscape = (e: Event) => {
    if ((e as KeyboardEvent).key === 'Escape') {
      menu.remove();
      document.removeEventListener('click', dismiss, { capture: true });
      document.removeEventListener('keydown', onEscape, { capture: true });
    }
  };
  setTimeout(() => {
    document.addEventListener('click', dismiss, { capture: true });
    document.addEventListener('keydown', onEscape, { capture: true });
  }, 0);
}

/** 展示项目级 Agent 子菜单；只有点击具体 Agent 才发送创建请求。 */
function showProjectAgentMenu(anchor: HTMLElement, project: any): void {
  showSidebarContextMenu(anchor, getProjectAgentMenuOptions().map(({ value, label }) => ({
    label,
    agent: value,
    action: () => send(buildProjectNewSessionPayload(project, value, (agent) => _getSavedModeForAgent?.(agent) || '')),
  })));
}

function getLoadedMessageCountForSession(sessionId: string): number | null {
  if (sessionId === sessionState.currentSessionId) {
    return Number.isFinite(sessionState.currentHistoryBuffered) ? sessionState.currentHistoryBuffered : null;
  }

  const cachedEntry = sessionState.sessionCache.get(sessionId) as { snapshot?: { historyBuffered?: number; messages?: unknown[] } } | undefined;
  const cachedSnapshot = cachedEntry?.snapshot;
  if (!cachedSnapshot) return null;
  if (Number.isFinite(cachedSnapshot.historyBuffered)) return cachedSnapshot.historyBuffered as number;
  return Array.isArray(cachedSnapshot.messages) ? cachedSnapshot.messages.length : null;
}

export function updateSessionItemLoadedMessageCount(sessionId: string): void {
  const count = getLoadedMessageCountForSession(sessionId);
  const item = Array.from(document.querySelectorAll<HTMLElement>('.session-item'))
    .find((element) => element.dataset.id === sessionId);
  const countEl = item?.querySelector<HTMLElement>('.session-item-updated-count');
  if (!countEl) return;
  countEl.textContent = count === null ? '—' : `${count}`;
}

/** 分组层只提供行数据和现有动作，编辑生命周期由专用控制器管理。 */
function buildSessionItem(session: any): HTMLElement {
  return createSessionRow(session, getLoadedMessageCountForSession(session.id), {
    getSelectedAgent: () => _getSelectedAgent?.() || 'claude',
    getSkipDeleteConfirm: () => !!_getSkipDeleteConfirm?.(),
    resetChatView: agent => _resetChatView?.(agent),
    showDeleteConfirm: (agent, confirm) => _showDeleteConfirm?.(agent, confirm),
    openSession: (id, options) => _openSession?.(id, options),
    prefetchSession: requestSessionPreviewIntent,
    startRename: sessionTitleEditor.start,
    showMenu: showSidebarContextMenu,
    exportSession: (id, title) => _exportSession?.(id, title),
  });
}

function renderProjectGroup(project: any, groupSessions: any[], container: DocumentFragment | HTMLElement, timestampCache: Map<string, number>, sortMode: SidebarSortMode): void {
  const name = projectDisplayName(project);
  const containsCurrentSession = groupSessions.some((session) => session.id === sessionState.currentSessionId);
  const isCollapsed = collapsedProjects.has(project.id);
  const isPinnedInUpdatedMode = sortMode === 'updated' && Boolean(project.pinned);
  const runningCount = groupSessions.reduce((count, session) => count + (session.isRunning ? 1 : 0), 0);
  const unreadCount = groupSessions.reduce((count, session) => count + (session.hasUnread ? 1 : 0), 0);
  // 旗子数量只从当前项目组的会话投影派生，不另存项目状态。
  const flaggedCount = groupSessions.reduce((count, session) => count + (session.flagged ? 1 : 0), 0);

  const group = document.createElement('section');
  group.className = 'project-group'
    + (containsCurrentSession ? ' active-project' : '')
    + (groupSessions.length === 0 ? ' empty-project' : '')
    + (isPinnedInUpdatedMode ? ' is-pinned' : '')
    + (runningCount ? ' has-running' : '')
    + (unreadCount ? ' has-unread' : '');
  group.dataset.projectId = project.id;
  group.dataset.sessionCount = String(groupSessions.length);
  if (runningCount) group.dataset.runningCount = String(runningCount);
  if (unreadCount) group.dataset.unreadCount = String(unreadCount);

  const header = document.createElement('div');
  header.className = 'project-group-header' + (isCollapsed ? ' collapsed' : '');
  header.setAttribute('role', 'group');
  header.dataset.projectId = project.id;
  header.setAttribute('aria-expanded', String(!isCollapsed));
  header.setAttribute('aria-label', `${name}，${groupSessions.length} 个会话${flaggedCount ? `，该项目有 ${flaggedCount} 个已标记会话` : ''}${isPinnedInUpdatedMode ? '，已置顶' : ''}`);

  const main = document.createElement('div');
  main.className = 'project-group-main';

  const chevron = document.createElement('button');
  chevron.className = 'project-group-chevron';
  chevron.type = 'button';
  chevron.setAttribute('aria-expanded', String(!isCollapsed));
  chevron.setAttribute('aria-label', `${isCollapsed ? '展开' : '收起'}项目：${name}`);
  chevron.textContent = '▸';

  const copy = document.createElement('div');
  copy.className = 'project-group-copy';

  const nameSpan = document.createElement('span');
  nameSpan.className = 'project-group-name';
  renderSearchText(nameSpan, name, projectSearchQuery);
  nameSpan.title = name;

  const pathLine = document.createElement('div');
  pathLine.className = 'project-group-path';
  const parentPath = getProjectParentPath(project);
  pathLine.textContent = parentPath;
  if (project.path) pathLine.title = project.path;

  const gitBadge = createProjectGitBadgeElement((badgeEl) => {
    // 实时校验当前激活项目，避免 resetChatView 后旧闭包误触发打开空面板。
    const hostGroup = badgeEl.closest<HTMLElement>('.project-group');
    if (!sessionState.currentSessionId || !hostGroup?.classList.contains('active-project') || !_openGitPanel) return;
    if (window.matchMedia('(max-width: 768px), (pointer: coarse)').matches) {
      closeSidebar();
    }
    _openGitPanel();
  });

  const countBadge = document.createElement('span');
  countBadge.className = 'project-group-count';
  countBadge.textContent = String(groupSessions.length);
  countBadge.title = projectCountTitle(groupSessions.length, unreadCount);

  copy.appendChild(nameSpan);
  if (parentPath) copy.appendChild(pathLine);

  main.appendChild(chevron);
  if (flaggedCount > 0) {
    const flagBadge = document.createElement('span');
    flagBadge.className = 'project-group-flag session-item-flag';
    flagBadge.title = `该项目有 ${flaggedCount} 个已标记会话`;
    flagBadge.setAttribute('aria-hidden', 'true');
    flagBadge.innerHTML = SESSION_FLAG_ICON_MARKUP;
    main.appendChild(flagBadge);
  }
  if (isPinnedInUpdatedMode) {
    const pinBadge = document.createElement('span');
    pinBadge.className = 'project-group-pin';
    pinBadge.title = '已置顶';
    pinBadge.setAttribute('aria-hidden', 'true');
    pinBadge.innerHTML = PROJECT_PIN_ICON_MARKUP;
    main.appendChild(pinBadge);
  }
  main.appendChild(copy);
  main.appendChild(gitBadge);
  main.appendChild(countBadge);
  applyProjectGitBadgeElement(gitBadge, header, project, projectGitStatusStore.get(project.id));

  const actions = document.createElement('div');
  actions.className = 'project-group-actions';
  const createBtn = document.createElement('button');
  createBtn.className = 'project-group-create-btn';
  createBtn.title = '在此项目下新建会话';
  createBtn.type = 'button';
  createBtn.textContent = '+';
  createBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    showProjectAgentMenu(createBtn, project);
  });
  actions.appendChild(createBtn);
  const renameBtn = document.createElement('button');
  renameBtn.className = 'project-group-btn';
  renameBtn.title = '重命名';
  renameBtn.type = 'button';
  renameBtn.setAttribute('aria-label', '重命名项目');
  renameBtn.textContent = '✎';
  renameBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    startEditProjectName(header, project);
  });
  const deleteBtn = document.createElement('button');
  deleteBtn.className = 'project-group-btn';
  deleteBtn.title = '删除项目和会话';
  deleteBtn.type = 'button';
  deleteBtn.setAttribute('aria-label', '删除项目和会话');
  deleteBtn.textContent = '✕';
  deleteBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (confirm(`确定删除项目「${project.name}」及其中 ${groupSessions.length} 个会话？\n此操作不会删除本地项目文件。`)) {
      deleteProjectWithSessions(project, groupSessions, 'header_button');
    }
  });
  actions.appendChild(renameBtn);
  actions.appendChild(deleteBtn);

  const projectMoreBtn = document.createElement('button');
  projectMoreBtn.className = 'project-group-btn project-group-more-btn';
  projectMoreBtn.title = '更多操作';
  projectMoreBtn.type = 'button';
  projectMoreBtn.setAttribute('aria-label', '更多操作');
  projectMoreBtn.textContent = '⋯';
  projectMoreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const doCreate = () => showProjectAgentMenu(projectMoreBtn, project);
    const doRename = () => {
      startEditProjectName(header, project);
    };
    const doDelete = () => {
      if (confirm(`确定删除项目「${project.name}」及其中 ${groupSessions.length} 个会话？\n此操作不会删除本地项目文件。`)) {
        deleteProjectWithSessions(project, groupSessions, 'more_menu');
      }
    };
    const doMoveToFront = () => {
      send({ type: 'move_project_to_front', projectId: project.id });
    };
    // 按更新时间排序模式下将“排在最前”替换为可切换的“置顶 / 取消置顶”，默认排序沿用原有动作。
    const currentSortMode = getSidebarSortMode();
    const isPinned = Boolean(project.pinned);
    const sortMenuItem = currentSortMode === 'updated'
      ? {
        label: isPinned ? '📌 取消置顶' : '📌 置顶',
        action: () => send({ type: 'set_project_pinned', projectId: project.id, pinned: !isPinned }),
      }
      : { label: '⇧ 排在最前', action: doMoveToFront };
    const menuItems = [
      { label: '+ 新建会话', action: doCreate },
      sortMenuItem,
      { label: '✎ 重命名', action: doRename },
      { label: '✕ 删除项目和会话', danger: true, action: doDelete },
    ];
    showSidebarContextMenu(projectMoreBtn, menuItems);
  });
  actions.appendChild(projectMoreBtn);

  header.appendChild(main);
  if (actions.childElementCount) header.appendChild(actions);

  header.addEventListener('click', (event) => {
    // 折叠按钮触发的原生 click 会冒泡；重绘后把键盘焦点接回对应按钮。
    const restoreChevronFocus = event.target === chevron;
    if (isCollapsed) {
      collapsedProjects.delete(project.id);
    } else {
      collapsedProjects.add(project.id);
    }
    saveCollapsedProjects();
    renderSessionList();
    if (restoreChevronFocus) {
      findProjectGroupElement(project.id)?.querySelector<HTMLButtonElement>('.project-group-chevron')?.focus();
    }
  });
  group.appendChild(header);

  const body = document.createElement('div');
  body.className = 'project-group-body' + (isCollapsed ? ' collapsed' : '');
  if (!isCollapsed) {
    const sortedSessions = [...groupSessions].sort((a, b) => compareProjectSessions(
      a, b, sortMode, projectSessionOrder, timestampCache,
    ));
    for (const s of sortedSessions) {
      body.appendChild(buildSessionItem(s));
    }
    if (sortedSessions.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'project-group-empty';
      empty.textContent = '这个项目下还没有对话。';
      body.appendChild(empty);
    }
  }
  group.appendChild(body);
  container.appendChild(group);
}

function startEditProjectName(headerEl: HTMLElement, project: any): void {
  const nameEl = headerEl.querySelector('.project-group-name');
  const currentName = project.name || '';
  const input = document.createElement('input');
  input.className = 'session-item-edit-input';
  input.value = currentName;
  input.maxLength = 50;
  input.style.fontSize = '12px';
  input.style.fontWeight = '700';

  nameEl.replaceWith(input);
  input.focus();
  input.select();

  const actionsEl = headerEl.querySelector('.project-group-actions') as HTMLElement | null;
  if (actionsEl) actionsEl.style.display = 'none';

  function save() {
    const newName = input.value.trim();
    if (newName && newName !== currentName) {
      send({ type: 'rename_project', projectId: project.id, name: newName });
    }
    renderSessionList();
  }
  input.addEventListener('blur', save);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { input.value = currentName; input.blur(); }
  });
}

export function renderSessionList(): void {
  const sessionList = getSessionList();
  if (!sessionList) return;
  sessionTitleEditor.preserveDuringRender(sessionList, () => renderSessionListContent(sessionList));
}

/** 项目总数不变，悬停时可查看其中的未读会话数。 */
function projectCountTitle(total: number, unread: number): string {
  return `${total} 个会话${unread ? `，其中 ${unread} 个未读` : ''}`;
}

/** 只更新当前会话行和项目汇总，避免中断标题编辑或改变排序。 */
export function updateSessionUnreadPresentation(sessionId: string, hasUnread: boolean): void {
  const list = getSessionList();
  if (!list) return;
  const row = list.querySelector<HTMLElement>(`.session-item[data-id="${CSS.escape(sessionId)}"]`);
  row?.classList.toggle('has-unread', hasUnread);
  // 折叠的项目没有挂载会话行，按侧栏使用的同一组会话统计。
  const sessions = _getVisibleSessions?.() || [];
  const projectId = sessions.find(session => session.id === sessionId)?.projectId;
  if (!projectId) return;
  const group = list.querySelector<HTMLElement>(`.project-group[data-project-id="${CSS.escape(projectId)}"]`);
  if (!group) return;
  const count = sessions.filter(session => session.projectId === projectId && session.hasUnread).length;
  group.classList.toggle('has-unread', count > 0);
  if (count) group.dataset.unreadCount = String(count);
  else delete group.dataset.unreadCount;
  const badge = group.querySelector<HTMLElement>('.project-group-count');
  if (badge) badge.title = projectCountTitle(Number(group.dataset.sessionCount), count);
}

/** 列表投影与编辑生命周期分开，所有退出路径都经控制器完成恢复。 */
function renderSessionListContent(sessionList: HTMLElement): void {
  // 项目名搜索：命中项目的会话随项目保留，未命中项目及无项目会话隐藏。
  const allProjects = _getProjects?.() || [];
  const hits = new Map<object, SearchMatch>();
  const projects = filterProjectsByName(allProjects, projectSearchQuery, hits);
  const searching = projectSearchQuery.length > 0;
  const savedScrollTop = sessionList.scrollTop;
  sessionList.innerHTML = '';
  const visibleSessions = _getVisibleSessions?.() || [];
  rememberProjectSessionOrder(visibleSessions);
  const listFragment = document.createDocumentFragment();
  const hasProjects = projects.length > 0;
  const sessionTimestampCache = new Map<string, number>();
  for (const session of visibleSessions) {
    sessionTimestampCache.set(session.id, getSessionUpdatedTimestamp(session));
  }

  if (searching && projects.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'session-list-empty';
    empty.textContent = '没有匹配的项目。';
    listFragment.appendChild(empty);
    sessionList.appendChild(listFragment);
    _renderWorkspaceInsights?.();
    return;
  }

  if (visibleSessions.length === 0 && !hasProjects) {
    const empty = document.createElement('div');
    empty.className = 'session-list-empty';
    empty.textContent = '暂无会话，点击"新建/打开项目"开始。';
    listFragment.appendChild(empty);
    sessionList.appendChild(listFragment);
    _renderWorkspaceInsights?.();
    return;
  }

  if (visibleSessions.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'session-list-empty';
    empty.textContent = '当前还没有会话，你可以从下面任意项目继续新建。';
    listFragment.appendChild(empty);
  }

  const projectsById = new Map(projects.map((project) => [project.id, project]));
  const grouped = new Map<string, any[]>();
  const ungrouped: any[] = [];

  for (const s of visibleSessions) {
    // 会话必绑定项目：只按 projectId 归组。服务端已保证归属，这里不再推导虚拟项目。
    const matchedProject = findBestProjectForSession(s, projectsById);
    if (matchedProject) {
      if (!grouped.has(matchedProject.id)) grouped.set(matchedProject.id, []);
      grouped.get(matchedProject.id)!.push(s);
      continue;
    }
    ungrouped.push(s);
  }

  const groupEntries = projects.map((project) => ({
    project,
    groupSessions: grouped.get(project.id) || [],
    containsCurrentSession: (grouped.get(project.id) || []).some((session) => session.id === sessionState.currentSessionId),
    latestTimestamp: getLatestSessionTimestamp(grouped.get(project.id) || [], sessionTimestampCache),
  }));

  const mode = getSidebarSortMode();
  groupEntries.sort((a, b) => compareSearchMatches(hits.get(a.project), hits.get(b.project))
    || compareProjectGroups(a, b, mode));

  for (const entry of groupEntries) {
    renderProjectGroup(entry.project, entry.groupSessions, listFragment, sessionTimestampCache, mode);
  }
  // 搜索时隐藏无项目归属的散落会话（它们不属于任何匹配项目）。
  if (ungrouped.length > 0 && !searching) {
    const sortedUngrouped = [...ungrouped].sort((a, b) => {
      const bTs = sessionTimestampCache.get(b.id) ?? getSessionUpdatedTimestamp(b);
      const aTs = sessionTimestampCache.get(a.id) ?? getSessionUpdatedTimestamp(a);
      return bTs - aTs;
    });
    for (const session of sortedUngrouped) {
      listFragment.appendChild(buildSessionItem(session));
    }
  }
  sessionList.appendChild(listFragment);
  _renderWorkspaceInsights?.();
  sessionList.scrollTop = savedScrollTop;
}

function removeSessionLocally(session: any): void {
  const sessionId = String(session?.id || '').trim();
  if (!sessionId) return;
  const sessionAgent = normalizeAgent(session?.agent);
  if (getLastSessionForAgent(sessionAgent) === sessionId) {
    localStorage.removeItem(getAgentSessionStorageKey(sessionAgent));
  }
  if (localStorage.getItem('webcoding-session') === sessionId) localStorage.removeItem('webcoding-session');
  invalidateSessionCache(sessionId);
}

function deleteProjectWithSessions(project: any, groupSessions: any[], source: string): void {
  const sessionsToDelete = Array.isArray(groupSessions) ? groupSessions.filter((session) => session?.id) : [];
  logProjectRemoveDebug('delete_project_with_sessions', {
    source,
    projectId: project.id,
    name: project.name,
    path: project.path,
    sessionIds: sessionsToDelete.map((session) => session.id),
  });
  // 会话不得脱离项目存在：服务端在 delete_project 时级联删除会话，客户端只做本地清理与单个请求。
  for (const session of sessionsToDelete) {
    removeSessionLocally(session);
  }
  send({ type: 'delete_project', projectId: project.id });
  const selectedAgent = _getSelectedAgent?.() || 'claude';
  if (sessionsToDelete.some((session) => session.id === sessionState.currentSessionId)) {
    _resetChatView?.(selectedAgent);
  }
  renderSessionList();
}


export function highlightActiveSession(): void {
  const currentId = sessionState.currentSessionId;
  document.querySelectorAll('.session-item').forEach((el) => {
    (el as HTMLElement).classList.toggle('active', (el as HTMLElement).dataset.id === currentId);
  });
  document.querySelectorAll<HTMLElement>('.project-group').forEach((groupEl) => {
    const isActive = !!currentId && !!groupEl.querySelector(`.session-item.active`);
    groupEl.classList.toggle('active-project', isActive);
    syncProjectGitBadgeInteractivity(groupEl.querySelector<HTMLElement>('.project-group-git'), isActive);
  });
}

// ============================================================
// Sidebar open/close
// ============================================================

export function openSidebar(): void {
  const sidebar = getSidebar();
  const sidebarOverlay = getSidebarOverlay();
  if (sidebar) sidebar.classList.add('open');
  if (sidebarOverlay) sidebarOverlay.hidden = false;
}

export function closeSidebar(): void {
  const sidebar = getSidebar();
  const sidebarOverlay = getSidebarOverlay();
  if (sidebar) sidebar.classList.remove('open');
  if (sidebarOverlay) sidebarOverlay.hidden = true;
}

// ============================================================
// Sidebar swipe handlers
// ============================================================

function canCloseSidebarBySwipe(target: EventTarget | null): boolean {
  const sidebar = getSidebar();
  const sidebarOverlay = getSidebarOverlay();
  if (!window.matchMedia('(max-width: 768px), (pointer: coarse)').matches) return false;
  if (!sidebar?.classList.contains('open')) return false;
  if (!target) return false;
  if ((target as Element).closest?.('#session-list')) return false;
  return (sidebar?.contains(target as Node) || target === sidebarOverlay) ?? false;
}

export function handleSidebarSwipeStart(e: TouchEvent): void {
  if (!e.touches || e.touches.length !== 1) return;
  const touch = e.touches[0];
  if (canCloseSidebarBySwipe(e.target)) {
    sidebarSwipe = {
      startX: touch.clientX,
      startY: touch.clientY,
      active: true,
      mode: 'close',
    };
    return;
  }
  // 移动端不再支持从内容区滑动展开侧边栏，避免误触；保留按钮打开和已打开后的滑动关闭。
  sidebarSwipe = null;
}

export function handleSidebarSwipeMove(e: TouchEvent): void {
  if (!sidebarSwipe?.active || !e.touches || e.touches.length !== 1) return;
  const touch = e.touches[0];
  const deltaX = touch.clientX - sidebarSwipe.startX;
  const deltaY = touch.clientY - sidebarSwipe.startY;
  if (Math.abs(deltaY) > SIDEBAR_SWIPE_MAX_VERTICAL_DRIFT && Math.abs(deltaY) > Math.abs(deltaX)) {
    sidebarSwipe = null;
    return;
  }
  const horizontalIntent = deltaX < -12;
  if (horizontalIntent && Math.abs(deltaY) < SIDEBAR_SWIPE_MAX_VERTICAL_DRIFT) {
    e.preventDefault();
  }
}

export function clearSidebarSwipe(): void {
  sidebarSwipe = null;
}

export function handleSidebarSwipeEnd(e: TouchEvent): void {
  if (!sidebarSwipe?.active) return;
  const touch = e.changedTouches && e.changedTouches[0];
  const endX = touch ? touch.clientX : sidebarSwipe.startX;
  const endY = touch ? touch.clientY : sidebarSwipe.startY;
  const deltaX = endX - sidebarSwipe.startX;
  const deltaY = endY - sidebarSwipe.startY;
  const shouldClose = sidebarSwipe.mode === 'close' &&
    deltaX <= -SIDEBAR_SWIPE_TRIGGER &&
    Math.abs(deltaY) <= SIDEBAR_SWIPE_MAX_VERTICAL_DRIFT;
  sidebarSwipe = null;
  if (shouldClose) {
    closeSidebar();
  }
}

// ============================================================
// Sidebar resize handlers
// ============================================================

export function handleSidebarResizeStart(e: PointerEvent): void {
  const sidebar = getSidebar();
  const sidebarResizer = getSidebarResizer();
  if (!canResizeSidebar()) return;
  if (typeof e.button === 'number' && e.button !== 0) return;
  sidebarResizeState = {
    startX: e.clientX,
    startWidth: sidebar!.getBoundingClientRect().width,
  };
  document.body.classList.add('sidebar-resizing');
  if (typeof sidebarResizer?.setPointerCapture === 'function' && e.pointerId !== undefined) {
    sidebarResizer.setPointerCapture(e.pointerId);
  }
  e.preventDefault();
}

export function handleSidebarResizeMove(e: PointerEvent): void {
  if (!sidebarResizeState) return;
  const deltaX = e.clientX - sidebarResizeState.startX;
  applySidebarWidth(sidebarResizeState.startWidth + deltaX, { skipPersist: true });
}

export function handleSidebarResizeEnd(e: PointerEvent): void {
  if (!sidebarResizeState) return;
  const sidebarResizer = getSidebarResizer();
  const releasedPointerId = e?.pointerId;
  if (typeof sidebarResizer?.releasePointerCapture === 'function' && releasedPointerId !== undefined) {
    try { sidebarResizer.releasePointerCapture(releasedPointerId); } catch {}
  }
  const currentWidth = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width'), 10)
    || getSidebar()!.getBoundingClientRect().width
    || SIDEBAR_DEFAULT_WIDTH;
  applySidebarWidth(currentWidth);
  sidebarResizeState = null;
  document.body.classList.remove('sidebar-resizing');
}
