// === Sidebar Project Git Badge Model & Store ===
// 收敛侧边栏项目级 Git 摘要格式化、路径/子目录匹配、状态存储与原地 DOM 修补逻辑。

export interface ProjectGitSummary {
  isRepo?: boolean;
  branch?: string;
  ahead?: number;
  behind?: number;
  clean?: boolean;
  total?: number;
  staged?: number;
  modified?: number;
  untracked?: number;
  conflicted?: number;
}

export type ProjectGitBadgeState = 'none' | 'clean' | 'ahead' | 'dirty' | 'conflicted';

export interface ProjectGitBadgeView {
  visible: boolean;
  state: ProjectGitBadgeState;
  text: string;
  title: string;
}

export interface ProjectGitLikeProject {
  id: string;
  name?: string;
  path?: string;
}

export interface ProjectGitStatusResultInput {
  cwd?: string | null;
  requestedCwd?: string | null;
  repoRoot?: string | null;
  success: boolean;
  data?: any;
  error?: string | null;
}

const GIT_BRANCH_ICON_MARKUP =
  '<svg class="project-group-git-icon" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<line x1="6" y1="3" x2="6" y2="15"/>'
  + '<circle cx="18" cy="6" r="3"/>'
  + '<circle cx="6" cy="18" r="3"/>'
  + '<path d="M18 9a9 9 0 0 1-9 9"/>'
  + '</svg>';

