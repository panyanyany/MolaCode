// 快照写入权威策略：所有「快照能否写消息正文 / 能否认领完整」的判断都必须先经过这里。
//
// 背景：会话快照有多个来源（HTTP 权威加载、有序事件、侧边栏 preview、turn_start_tail / turn_terminal_tail 尾窗），
// 每个来源的「可信度」不同。历史上这些语义分散在 history-window-policy、history-window-merge、
// snapshot-sequence、cache.normalizeSessionSnapshot 四处各自解释，导致新增一种 projection 时漏掉某个入口，
// 例如 preview 的低保真正文覆盖完整缓存。
//
// 这里把「来源 → 权威级别 → 允许的写入动作」收敛为唯一解析器，其余模块只消费它的结论。
import { isTailWindowProjection, normalizeSnapshotProjection, type SnapshotProjection } from './snapshot-projection';

export interface SnapshotWriteSnapshot {
  sessionId?: string;
  messages?: unknown[];
  historyPending?: boolean;
  historyBuffered?: number;
  historyTotal?: number;
  historyRemaining?: number;
  authoritative?: boolean;
  replaceMessages?: boolean;
  projection?: unknown;
  complete?: boolean;
  [key: string]: unknown;
}

/**
 * 快照权威级别：
 * - authoritative：服务端要求整体替换窗口（authoritative / replaceMessages），可覆盖缓存。
 * - window：运行/终态尾部窗口（turn_start_tail / turn_terminal_tail），正文完整但只是窗口，可与长缓存对齐合并。
 * - lossy：低载荷投影（preview），正文被裁剪，永远不能写回消息正文。
 * - plain：普通快照，按窗口长度/进度决定保留还是替换。
 */
export type SnapshotAuthority = 'authoritative' | 'window' | 'lossy' | 'plain';

export interface SnapshotWritePolicy {
  authority: SnapshotAuthority;
  projection: SnapshotProjection | null;
  /** 服务端要求整体替换消息窗口；任何缓存回填都必须停用。 */
  replaceMessages: boolean;
  /** 正文可能被裁剪；禁止写回消息正文，也不能认领为完整快照。 */
  lossyContent: boolean;
  /** 该快照自身是否具备「完整权威」资格（仍受 pending 缺口约束）。 */
  completeCandidate: boolean;
}

/** 唯一权威解析入口：纯函数，不读取缓存、不修改状态。 */
export function resolveSnapshotWritePolicy(
  snapshot: SnapshotWriteSnapshot | null | undefined,
): SnapshotWritePolicy {
  const projection = normalizeSnapshotProjection(snapshot?.projection);
  const replaceMessages = snapshot?.authoritative === true || snapshot?.replaceMessages === true;
  // preview 是唯一正文被裁剪的投影；turn_start_tail / turn_terminal_tail 只是窗口，正文仍完整。
  const lossyContent = projection === 'preview';
  const authority: SnapshotAuthority = replaceMessages
    ? 'authoritative'
    : lossyContent
      ? 'lossy'
      : isTailWindowProjection(projection)
        ? 'window'
        : 'plain';
  // lossy 投影即使条数齐全也不能冒充完整权威快照，否则 weak 缓存会被判 strong 而跳过权威加载。
  // 错误示范：用 `!historyPending` 单独判定 complete，会把 preview 的截断正文当成完整事实。
  const completeCandidate = !lossyContent;
  return { authority, projection, replaceMessages, lossyContent, completeCandidate };
}

/**
 * 内容权威（对话正文是否可信）这一不变量的唯一判据，供缓存条目、disposition、条件请求消费。
 * 与四分级的 SnapshotAuthority 不同，这里只回答「正文能不能当作完整事实」：
 * preview（lossy）以外的投影——包括 turn_start_tail / turn_terminal_tail 窗口——正文都完整可信。
 */
export type ContentAuthority = 'authoritative' | 'lossy';

export function resolveContentAuthority(
  snapshot: SnapshotWriteSnapshot | null | undefined,
): ContentAuthority {
  return resolveSnapshotWritePolicy(snapshot).lossyContent ? 'lossy' : 'authoritative';
}
