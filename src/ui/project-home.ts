import { escapeHtml, timeAgo } from '../utils';
import { getSessionUpdatedTimestamp } from './sidebar-ordering';
import { PROJECT_PIN_ICON_MARKUP, SESSION_FLAG_ICON_MARKUP } from './sidebar-icons';

type HomeProject = { id: string; name?: string; path?: string; pinned?: boolean; pinnedAt?: number };
type HomeSession = { id: string; projectId?: string; title?: string; updated?: string | number; flagged?: boolean; agent?: string; isRunning?: boolean };
type HomeSection = 'pinned' | 'flagged';
type ProjectHomeMarkupOptions = {
  projects: HomeProject[];
  sessions: HomeSession[];
  findProject: (session: HomeSession, projectsById: Map<string, HomeProject>) => HomeProject | null;
  expandedProjects?: Set<string>;
};

function compactPath(value: string): string {
  const segments = value.split(/[\\/]+/).filter(Boolean);
  return segments.length <= 3 ? value : `…/${segments.slice(-3).join('/')}`;
}

type HomeProjectGroup = {
  sessions: HomeSession[];
  latestTimestamp: number;
  latestFlaggedTimestamp: number;
  flaggedCount: number;
};

function projectMarkup(
  project: HomeProject,
  group: HomeProjectGroup,
  sessionTimestamps: Map<HomeSession, number>,
  section: HomeSection,
  expandedProjects: Set<string>,
): string {
  const projectId = escapeHtml(project.id);
  const projectName = escapeHtml(project.name || project.path || '未命名项目');
  const expanded = expandedProjects.has(`${section}:${project.id}`);
  const sessions = group.sessions;
  const flaggedCount = group.flaggedCount;
  const projectIcon = section === 'pinned'
    ? `<span class="project-home-project-icon" aria-hidden="true">${PROJECT_PIN_ICON_MARKUP}</span>`
    : `<span class="project-home-project-icon project-home-flag-icon" role="img" aria-label="${flaggedCount} 个已标记会话" title="${flaggedCount} 个已标记会话">${SESSION_FLAG_ICON_MARKUP}</span>`;
  const path = project.path
    ? `<span class="project-home-path" title="${escapeHtml(project.path)}">${escapeHtml(compactPath(project.path))}</span>`
    : '';
  const sessionList = expanded ? renderProjectSessions(sessions, section, projectId, sessionTimestamps) : '';

  return `<article class="project-home-project">
    <button type="button" class="project-home-project-toggle" data-home-project-id="${projectId}" data-home-section="${section}" aria-expanded="${expanded}" aria-controls="project-home-sessions-${section}-${projectId}" aria-label="${expanded ? '收起' : '展开'}项目：${projectName}">
      <span class="project-home-chevron" aria-hidden="true">›</span>${projectIcon}
      <span class="project-home-project-name" title="${projectName}">${projectName}</span>
      <span class="project-home-session-count">${sessions.length} 个会话</span>${path}
    </button>${sessionList}
  </article>`;
}

/** 只为展开项目生成会话行，避免大型会话集合在首页首屏做无用排序与绘制。 */
function renderProjectSessions(
  sessions: HomeSession[], section: HomeSection, projectId: string, sessionTimestamps: Map<HomeSession, number>,
): string {
  // JS 稳定排序在时间并列时保留本轮原始会话顺序。
  const orderedSessions = [...sessions].sort((a, b) => {
    if (section === 'flagged' && Boolean(a.flagged) !== Boolean(b.flagged)) return a.flagged ? -1 : 1;
    return (sessionTimestamps.get(b) || 0) - (sessionTimestamps.get(a) || 0);
  });
  const rows = orderedSessions.length
    ? orderedSessions.map((session) => {
      const title = session.title || 'Untitled';
      const flag = session.flagged
        ? `<span class="project-home-session-flag" aria-hidden="true">${SESSION_FLAG_ICON_MARKUP}</span>`
        : '';
      const updated = session.updated
        ? timeAgo(String(session.updated), { compact: true }) || '尚未更新'
        : '尚未更新';
      return `<button type="button" class="project-home-session" data-home-session-id="${escapeHtml(session.id)}" data-home-parent-id="${projectId}" data-home-section="${section}" aria-label="打开会话：${escapeHtml(title)}">
        <span class="project-home-session-title">${flag}${escapeHtml(title)}</span><time>${escapeHtml(updated)}</time>
      </button>`;
    }).join('')
    : '<p class="project-home-empty-sessions">暂无会话</p>';
  return `<div class="project-home-sessions" id="project-home-sessions-${section}-${projectId}">${rows}</div>`;
}

