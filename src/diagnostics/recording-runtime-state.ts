import { composeState, connectionState, sessionState } from '../state';
import { snapshotEtags, resetSnapshotRequests } from '../session/http-session-lifecycle';
import { captureMessageHandlerCheckpoint, restoreMessageHandlerCheckpoint } from '../ws/handlers';
import type { SessionCacheEntry } from '../session/session-cache-types';
import { captureConnectionCheckpoint, restoreConnectionCheckpoint } from '../ws/connection';

/** 必要初态只在建立检查点时读取；缓存正文与版本/ETag一起保存。 */
export function captureTrafficRuntimeState() {
  const { sessionCache, ...session } = sessionState;
  const { activeToolCalls, ...compose } = composeState;
  const handlers = captureMessageHandlerCheckpoint();
  return { version: 1, session, compose, activeToolCalls: [...activeToolCalls],
    cache: [...sessionCache], etags: [...snapshotEtags],
    pendingInitialSessionLoad: connectionState.pendingInitialSessionLoad,
    handlers, connection: captureConnectionCheckpoint(),
    recordingGaps: [...(session.activeSessionLoad || session.currentHistoryLoading ? ['checkpoint-during-session-load'] : []),
      ...(connectionState.reconnectTimer ? ['checkpoint-during-reconnect'] : []),
      ...(handlers.previewHttpPending ? ['checkpoint-during-preview-http'] : [])],
  };
}

/** 隔离回放初始化使用真实状态容器；不接入服务器动作表。 */
export function restoreTrafficRuntimeState(input: ReturnType<typeof captureTrafficRuntimeState>): void {
  if (!input || input.version !== 1 || !input.session || !Array.isArray(input.cache) || !input.handlers) throw new Error('invalid frontend recording initial state');
  resetSnapshotRequests();
  // 兼容早期不涉及连接生命周期的Node合成样本；当前真实录制均包含connection初态。
  if (input.connection) restoreConnectionCheckpoint(input.connection);
  restoreMessageHandlerCheckpoint(input.handlers);
  // 先恢复正文再恢复 validator，禁止缺正文的 304 起点。
  Object.assign(sessionState, input.session);
  sessionState.sessionCache = new Map(input.cache as [string, SessionCacheEntry][]);
  Object.assign(composeState, input.compose);
  composeState.activeToolCalls = new Map(input.activeToolCalls);
  for (const [id, etag] of input.etags) {
    if (sessionState.sessionCache.get(id)?.contentAuthority === 'authoritative') snapshotEtags.set(id, etag);
  }
  connectionState.pendingInitialSessionLoad = input.pendingInitialSessionLoad;
}
