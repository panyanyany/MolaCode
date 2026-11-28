import { sessionState } from '../state';
import { SESSION_CACHE_LIMIT, SESSION_CACHE_MAX_ENTRY_WEIGHT, SESSION_CACHE_MAX_WEIGHT } from '../constants';
import { logSessionLoadDebug } from '../ui/session-debug';

/** 当前/正在打开的正文属于工作集；其余条目遵守普通 LRU，淘汰前已由持久层接管。 */
export function pruneSessionMemoryCache(openingId?: string): void {
  const protectedIds = new Set([sessionState.currentSessionId, sessionState.activeSessionLoad?.sessionId, openingId]);
  const entries = Array.from(sessionState.sessionCache)
    .filter(([id]) => !protectedIds.has(id)).sort((a, b) => b[1].lastUsed - a[1].lastUsed);
  let weight = 0;
  for (let index = 0; index < entries.length; index++) {
    const [id, entry] = entries[index];
    const reason = entry.weight > SESSION_CACHE_MAX_ENTRY_WEIGHT ? 'entry-weight'
      : index >= SESSION_CACHE_LIMIT ? 'entry-count'
        : weight + entry.weight > SESSION_CACHE_MAX_WEIGHT ? 'total-weight' : null;
    if (reason) {
      sessionState.sessionCache.delete(id);
      logSessionLoadDebug('session-cache:memory-evicted', { sessionId: id, reason, weight: entry.weight });
    } else weight += entry.weight;
  }
}
