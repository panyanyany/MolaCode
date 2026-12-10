/** Snapshot projection 标记：这类快照服务于低载荷同步，不是完整导出事实。 */
export const SNAPSHOT_PROJECTIONS = ['preview', 'turn_start_tail', 'turn_terminal_tail'] as const;

export type SnapshotProjection = typeof SNAPSHOT_PROJECTIONS[number];

/** 只接受显式登记的 projection，避免协议字段被任意字符串放大。 */
export function normalizeSnapshotProjection(value: unknown): SnapshotProjection | null {
  return typeof value === 'string' && (SNAPSHOT_PROJECTIONS as readonly string[]).includes(value)
    ? value as SnapshotProjection
    : null;
}

/** 是否为非有损的尾部窗口投影（启动尾窗或终态尾窗，正文完整但仅含最新窗口）。 */
export function isTailWindowProjection(projection: SnapshotProjection | null | undefined): boolean {
  return projection === 'turn_start_tail' || projection === 'turn_terminal_tail';
}

export function isProjectedSnapshot(snapshot: unknown): boolean {
  return normalizeSnapshotProjection((snapshot as { projection?: unknown } | null)?.projection) !== null;
}
