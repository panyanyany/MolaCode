/** 独立会话未读版本；hasUnread 只作为旧客户端兼容投影。 */
export type SessionReadState = { notificationVersion: number; readVersion: number; hasUnread: boolean };
type ReadMeta = { notificationVersion?: unknown; readVersion?: unknown; hasUnread?: unknown; [key: string]: unknown };

function validVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** 老数据只表达一个未读位，首次读取映射为 1/0 或 0/0。 */
export function getSessionReadState(session: ReadMeta): SessionReadState {
  const hasVersions = validVersion(session.notificationVersion) && validVersion(session.readVersion);
  const notificationVersion = hasVersions ? session.notificationVersion as number : (session.hasUnread === true ? 1 : 0);
  const readVersion = hasVersions ? session.readVersion as number : 0;
  return { notificationVersion, readVersion, hasUnread: notificationVersion > readVersion };
}

/** 只接受当前通知版内向前推进的回执，旧回执不能清除更新提醒。 */
export function markSessionRead(meta: ReadMeta, version: unknown): boolean {
  if (!validVersion(version)) return false;
  const state = getSessionReadState(meta);
  if (version > state.notificationVersion || version <= state.readVersion) return false;
  meta.notificationVersion = state.notificationVersion;
  meta.readVersion = version;
  meta.hasUnread = state.notificationVersion > version;
  return true;
}

/** 生成一个终态提醒版本。主动停止和中间态由调用方跳过。 */
export function advanceSessionNotification(meta: ReadMeta): SessionReadState {
  const state = getSessionReadState(meta);
  const notificationVersion = state.notificationVersion < Number.MAX_SAFE_INTEGER
    ? state.notificationVersion + 1 : state.notificationVersion;
  meta.notificationVersion = notificationVersion;
  meta.readVersion = state.readVersion;
  meta.hasUnread = notificationVersion > state.readVersion;
  return { notificationVersion, readVersion: state.readVersion, hasUnread: notificationVersion > state.readVersion };
}

/** SQLite 正文全量回写时合并并发元数据版本，拒绝旧对象覆盖已读回执。 */
export function reconcileSessionReadState(previous: ReadMeta, next: ReadMeta): void {
  const old = getSessionReadState(previous);
  const incoming = getSessionReadState(next);
  const notificationVersion = Math.max(old.notificationVersion, incoming.notificationVersion);
  const readVersion = Math.min(notificationVersion, Math.max(old.readVersion, incoming.readVersion));
  next.notificationVersion = notificationVersion;
  next.readVersion = readVersion;
  next.hasUnread = notificationVersion > readVersion;
}

/** 清空或截断删除提醒对应内容时，消费当前版本，旧回执不会影响后续新版本。 */
export function clearSessionUnread(meta: ReadMeta): void {
  const state = getSessionReadState(meta);
  meta.notificationVersion = state.notificationVersion;
  meta.readVersion = state.notificationVersion;
  meta.hasUnread = false;
}
