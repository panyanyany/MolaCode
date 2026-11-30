type RuntimeViewer<Viewer> = {
  ws?: Viewer | null;
  addViewer?: (viewer: Viewer) => void;
  removeViewer?: (viewer: Viewer) => void;
};

/** 兼容只有单个 ws 的旧运行条目，解除绑定时只清理原 viewer。 */
function removeRuntimeViewer<Viewer>(runtime: RuntimeViewer<Viewer> | undefined, viewer: Viewer): void {
  if (runtime?.removeViewer) runtime.removeViewer(viewer);
  else if (runtime?.ws === viewer) runtime.ws = null;
}

/** 切换连接当前订阅，同时迁移运行中会话的 viewer。重复聚焦同一会话可补挂新启动的回合。 */
export function bindSessionView<Viewer>(
  bindings: Map<Viewer, string>,
  runtimes: ReadonlyMap<string, RuntimeViewer<Viewer>> | undefined,
  viewer: Viewer,
  sessionId: string,
) {
  const previousId = bindings.get(viewer);
  if (previousId && previousId !== sessionId) removeRuntimeViewer(runtimes?.get(previousId), viewer);
  bindings.set(viewer, sessionId);
  const runtime = runtimes?.get(sessionId);
  if (runtime?.addViewer) runtime.addViewer(viewer);
  else if (runtime) runtime.ws = viewer;
  return runtime;
}

/** 离开指定会话时只清理该会话，旧页面消息不能删除随后建立的绑定。 */
export function detachSessionView<Viewer>(
  bindings: Map<Viewer, string>,
  runtimes: ReadonlyMap<string, RuntimeViewer<Viewer>> | undefined,
  viewer: Viewer,
  sessionId?: string,
) {
  if (sessionId) {
    removeRuntimeViewer(runtimes?.get(sessionId), viewer);
    if (bindings.get(viewer) !== sessionId) return;
  } else {
    for (const runtime of runtimes?.values() ?? []) removeRuntimeViewer(runtime, viewer);
  }
  bindings.delete(viewer);
}