/** 只根据轻量项目与会话元数据构建首页，不触碰缓存消息正文。 */
export function buildProjectHomeMarkup(options: ProjectHomeMarkupOptions): string {
  const projectsById = new Map(options.projects.map((project) => [project.id, project]));
  const grouped = new Map<string, HomeProjectGroup>();
  const sessionTimestamps = new Map<HomeSession, number>();
  // 单次归组只信任现有 projectId 投影，不从路径或可见 DOM 推断项目归属。
  for (const session of options.sessions) {
    const project = options.findProject(session, projectsById);
    if (!project) continue;
    const timestamp = getSessionUpdatedTimestamp(session);
    sessionTimestamps.set(session, timestamp);
    const group = grouped.get(project.id) || {
      sessions: [], latestTimestamp: 0, latestFlaggedTimestamp: 0, flaggedCount: 0,
    };
    group.sessions.push(session);
    group.latestTimestamp = Math.max(group.latestTimestamp, timestamp);
    if (session.flagged) {
      group.flaggedCount += 1;
      group.latestFlaggedTimestamp = Math.max(group.latestFlaggedTimestamp, timestamp);
    }
    grouped.set(project.id, group);
  }

  // JS 稳定排序在时间并列时保留项目输入顺序。
  const pinnedProjects = options.projects.filter((project) => project.pinned)
    .sort((a, b) => (grouped.get(b.id)?.latestTimestamp || 0) - (grouped.get(a.id)?.latestTimestamp || 0));
  const flaggedProjects = options.projects.filter((project) => (grouped.get(project.id)?.flaggedCount || 0) > 0)
    .sort((a, b) => (grouped.get(b.id)?.latestFlaggedTimestamp || 0) - (grouped.get(a.id)?.latestFlaggedTimestamp || 0));
  const expanded = options.expandedProjects || new Set<string>();
  const sectionMarkup = (section: HomeSection, title: string, icon: string, projects: HomeProject[]) => `
    <section class="project-home-section" aria-label="${title}">
      <header class="project-home-section-header">
        <h2>${icon}<span>${title}</span></h2><span class="project-home-section-count">${projects.length}</span>
      </header>
      ${projects.length
        ? `<div class="project-home-project-list">${projects.map((project) => projectMarkup(
          project, grouped.get(project.id) || { sessions: [], latestTimestamp: 0, latestFlaggedTimestamp: 0, flaggedCount: 0 }, sessionTimestamps, section, expanded,
        )).join('')}</div>`
        : `<p class="project-home-empty">${section === 'pinned'
          ? '暂无置顶项目。侧栏切换到「按更新时间排序」后，可从项目菜单置顶项目。'
          : '暂无标记项目。打开会话「⋯」菜单并选择「标记」，即可在此快速找回。'}</p>`}
    </section>`;

  return `<div class="project-home" aria-label="项目首页">${sectionMarkup(
    'pinned', '置顶项目', PROJECT_PIN_ICON_MARKUP, pinnedProjects,
  )}${sectionMarkup('flagged', '标记项目', SESSION_FLAG_ICON_MARKUP, flaggedProjects)}</div>`;
}

export type ProjectHomeControllerOptions = Omit<ProjectHomeMarkupOptions, 'projects' | 'sessions' | 'expandedProjects'> & {
  messagesDiv: HTMLElement | null;
  getProjects: () => HomeProject[];
  getSessions: () => HomeSession[];
  getCurrentSessionId: () => string | null;
  onOpenSession: (sessionId: string) => void;
};

