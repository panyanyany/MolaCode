// @ts-nocheck

import path from 'node:path';
import crypto from 'node:crypto';

export function setupProjects(deps) {
  const {
    projectsConfigPath,
    readCachedJsonConfig,
    writeCachedJsonConfig,
    broadcastProjectsConfig,
  } = deps;

  function loadProjectsConfig() {
    const cached = readCachedJsonConfig(projectsConfigPath);
    if (cached && Array.isArray(cached.projects)) return cached;
    const empty = { projects: [] };
    writeCachedJsonConfig(projectsConfigPath, empty);
    return empty;
  }

  function writeProjects(projects) {
    const next = Array.isArray(projects) ? projects : [];
    writeCachedJsonConfig(projectsConfigPath, { projects: next });
    broadcastProjectsConfig(next);
  }

  /**
   * 确保某目录对应一个项目（会话必绑定项目）：按精确路径命中已有项目则复用，
   * 否则新建（名称取路径末段）并落盘广播。路径为空返回 null。
   * 错误示范：用父子路径匹配——会把子目录 cwd 也吞进父项目，违反 D8 的精确匹配约定。
   */
  function ensureProjectForPath(rawPath) {
    const trimmed = String(rawPath || '').trim();
    if (!trimmed) return null;
    const normalized = path.resolve(trimmed);
    const projects = loadProjectsConfig().projects || [];
    const existing = projects.find((project) => path.resolve(String(project?.path || '').trim()) === normalized);
    if (existing) return { project: existing, created: false };
    const project = {
      id: crypto.randomUUID(),
      name: path.basename(normalized) || normalized,
      path: normalized,
    };
    writeProjects([...projects, project]);
    return { project, created: true };
  }

  /** 统一读取配置、定位目标项目、执行变更并持久化广播，避免多处写盘分支漂移。 */
  function updateProjectAndBroadcast(projectId, sourceProjects, mutate) {
    const config = sourceProjects ? null : loadProjectsConfig();
    const projects = Array.isArray(sourceProjects)
      ? [...sourceProjects]
      : (Array.isArray(config?.projects) ? [...config.projects] : []);
    const index = projects.findIndex((project) => String(project?.id || '') === String(projectId));
    if (index < 0) return false;
    const nextProject = mutate(projects[index], projects);
    if (!nextProject) return false;
    projects[index] = nextProject;
    writeCachedJsonConfig(projectsConfigPath, { projects });
    broadcastProjectsConfig(projects);
    return true;
  }

  /** 计算单调递增时间戳字段值，确保同毫秒连续操作仍保持最新者优先。 */
  function nextMonotonicTimestamp(projects, field) {
    const max = projects.reduce((currentMax, project) => {
      const value = Number(project?.[field] || 0);
      return Number.isFinite(value) && value > currentMax ? value : currentMax;
    }, 0);
    return Math.max(Date.now(), max + 1);
  }

  // 统一处理项目排序、持久化和已认证客户端同步。
  function promoteProjectToFront(projectId, sourceProjects = null) {
    return updateProjectAndBroadcast(projectId, sourceProjects, (project, projects) => ({
      ...project,
      sortPriority: nextMonotonicTimestamp(projects, 'sortPriority'),
    }));
  }

  /**
   * 设置或取消项目置顶状态（仅用于按更新时间排序模式），持久化后广播到所有已认证客户端。
   * 保留原有 sortPriority，避免切回默认排序时丢失手动优先级。
   */
  function setProjectPinned(projectId, pinned, sourceProjects = null) {
    if (typeof pinned !== 'boolean') return false;
    return updateProjectAndBroadcast(projectId, sourceProjects, (project, projects) => {
      if (pinned) {
        return {
          ...project,
          pinned: true,
          // 计算递增 pinnedAt，保证同时间下后置顶的项目排在前面。
          pinnedAt: nextMonotonicTimestamp(projects, 'pinnedAt'),
        };
      }
      const nextProject = { ...project };
      delete nextProject.pinned;
      delete nextProject.pinnedAt;
      return nextProject;
    });
  }

  return {
    loadProjectsConfig,
    ensureProjectForPath,
    promoteProjectToFront,
    setProjectPinned,
  };
}