/** 将非负整数规范化为有效计数，避免异常字段污染徽标显示。 */
function toCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 规范化路径用于跨平台比较（统一斜杠、去尾斜杠、Windows 盘符路径小写化）。 */
export function normalizeGitPathKey(rawPath: unknown): string {
  if (!rawPath) return '';
  let normalized = String(rawPath).trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return '/';
  if (/^[A-Za-z]:(\/|$)/.test(normalized)) {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

/** 判断 childPath 是否与 parentPath 相同或位于其子目录内。 */
function isSameOrSubpath(childPath: string, parentPath: string): boolean {
  if (!childPath || !parentPath) return false;
  if (childPath === parentPath) return true;
  if (parentPath === '/') return childPath.startsWith('/');
  return childPath.startsWith(`${parentPath}/`);
}

/** 根据单项目 git status 回执中的路径与仓库根，匹配所有受影响的侧边栏项目。 */
export function matchProjectsForGitStatus<T extends ProjectGitLikeProject>(
  projects: T[],
  targets: { cwd?: string | null; requestedCwd?: string | null; repoRoot?: string | null },
): T[] {
  const exactTargets = new Set(
    [targets.cwd, targets.requestedCwd, targets.repoRoot]
      .map((item) => normalizeGitPathKey(item))
      .filter(Boolean),
  );
  const repoRootKey = normalizeGitPathKey(targets.repoRoot);
  if (exactTargets.size === 0 && !repoRootKey) return [];

  return (Array.isArray(projects) ? projects : []).filter((project) => {
    const projectKey = normalizeGitPathKey(project?.path);
    if (!projectKey) return false;
    if (exactTargets.has(projectKey)) return true;
    // 同仓 monorepo 子目录项目共享同一 repoRoot，仓库状态更新时一并同步。
    if (repoRootKey && isSameOrSubpath(projectKey, repoRootKey)) return true;
    return false;
  });
}

/** 根据单项目 git status 响应构造统一的侧边栏摘要对象。 */
export function projectGitSummaryFromStatusData(data: any): ProjectGitSummary | null {
  if (!data || typeof data !== 'object') return null;
  const summary = data.summary && typeof data.summary === 'object' ? data.summary : {};
  const total = toCount(summary.total ?? (Array.isArray(data.files) ? data.files.length : 0));
  return {
    isRepo: true,
    branch: typeof data.branch === 'string' ? data.branch : '',
    ahead: toCount(data.ahead),
    behind: toCount(data.behind),
    clean: total === 0 && data.clean !== false,
    total,
    staged: toCount(summary.staged),
    modified: toCount(summary.modified),
    untracked: toCount(summary.untracked),
    conflicted: toCount(summary.conflicted),
  };
}

/**
 * 计算顶栏 Git 徽标应展示的变更文件总数，与侧栏项目徽标保持同一 summary.total 口径，
 * 避免同时处于 staged + modified（MM）的文件被重复计数或遗漏冲突文件。
 */
export function resolveGitBadgeCount(summary: {
  total?: number;
  staged?: number;
  modified?: number;
  untracked?: number;
  conflicted?: number;
} | null | undefined): number {
  if (!summary) return 0;
  if (typeof summary.total === 'number' && Number.isFinite(summary.total)) {
    return Math.max(0, Math.floor(summary.total));
  }
  return Math.max(
    0,
    (summary.staged || 0) + (summary.modified || 0) + (summary.untracked || 0) + (summary.conflicted || 0),
  );
}

/**
 * 将批量 projects_git_status 中当前项目的摘要合并到当前 gitState.status。
 * 返回 changed 与是否需要静默拉取完整文件列表，便于在纯 Node 环境下直接单测。
 */
export function mergeProjectSummaryIntoGitStatus(
  prev: any,
  summary: ProjectGitSummary | null | undefined,
  currentCwd: string | null | undefined,
): { changed: boolean; nextStatus: any; shouldRefreshFiles: boolean } {
  if (!summary) return { changed: false, nextStatus: prev, shouldRefreshFiles: false };
  if (!summary.isRepo) {
    return prev
      ? { changed: true, nextStatus: null, shouldRefreshFiles: false }
      : { changed: false, nextStatus: null, shouldRefreshFiles: false };
  }

  const nextSummary = {
    total: toCount(summary.total),
    staged: toCount(summary.staged),
    modified: toCount(summary.modified),
    untracked: toCount(summary.untracked),
    conflicted: toCount(summary.conflicted),
  };
  const nextBranch = typeof summary.branch === 'string' ? summary.branch : '';
  const nextAhead = toCount(summary.ahead);
  const nextBehind = toCount(summary.behind);
  const nextClean = nextSummary.total === 0 && summary.clean !== false;

  const prevSummary = prev?.summary;
  const changed = !prev
    || prev.branch !== nextBranch
    || (prev.ahead || 0) !== nextAhead
    || (prev.behind || 0) !== nextBehind
    || (prevSummary?.total || 0) !== nextSummary.total
    || (prevSummary?.staged || 0) !== nextSummary.staged
    || (prevSummary?.modified || 0) !== nextSummary.modified
    || (prevSummary?.untracked || 0) !== nextSummary.untracked
    || (prevSummary?.conflicted || 0) !== nextSummary.conflicted;

  if (!changed) return { changed: false, nextStatus: prev, shouldRefreshFiles: false };

  const nextStatus = {
    ...(prev || {}),
    cwd: prev?.cwd || currentCwd || null,
    branch: nextBranch || prev?.branch || 'HEAD',
    ahead: nextAhead,
    behind: nextBehind,
    clean: nextClean,
    summary: nextSummary,
    files: nextClean ? [] : (Array.isArray(prev?.files) ? prev.files : []),
  };
  return { changed: true, nextStatus, shouldRefreshFiles: !nextClean };
}

/** 构造项目级悬停提示文案，帮助一眼确认分支与待提交/待推送明细。 */
function buildProjectGitTooltip(summary: ProjectGitSummary): string {
  const parts: string[] = [];
  const branch = String(summary.branch || '').trim();
  if (branch) parts.push(`分支 ${branch}`);

  const total = toCount(summary.total);
  const conflicted = toCount(summary.conflicted);
  const staged = toCount(summary.staged);
  const modified = toCount(summary.modified);
  const untracked = toCount(summary.untracked);
  const ahead = toCount(summary.ahead);
  const behind = toCount(summary.behind);

  if (conflicted > 0) {
    parts.push(`存在 ${conflicted} 项冲突（共 ${total || conflicted} 项变更）`);
  } else if (total > 0) {
    const details: string[] = [];
    if (staged > 0) details.push(`已暂存 ${staged}`);
    if (modified > 0) details.push(`修改 ${modified}`);
    if (untracked > 0) details.push(`未跟踪 ${untracked}`);
    parts.push(`待提交 ${total} 项${details.length ? `（${details.join('，')}）` : ''}`);
  } else {
    parts.push('工作区干净');
  }

  if (ahead > 0) parts.push(`待推送 ↑${ahead}`);
  if (behind > 0) parts.push(`落后 ↓${behind}`);
  return parts.join(' · ');
}

/**
 * 计算侧边栏项目头部的 Git 状态徽标视图。
 * 优先级：冲突 > 待提交变更 > 待推送提交 > 干净（静默隐藏，让需提交项目更醒目）。
 */
export function formatProjectGitBadge(summary: ProjectGitSummary | null | undefined): ProjectGitBadgeView {
  if (!summary || !summary.isRepo) {
    return { visible: false, state: 'none', text: '', title: '' };
  }

  const total = toCount(summary.total);
  const conflicted = toCount(summary.conflicted);
  const ahead = toCount(summary.ahead);
  const title = buildProjectGitTooltip(summary);

  if (conflicted > 0) {
    return {
      visible: true,
      state: 'conflicted',
      text: `!${total || conflicted}`,
      title,
    };
  }
  if (total > 0) {
    return {
      visible: true,
      state: 'dirty',
      text: String(total),
      title,
    };
  }
  if (ahead > 0) {
    return {
      visible: true,
      state: 'ahead',
      text: `↑${ahead}`,
      title,
    };
  }
  return {
    visible: false,
    state: 'clean',
    text: '',
    title,
  };
}

/** 同步徽标的可交互语义（仅当前激活项目且可见时可键盘聚焦并触发打开 Git 面板）。 */
export function syncProjectGitBadgeInteractivity(badgeEl: HTMLElement | null, interactive: boolean): void {
  if (!badgeEl) return;
  const enabled = interactive && !badgeEl.hidden;
  if (enabled) {
    badgeEl.setAttribute('role', 'button');
    badgeEl.tabIndex = 0;
  } else {
    badgeEl.removeAttribute('role');
    badgeEl.removeAttribute('tabindex');
  }
}

/** 将项目 Git 状态摘要同步到单个分组头部徽标与提示文案。 */
export function applyProjectGitBadgeElement(
  badgeEl: HTMLElement | null,
  headerEl: HTMLElement | null,
  project: ProjectGitLikeProject | null,
  summary: ProjectGitSummary | null | undefined,
): void {
  const view = formatProjectGitBadge(summary);
  const groupEl = headerEl?.closest('.project-group') as HTMLElement | null;
  const isActiveProject = !!groupEl?.classList.contains('active-project');
  if (badgeEl) {
    badgeEl.hidden = !view.visible;
    badgeEl.dataset.gitState = view.state;
    const textEl = badgeEl.querySelector<HTMLElement>('.project-group-git-text');
    if (textEl) {
      textEl.textContent = view.text;
    } else {
      badgeEl.textContent = view.text;
    }
    badgeEl.title = view.title;
    badgeEl.setAttribute('aria-label', view.title || '');
    syncProjectGitBadgeInteractivity(badgeEl, isActiveProject);
  }
  if (groupEl) {
    groupEl.classList.toggle('has-git-dirty', view.state === 'dirty');
    groupEl.classList.toggle('has-git-conflicted', view.state === 'conflicted');
    groupEl.classList.toggle('has-git-ahead', view.state === 'ahead');
  }
  if (headerEl) {
    const baseTip = project?.path || project?.name || '';
    headerEl.title = view.title ? (baseTip ? `${baseTip}\n${view.title}` : view.title) : baseTip;
  }
}

/** 构造侧边栏项目头部的 Git 徽标节点，支持点击与 Enter/Space 键盘激活。 */
export function createProjectGitBadgeElement(onActivate: (badgeEl: HTMLElement) => void): HTMLElement {
  const gitBadge = document.createElement('span');
  gitBadge.className = 'project-group-git';
  gitBadge.hidden = true;
  gitBadge.innerHTML = `${GIT_BRANCH_ICON_MARKUP}<span class="project-group-git-text"></span>`;
  gitBadge.addEventListener('click', (e) => {
    if (gitBadge.getAttribute('role') !== 'button') return;
    e.stopPropagation();
    onActivate(gitBadge);
  });
  gitBadge.addEventListener('keydown', (e) => {
    if (gitBadge.getAttribute('role') !== 'button') return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    onActivate(gitBadge);
  });
  return gitBadge;
}

/** 管理侧边栏项目级 Git 状态缓存与原地 DOM 修补，不触发整棵侧栏重绘。 */
export function createProjectGitStatusStore() {
  const statuses = new Map<string, ProjectGitSummary>();

  function patchGroupElements(container: ParentNode | null, projects: ProjectGitLikeProject[], targetIds?: Set<string>): void {
    if (!container) return;
    const projectsById = new Map(projects.map((project) => [project.id, project]));
    for (const groupEl of Array.from(container.querySelectorAll<HTMLElement>('.project-group'))) {
      const projectId = groupEl.dataset.projectId || '';
      if (!projectId) continue;
      if (targetIds && !targetIds.has(projectId)) continue;
      applyProjectGitBadgeElement(
        groupEl.querySelector<HTMLElement>('.project-group-git'),
        groupEl.querySelector<HTMLElement>('.project-group-header'),
        projectsById.get(projectId) || null,
        statuses.get(projectId),
      );
    }
  }

  return {
    get(projectId: string): ProjectGitSummary | undefined {
      return statuses.get(projectId);
    },
    setAll(nextStatuses: Record<string, ProjectGitSummary> | null | undefined, container: ParentNode | null, projects: ProjectGitLikeProject[]): void {
      statuses.clear();
      if (nextStatuses && typeof nextStatuses === 'object') {
        for (const [projectId, summary] of Object.entries(nextStatuses)) {
          if (projectId && summary && typeof summary === 'object') {
            statuses.set(projectId, summary);
          }
        }
      }
      patchGroupElements(container, projects);
    },
    updateByStatusResult(projects: ProjectGitLikeProject[], container: ParentNode | null, input: ProjectGitStatusResultInput): void {
      let summary: ProjectGitSummary | null = null;
      if (input.success) {
        summary = projectGitSummaryFromStatusData(input.data);
      } else if (typeof input.error === 'string' && input.error.includes('不是 Git 仓库')) {
        // 仓库 .git 被移除时显式清掉旧缓存，避免侧栏残留陈旧脏状态。
        summary = { isRepo: false };
      }
      if (!summary) return;
      const matched = matchProjectsForGitStatus(projects, {
        cwd: input.cwd || input.data?.cwd || null,
        requestedCwd: input.requestedCwd || input.data?.requestedCwd || null,
        repoRoot: input.repoRoot || input.data?.repoRoot || null,
      });
      if (matched.length === 0) return;
      const targetIds = new Set<string>();
      for (const project of matched) {
        statuses.set(project.id, summary);
        targetIds.add(project.id);
      }
      patchGroupElements(container, projects, targetIds);
    },
  };
}