/** 维护首页展开状态及委托交互；切换会话始终交给现有 openSession 流程。 */
export function createProjectHomeController(options: ProjectHomeControllerOptions) {
  const expandedProjects = new Set<string>();
  let lastMarkup = '';
  const messagesDiv = options.messagesDiv;

  function markup(): string {
    return buildProjectHomeMarkup({
      projects: options.getProjects(),
      sessions: options.getSessions(),
      findProject: options.findProject,
      expandedProjects,
    });
  }

  function mountMarkup(): string {
    return `<div data-project-home-root="1" class="welcome-msg project-home-root">${markup()}</div>`;
  }

  function render(): void {
    if (!messagesDiv || options.getCurrentSessionId()) return;
    const root = messagesDiv.querySelector<HTMLElement>('[data-project-home-root]');
    // 已有首页可与错误气泡共存；首页被发送流程移除后，现存聊天消息则禁止重新挂回。
    if (!root && messagesDiv.querySelector('.msg')) return;
    const nextMarkup = markup();
    if (nextMarkup === lastMarkup && root) return;

    const activeElement = document.activeElement instanceof HTMLElement && root?.contains(document.activeElement)
      ? document.activeElement
      : null;
    const focusedProject = activeElement?.dataset.homeProjectId && activeElement?.dataset.homeSection
      ? { type: 'project' as const, projectId: activeElement.dataset.homeProjectId, section: activeElement.dataset.homeSection }
      : null;
    const focusedSession = activeElement?.dataset.homeSessionId && activeElement?.dataset.homeParentId && activeElement?.dataset.homeSection
      ? {
        type: 'session' as const,
        sessionId: activeElement.dataset.homeSessionId,
        projectId: activeElement.dataset.homeParentId,
        section: activeElement.dataset.homeSection,
      }
      : null;
    const scrollTop = messagesDiv.scrollTop;
    const homeRoot = root || document.createElement('div');
    homeRoot.dataset.projectHomeRoot = '1';
    homeRoot.className = 'welcome-msg project-home-root';
    homeRoot.innerHTML = nextMarkup;
    // 只替换自己的首页容器，聊天列表、错误提示和其他消息均由其原有控制器管理。
    if (!root) messagesDiv.appendChild(homeRoot);
    lastMarkup = nextMarkup;
    messagesDiv.scrollTop = scrollTop;

    // 仅在焦点原先位于首页控件时恢复；遍历节点并比较身份，避免把动态 ID 拼进选择器。
    if (focusedProject || focusedSession) {
      const target = focusedProject
        ? [...homeRoot.querySelectorAll<HTMLElement>('[data-home-project-id]')]
          .find((button) => button.dataset.homeProjectId === focusedProject.projectId
            && button.dataset.homeSection === focusedProject.section)
        : focusedSession
          ? [...homeRoot.querySelectorAll<HTMLElement>('[data-home-session-id]')]
            .find((button) => button.dataset.homeSessionId === focusedSession.sessionId
              && button.dataset.homeParentId === focusedSession.projectId
              && button.dataset.homeSection === focusedSession.section)
          : undefined;
      target?.focus({ preventScroll: true });
    }
  }

  function onClick(event: Event): void {
    const target = event.target;
    if (!(target instanceof Element) || !messagesDiv) return;
    const homeRoot = target.closest<HTMLElement>('[data-project-home-root]');
    if (!homeRoot || !messagesDiv.contains(homeRoot)) return;

    const sessionButton = target.closest<HTMLElement>('[data-home-session-id]');
    if (sessionButton && homeRoot.contains(sessionButton)) {
      const sessionId = sessionButton.dataset.homeSessionId;
      if (sessionId) options.onOpenSession(sessionId);
      return;
    }
    const projectButton = target.closest<HTMLElement>('[data-home-project-id]');
    if (!projectButton || !homeRoot.contains(projectButton)) return;
    const projectId = projectButton.dataset.homeProjectId;
    const section = projectButton.dataset.homeSection;
    if (!projectId || (section !== 'pinned' && section !== 'flagged')) return;
    const key = `${section}:${projectId}`;
    if (expandedProjects.has(key)) expandedProjects.delete(key);
    else expandedProjects.add(key);
    render();
  }

  messagesDiv?.addEventListener('click', onClick);
  return { markup, mountMarkup, render };
}
