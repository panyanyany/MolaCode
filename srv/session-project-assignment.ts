type SessionProjectAssignment = {
  cwd?: unknown;
  projectId?: unknown;
};

type NormalizeProjectPathKey = (value: unknown) => string;

type EnsureProjectForPath = (rawPath: unknown) => { project?: { id?: unknown } } | null | undefined;

/**
 * 会话必绑定项目：无 `projectId` 且有 cwd 时，按精确路径命中已有项目或自动新建并回写。
 * 无 cwd / 已有 projectId 时不动，交给调用方（导入路径据此拒绝）。
 * 返回是否发生了绑定。
 */
export function bindSessionToProject(
  session: SessionProjectAssignment | null | undefined,
  ensureProjectForPath: EnsureProjectForPath | null | undefined,
  normalizeProjectPathKey: NormalizeProjectPathKey | null | undefined,
): boolean {
  if (!session || typeof session !== 'object' || session.projectId) return false;
  const cwd = normalizeProjectPathKey?.(session.cwd);
  if (!session.cwd || !cwd) return false;
  const ensured = ensureProjectForPath?.(session.cwd);
  const projectId = ensured?.project?.id;
  if (!projectId) return false;
  session.projectId = String(projectId);
  return true;
}
