import { normalizeGitPathKey, projectGitSummaryFromStatusData, type ProjectGitSummary, type ProjectGitLikeProject } from './sidebar-project-git';

/** 将分批摘要和面板详情合并为同一份项目快照。版本只在当前服务端连接内可比较。 */
export function createProjectGitSync(
  projects: () => ProjectGitLikeProject[],
  publish: (all: Record<string, ProjectGitSummary>, changed: Set<string>, detail: boolean) => void,
) {
  const cache = new Map<string, { path?: string; version: number; status: ProjectGitSummary }>();

  /** 项目移除或更换路径时丢弃旧值，局部响应不清空其他项目。 */
  function merge(statuses: Record<string, ProjectGitSummary>, versions: Record<string, number>, paths?: Record<string, string>, fromDetail = false) {
    const current = new Map(projects().map(p => [p.id, p.path]));
    const changed = new Set<string>();
    for (const [id, entry] of cache) {
      if (!current.has(id) || current.get(id) !== entry.path) {
        cache.delete(id);
        changed.add(id);
      }
    }
    for (const [id, status] of Object.entries(statuses)) {
      if (!current.has(id) || (paths && paths[id] !== current.get(id))) continue;
      const version = versions[id] ?? 0;
      if (version && (cache.get(id)?.version ?? 0) >= version) continue;
      cache.set(id, { path: current.get(id), status, version });
      changed.add(id);
    }
    if (changed.size) publish(Object.fromEntries([...cache].map(([id, entry]) => [id, entry.status])), changed, fromDetail);
  }

  /** 详情只匹配明确路径，避免误更新父目录下的独立仓库。 */
  function detail(msg: any) {
    const status = msg.success ? projectGitSummaryFromStatusData(msg.data)
      : msg.error === '当前目录不是 Git 仓库。' ? { isRepo: false } : null;
    const paths = [msg.requestedCwd, msg.cwd, msg.data?.repoRoot].filter(Boolean).map(normalizeGitPathKey);
    const ids = projects().filter(p => paths.includes(normalizeGitPathKey(p.path)) || (p.path && msg.projectPaths?.[p.id] === p.path)).map(p => p.id);
    if (ids.some(id => (cache.get(id)?.version ?? 0) > (msg.version ?? 0))) return false;
    if (!status) return true;
    merge(Object.fromEntries(ids.map(id => [id, status])), Object.fromEntries(ids.map(id => [id, msg.version])), undefined, true);
    return true;
  }

  return { merge, detail, reset: () => cache.forEach(entry => { entry.version = 0; }) };
}
