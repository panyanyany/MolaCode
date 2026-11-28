import type { SessionCacheEntry } from './session-cache-types';
import type { SessionMeta } from '../types';

/** 最新窗口可读与全部历史完整是两个维度；preview 永远不能获得正文复用资格。 */
export function assessSessionCache(entry: SessionCacheEntry | undefined, meta: SessionMeta | null) {
  const snapshot = entry?.snapshot;
  const contentReady = !!snapshot && entry.contentAuthority !== 'lossy';
  const windowReady = contentReady && (snapshot.complete === true
    || (snapshot.authoritative === true && !!entry.version));
  const reason = !snapshot ? 'cache_missing'
    : !meta ? 'metadata_missing'
      : !contentReady ? 'lossy_content'
        : !windowReady ? 'window_unconfirmed'
          : entry.version !== (meta.updated ?? null) ? 'version_changed'
            : meta.hasUnread ? 'unread'
              : meta.isRunning ? 'running' : 'current_window';
  return {
    disposition: reason === 'cache_missing' || reason === 'metadata_missing' ? 'miss' as const
      : reason === 'current_window' ? 'strong' as const : 'weak' as const,
    reason, windowReady, historyComplete: snapshot?.complete === true,
    cachedVersion: entry?.version ?? null, listedVersion: meta?.updated ?? null,
  };
}
