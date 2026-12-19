/** 未读版本与正文版本分开归并，避免旧列表/快照把新版通知状态回退。 */
export interface UnreadVersion { notificationVersion?: number; readVersion?: number; hasUnread?: boolean }
export interface UnreadState extends UnreadVersion { notificationVersion: number; readVersion: number; hasUnread: boolean }

const states = new Map<string, UnreadState>();

/** 单调合并服务端未读事实；旧数据只在没有版本时沿用 hasUnread。 */
export function mergeUnreadState(sessionId: string, incoming: UnreadVersion): UnreadState {
  const previous = states.get(sessionId) ?? { notificationVersion: -1, readVersion: -1, hasUnread: !!incoming.hasUnread };
  const incomingNotificationVersion = Number.isSafeInteger(incoming.notificationVersion) && Number(incoming.notificationVersion) >= 0
    ? Number(incoming.notificationVersion) : undefined;
  const incomingReadVersion = Number.isSafeInteger(incoming.readVersion) && Number(incoming.readVersion) >= 0
    ? Number(incoming.readVersion) : undefined;
  const notificationVersion = incomingNotificationVersion != null
    ? Math.max(previous.notificationVersion, incomingNotificationVersion) : previous.notificationVersion;
  const readVersion = incomingReadVersion != null
    ? Math.max(previous.readVersion, incomingReadVersion) : previous.readVersion;
  const hasUnread = notificationVersion >= 0 && readVersion >= 0
    ? notificationVersion > readVersion
    : incoming.notificationVersion == null && incoming.readVersion == null && incoming.hasUnread != null
      ? (previous.notificationVersion >= 0 ? previous.hasUnread : !!incoming.hasUnread)
      : previous.hasUnread;
  const state = { notificationVersion, readVersion, hasUnread };
  states.set(sessionId, state);
  return state;
}

/** 将单调未读事实投影到列表和快照；缺少版本的旧数据仍显示 hasUnread。 */
export function projectUnread<T extends UnreadVersion>(sessionId: string, target: T): T & UnreadState {
  const state = mergeUnreadState(sessionId, target);
  return {
    ...target,
    ...(state.notificationVersion >= 0 ? { notificationVersion: state.notificationVersion } : {}),
    ...(state.readVersion >= 0 ? { readVersion: state.readVersion } : {}),
    hasUnread: state.hasUnread,
  } as T & UnreadState;
}

/** 纯净实例由测试与登录身份切换使用。 */
export function resetUnreadState(): void { states.clear(); }

/** 可注入发送与可见性条件的阅读确认调度器。 */
export function createSessionReadConfirmer(input: {
  send: (sessionId: string, notificationVersion: number) => void;
  isEligible: (sessionId: string) => boolean;
}) {
  // 待确认版本跨重连保留，发送去重仅在当前连接有效。
  const pending = new Map<string, number>();
  const sent = new Map<string, number>();
  const flush = (id: string) => {
    const version = pending.get(id);
    if (!version || version <= (sent.get(id) ?? 0) || version <= (states.get(id)?.readVersion ?? 0)) return;
    if (!input.isEligible(id)) return;
    input.send(id, version);
    sent.set(id, version);
  };
  return {
    presented(id: string, version: number) {
      if (!Number.isSafeInteger(version) || version <= 0 || version <= (states.get(id)?.readVersion ?? 0)
        || version <= (sent.get(id) ?? 0) || !input.isEligible(id)) return;
      pending.set(id, version);
      flush(id);
    },
    retry: flush,
    reconnect(id: string | null) {
      sent.clear();
      if (id) flush(id);
    },
    acknowledged(id: string, readVersion: number) {
      if (!Number.isSafeInteger(readVersion) || readVersion < 0) return;
      if (readVersion >= (pending.get(id) ?? 0)) pending.delete(id);
      mergeUnreadState(id, { readVersion });
    },
    clear() { pending.clear(); sent.clear(); },
  };
}

