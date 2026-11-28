import type {
  ActiveSessionLoadState,
  SessionLoadContext,
  SessionRenderOptions,
  SessionSyncReason,
} from '../types';
import { logScrollDebug } from '../ui/session-debug';

export function createSessionLoadContext(reason: SessionSyncReason): SessionLoadContext {
  return { reason };
}

export function getActiveSessionLoadContext(
  activeLoad: ActiveSessionLoadState | null | undefined,
  sessionId: string | null | undefined,
): SessionLoadContext | null {
  if (!activeLoad || !sessionId || activeLoad.sessionId !== sessionId) {
    logScrollDebug('load-context:miss', {
      requestedSessionId: sessionId || null,
      activeLoadSessionId: activeLoad?.sessionId || null,
      activeLoadReason: activeLoad?.context?.reason || null,
    });
    return null;
  }
  logScrollDebug('load-context:hit', {
    sessionId,
    reason: activeLoad.context?.reason || null,
    blocking: !!activeLoad.blocking,
  });
  return activeLoad.context || null;
}

export function shouldPreserveViewportForLoadContext(
  context: SessionLoadContext | null | undefined,
  isCurrentSession = false,
): boolean {
  return (isCurrentSession && context?.reason === 'event_correction')
    || context?.reason === 'foreground_resync'
    || context?.reason === 'reconnect_resync'
    || context?.reason === 'background_task_sync'
    || context?.reason === 'completion_sync'
    || context?.reason === 'active_session_refresh';
}

/** 弱缓存打开的加载上下文：同会话刷新带 reason，跨会话导航不带。 */
export type WeakCacheOpenLoadContext = {
  reason?: SessionSyncReason;
  focusComposerAfterLoad: boolean;
};

/**
 * 构造“先显示缓存、再取权威窗口”的加载上下文。
 * 同会话刷新（点击当前会话、后台完成后重同步）必须保护阅读位置，否则会把用户从历史区域拽回底部；
 * 跨会话导航保留“贴底看最新消息”的语义，所以只有同会话时才补 `active_session_refresh`。
 * 错误示范：两个分支都补 reason 会让点击其他会话时不再贴底，两个分支都不补则回到“点开就被拉到底”。
 */
export function buildWeakCacheOpenLoadContext(input: {
  targetSessionId: string;
  currentSessionId?: string | null;
  focusComposerAfterLoad: boolean;
  context?: SessionLoadContext | null;
}): WeakCacheOpenLoadContext {
  const inherited = input.context || null;
  const sameSessionRefresh = input.targetSessionId === (input.currentSessionId || '');
  const reason = inherited?.reason || (sameSessionRefresh ? 'active_session_refresh' : undefined);
  return {
    ...(reason ? { reason } : {}),
    focusComposerAfterLoad: input.focusComposerAfterLoad,
  };
}

export function getSessionRenderOptions(input: {
  immediate?: boolean;
  progressive?: boolean;
  historyPending?: boolean;
  isCurrentSession?: boolean;
  loadContext?: SessionLoadContext | null;
  source?: string;
} = {}): SessionRenderOptions {
  const options = {
    immediate: !!input.immediate,
    progressive: !!input.progressive,
    historyPending: !!input.historyPending,
    preserveViewport: shouldPreserveViewportForLoadContext(input.loadContext, input.isCurrentSession),
    source: input.source || 'session_snapshot',
    loadContextReason: input.loadContext?.reason || null,
  };
  logScrollDebug('render-options', {
    immediate: options.immediate,
    progressive: options.progressive,
    historyPending: options.historyPending,
    source: options.source,
    loadContextReason: input.loadContext?.reason || null,
    preserveViewport: options.preserveViewport,
  });
  return options;
}
