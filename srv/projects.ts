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

  // 统一处理项目排序、持久化和已认证客户端同步。
  function promoteProjectToFront(projectId, sourceProjects = null) {
    const config = sourceProjects ? null : loadProjectsConfig();
    const projects = Array.isArray(sourceProjects)
      ? sourceProjects
      : (Array.isArray(config?.projects) ? [...config.projects] : []);
    const index = projects.findIndex((project) => String(project?.id || '') === String(projectId));
    if (index < 0) return false;
    const maxPriority = projects.reduce((max, project) => {
      const priority = Number(project?.sortPriority || 0);
      return Number.isFinite(priority) && priority > max ? priority : max;
    }, 0);
    projects[index] = {
      ...projects[index],
      sortPriority: Math.max(Date.now(), maxPriority + 1),
    };
    writeCachedJsonConfig(projectsConfigPath, { projects });
    broadcastProjectsConfig(projects);
    return true;
  }

  return {
    loadProjectsConfig,
    ensureProjectForPath,
    promoteProjectToFront,
  };
}
