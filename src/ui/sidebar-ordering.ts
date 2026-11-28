/** 排序比较器不依赖浏览器常量，便于独立验证同名与数字项目名。 */
const SESSION_LIST_COLLATOR = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export type SidebarSortMode = 'default' | 'updated';
export const SIDEBAR_SORT_STORAGE_KEY = 'webcoding-sidebar-sort';
type SessionUpdate = { updated?: string | number };
type ProjectGroup = {
  project: { name?: string; sortPriority?: number };
  groupSessions: unknown[];
  latestTimestamp: number;
};

/** 浏览器偏好只接受已有模式；缺省和旧值均保持原排序。 */
export function normalizeSidebarSortMode(value: unknown): SidebarSortMode {
  return value === 'updated' ? 'updated' : 'default';
}

/** 与其他侧边栏偏好一致，保存于当前浏览器，不修改服务端项目优先级。 */
export function getSidebarSortMode(): SidebarSortMode {
  return normalizeSidebarSortMode(localStorage.getItem(SIDEBAR_SORT_STORAGE_KEY));
}

/** 时间异常按未更新处理，避免 NaN 破坏比较器。 */
export function getSessionUpdatedTimestamp(session: SessionUpdate): number {
  const next = new Date(session?.updated || 0).getTime();
  return Number.isFinite(next) ? next : 0;
}

/** 项目更新时间由所属会话推导，复用本轮渲染缓存，避免重复解析时间。 */
export function getLatestSessionTimestamp(sessions: Array<SessionUpdate & { id?: string }>, cache: Map<string, number> | null = null): number {
  return sessions.reduce((latest, session) => Math.max(latest, cache?.get(session.id) ?? getSessionUpdatedTimestamp(session)), 0);
}

/** 默认规则完整保留；更新时间模式先比较时间，同时间才沿用旧规则。 */
export function compareProjectGroups(a: ProjectGroup, b: ProjectGroup, mode: SidebarSortMode): number {
  if (mode === 'updated' && a.latestTimestamp !== b.latestTimestamp) return b.latestTimestamp - a.latestTimestamp;
  const priority = (group: ProjectGroup) => Number.isFinite(Number(group.project.sortPriority)) ? Number(group.project.sortPriority) : 0;
  const difference = priority(b) - priority(a);
  if (difference) return difference;
  if (!!a.groupSessions.length !== !!b.groupSessions.length) return a.groupSessions.length ? -1 : 1;
  return SESSION_LIST_COLLATOR.compare(a.project.name || '', b.project.name || '');
}

/** 更新时间相同仍保持当前会话顺序；默认模式不因运行中更新而跳动。 */
export function compareProjectSessions(
  a: SessionUpdate & { id?: string }, b: SessionUpdate & { id?: string },
  mode: SidebarSortMode, order: Map<string, number>, cache: Map<string, number>,
): number {
  if (mode === 'updated') {
    const difference = (cache.get(b.id) ?? getSessionUpdatedTimestamp(b)) - (cache.get(a.id) ?? getSessionUpdatedTimestamp(a));
    if (difference) return difference;
  }
  return (order.get(String(a.id || '').trim()) ?? Number.MAX_SAFE_INTEGER)
    - (order.get(String(b.id || '').trim()) ?? Number.MAX_SAFE_INTEGER);
}
