type PermissionMode = { mode: string; permissionModeRevision: number };
const confirmedModes = new Map<string, PermissionMode>();

/** 只比较权限版本，回显不能提升正文版本或 HTTP validator。 */
export function rememberSessionPermissionMode(sessionId: string, mode: string, revision: unknown): boolean {
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return false;
  if ((confirmedModes.get(sessionId)?.permissionModeRevision ?? -1) > revision) return false;
  confirmedModes.set(sessionId, { mode, permissionModeRevision: revision });
  return true;
}

/** 正文快照可能先于权限保存生成，必须合并最新已知的会话权限。 */
export function resolveSessionPermissionMode(snapshot: { sessionId: string; agent?: string; mode?: string; permissionModeRevision?: number }) {
  const mode = snapshot.mode || (snapshot.agent === 'agy' ? 'default' : 'yolo');
  if (snapshot.agent !== 'agy') return { mode };
  rememberSessionPermissionMode(snapshot.sessionId, mode, snapshot.permissionModeRevision);
  return confirmedModes.get(snapshot.sessionId) ?? { mode };
}

/** 认证切换时清空确认，列表刷新时只保留仍存在的会话。 */
export function retainSessionPermissionModes(sessionIds: ReadonlySet<string> = new Set()): void {
  for (const id of confirmedModes.keys()) {
    if (!sessionIds.has(id)) confirmedModes.delete(id);
  }
}