/** 集中管理阅读候选与页面生命周期；候选绑定当前消息区渲染代次。 */
export function createSessionReadPresentationLifecycle(input: {
  send: (sessionId: string, notificationVersion: number) => void;
  getCurrentSessionId: () => string | null;
  getRoot: () => HTMLElement | null;
  requestFrame?: (callback: FrameRequestCallback) => number;
  cancelFrame?: (handle: number) => void;
  isVisibleAndFocused?: () => boolean;
}) {
  type ReadCandidate = { version: number; revision: string; root: HTMLElement };
  const presented = new Map<string, ReadCandidate>();
  const subscribedRoot = input.getRoot();
  const requestFrame = input.requestFrame || (callback => window.requestAnimationFrame(callback));
  const cancelFrame = input.cancelFrame || (handle => window.cancelAnimationFrame(handle));
  const visibleAndFocused = input.isVisibleAndFocused || (() => document.visibilityState === 'visible' && document.hasFocus());
  let scheduledFrame: number | null = null;
  let generation = 0;
  let disposed = false;
  const eligible = (id: string) => {
    const root = input.getRoot();
    return input.getCurrentSessionId() === id && visibleAndFocused()
      && !!root && root.clientHeight > 0 && root.dataset.renderSessionId === id
      && root.dataset.renderComplete === 'true'
      && root.scrollHeight - root.clientHeight - root.scrollTop <= 6;
  };
  const confirmer = createSessionReadConfirmer({ send: input.send, isEligible: eligible });
  const cancelScheduledConfirmation = () => {
    generation++;
    if (scheduledFrame != null) cancelFrame(scheduledFrame);
    scheduledFrame = null;
  };
  const isCandidateCurrent = (id: string, candidate: ReadCandidate, token: number) =>
    !disposed && generation === token && presented.get(id) === candidate
      && input.getCurrentSessionId() === id && input.getRoot() === candidate.root
      && candidate.root.dataset.sessionPresentationRevision === candidate.revision
      && candidate.root.dataset.renderSessionId === id;
  const canSample = (id: string, candidate: ReadCandidate, token: number) =>
    isCandidateCurrent(id, candidate, token) && eligible(id);
  const scheduleSample = (
    id: string,
    candidate: ReadCandidate,
    token: number,
  ) => {
    if (scheduledFrame != null || !canSample(id, candidate, token)) return;
    scheduledFrame = requestFrame(() => {
      scheduledFrame = null;
      if (!canSample(id, candidate, token)) return;
      const first = { top: candidate.root.scrollTop, height: candidate.root.scrollHeight, client: candidate.root.clientHeight };
      scheduledFrame = requestFrame(() => {
        scheduledFrame = null;
        if (!canSample(id, candidate, token)) return;
        const root = candidate.root;
        const stable = first.top === root.scrollTop && first.height === root.scrollHeight && first.client === root.clientHeight;
        if (!stable) {
          // 插入历史或延迟排版改变几何时，只重采仍满足资格的候选；无候选时没有帧轮询。
          scheduleSample(id, candidate, token);
          return;
        }
        confirmer.presented(id, candidate.version);
      });
    });
  };
  const retry = () => {
    const id = input.getCurrentSessionId();
    if (id) {
      const candidate = presented.get(id);
      if (!candidate) return;
      const token = ++generation;
      if (scheduledFrame != null) cancelFrame(scheduledFrame);
      scheduledFrame = null;
      scheduleSample(id, candidate, token);
    }
  };
  const onPresented = (event: Event) => {
    const detail = (event as CustomEvent).detail || {};
    const root = input.getRoot();
    if (typeof detail.sessionId !== 'string' || !Number.isSafeInteger(detail.notificationVersion)
      || !Number.isSafeInteger(detail.presentationRevision) || !root
      || root.dataset.sessionPresentationRevision !== String(detail.presentationRevision)
      || root.dataset.renderSessionId !== detail.sessionId) return;
    cancelScheduledConfirmation();
    const candidate = { version: detail.notificationVersion, revision: String(detail.presentationRevision), root };
    presented.set(detail.sessionId, candidate);
    retry();
  };
  const onViewChanging = (_event: Event) => {
    // 切换视图会使离开页的所有候选失效，防止同一会话旧帧在返回时复用。
    presented.clear();
    cancelScheduledConfirmation();
  };
  const onScroll = () => retry();
  const onVisibility = () => { if (document.visibilityState === 'visible') retry(); };
  const onFocus = () => retry();
  document.addEventListener('webcoding-session-notification-presented', onPresented);
  document.addEventListener('webcoding-session-view-changing', onViewChanging);
  document.addEventListener('visibilitychange', onVisibility);
  subscribedRoot?.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('focus', onFocus);
  return {
    reconnect: (id: string | null) => {
      // 生命周期重连不能直接 flush；先清理连接去重，再等待稳定贴底采样。
      confirmer.reconnect(null);
      if (id === input.getCurrentSessionId()) retry();
    },
    acknowledged: (id: string, version: number) => {
      confirmer.acknowledged(id, version);
      const candidate = presented.get(id);
      if (candidate && Number.isSafeInteger(version) && version >= candidate.version) presented.delete(id);
    },
    clear: () => { presented.clear(); confirmer.clear(); cancelScheduledConfirmation(); },
    dispose: () => {
      disposed = true;
      cancelScheduledConfirmation();
      document.removeEventListener('webcoding-session-notification-presented', onPresented);
      document.removeEventListener('webcoding-session-view-changing', onViewChanging);
      document.removeEventListener('visibilitychange', onVisibility);
      subscribedRoot?.removeEventListener('scroll', onScroll);
      window.removeEventListener('focus', onFocus);
      presented.clear(); confirmer.clear();
    },
  };
}
