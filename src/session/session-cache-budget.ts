import { sessionState } from '../state';
import {
  SESSION_CACHE_LIMIT,
  SESSION_CACHE_MAX_ENTRY_WEIGHT,
  SESSION_CACHE_MAX_WEIGHT,
  SESSION_INITIAL_PRELOAD_LIMIT,
  SESSION_PREVIEW_CACHE_LIMIT,
  SESSION_PREVIEW_CACHE_MAX_WEIGHT,
} from '../constants';
import type { SessionCacheEntry } from './session-cache-types';
import { logSessionLoadDebug } from '../ui/session-debug';

/**
 * 构建会话列表活跃顺序索引：用于预览区按“列表最热优先”保留，
 * 避免后台分批扫描时后到达的冷门会话把先到达的热门会话挤出内存（Scan Pollution）。
 */
function buildSessionRecencyRank(): Map<string, number> {
  const rank = new Map<string, number>();
  const list = Array.isArray(sessionState.sessions) ? sessionState.sessions : [];
  list.forEach((session, index) => {
    const id = typeof session?.id === 'string' ? session.id : '';
    if (id && !rank.has(id)) rank.set(id, index);
  });
  return rank;
}

function prunePool(
  entries: Array<[string, SessionCacheEntry]>,
  maxCount: number,
  maxWeight: number,
  maxEntryWeight: number,
): void {
  let weight = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const [id, entry] = entries[index];
    const reason = entry.weight > maxEntryWeight ? 'entry-weight'
      : index >= maxCount ? 'entry-count'
        : weight + entry.weight > maxWeight ? 'total-weight' : null;
    if (reason) {
      sessionState.sessionCache.delete(id);
      logSessionLoadDebug('session-cache:memory-evicted', {
        sessionId: id,
        reason,
        weight: entry.weight,
        pool: entry.contentAuthority === 'lossy' ? 'preview' : 'authoritative',
      });
    } else {
      weight += entry.weight;
    }
  }
}

/**
 * 分层扫描抗性缓存（Segmented LRU）：
 * - 保护区：当前会话 / 正在打开的会话永不淘汰；
 * - 权威区（authoritative）：用户真实打开的正文工作集，按最近访问时间（lastUsed）淘汰，不受后台预览扫描挤压；
 * - 预览区（lossy）：侧边栏预取的裁剪预览，独立小配额，按会话列表活跃顺序优先保留最热门会话。
 */
export function pruneSessionMemoryCache(openingId?: string): void {
  const protectedIds = new Set([sessionState.currentSessionId, sessionState.activeSessionLoad?.sessionId, openingId]);
  const authoritativeEntries: Array<[string, SessionCacheEntry]> = [];
  const previewEntries: Array<[string, SessionCacheEntry]> = [];

  for (const pair of sessionState.sessionCache) {
    const [id, entry] = pair;
    if (protectedIds.has(id)) continue;
    if (entry.contentAuthority === 'lossy') {
      previewEntries.push(pair);
    } else {
      authoritativeEntries.push(pair);
    }
  }

  authoritativeEntries.sort((a, b) => b[1].lastUsed - a[1].lastUsed);
  prunePool(authoritativeEntries, SESSION_CACHE_LIMIT, SESSION_CACHE_MAX_WEIGHT, SESSION_CACHE_MAX_ENTRY_WEIGHT);

  // 预览区采用两段式保留：
  // 1) 前 SESSION_INITIAL_PRELOAD_LIMIT（20）个全局最热会话按列表排名常驻保护，避免被后续扫描挤出；
  // 2) 其余槽位（12 个）按 lastUsed 降序 LRU 保留，确保用户悬停/聚焦预取的冷门会话写入后不会被静态排名当场淘汰。
  const recencyRank = buildSessionRecencyRank();
  const pinnedHotPreviews: Array<[string, SessionCacheEntry]> = [];
  const intentLruPreviews: Array<[string, SessionCacheEntry]> = [];
  for (const pair of previewEntries) {
    const rank = recencyRank.get(pair[0]);
    if (rank !== undefined && rank < SESSION_INITIAL_PRELOAD_LIMIT) {
      pinnedHotPreviews.push(pair);
    } else {
      intentLruPreviews.push(pair);
    }
  }
  pinnedHotPreviews.sort((a, b) => (recencyRank.get(a[0]) ?? 0) - (recencyRank.get(b[0]) ?? 0));
  intentLruPreviews.sort((a, b) => b[1].lastUsed - a[1].lastUsed);
  prunePool(
    [...pinnedHotPreviews, ...intentLruPreviews],
    SESSION_PREVIEW_CACHE_LIMIT,
    SESSION_PREVIEW_CACHE_MAX_WEIGHT,
    SESSION_CACHE_MAX_ENTRY_WEIGHT,
  );
}
