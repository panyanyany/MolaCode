import type { SessionMeta, SessionSnapshot } from '../types';
import type { ChatMessage } from '../ui/chat/types';
import type { ContentAuthority } from './snapshot-write-policy';
import type { SnapshotProjection } from './snapshot-projection';

/** 缓存保存正文领域对象，不要求 HTTP/WebSocket envelope 的 type 字段。 */
export type CachedSessionSnapshot = Omit<SessionSnapshot, 'type' | 'messages'> & {
  messages: ChatMessage[];
  projection?: SnapshotProjection | null;
  displayModel?: string;
  activeChannelKey?: string | null;
  projectId?: string | null;
  updated?: string | null;
};

/** 内存与 IndexedDB 共用同一条目协议，正文、版本和 validator 不得拆开管理。 */
export interface SessionCacheEntry {
  snapshot: CachedSessionSnapshot;
  version: string | null;
  contentAuthority: ContentAuthority;
  meta?: SessionMeta | null;
  weight: number;
  lastUsed: number;
  etag?: string;
}
