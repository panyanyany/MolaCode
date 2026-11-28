// WebSocket 消息调度器：用户权威操作必须先于侧边栏预加载执行。

export type ScheduledWsMessage = {
  type?: unknown;
  sessionId?: unknown;
};

type DispatchFn = (ws: object, msg: ScheduledWsMessage) => void;

type SocketQueue = {
  messages: ScheduledWsMessage[];
  scheduled: ReturnType<typeof setImmediate> | null;
  draining: boolean;
};

// preload 是纯侧边栏优化，不允许排在 load_session / message 等用户命令前面。
const LOW_PRIORITY_TYPES = new Set(['preload_session']);
// 这些会话级操作会让同会话仍排队中的 preload 失去意义，直接丢弃以避免重复读盘。
const PRELOAD_CANCEL_TYPES = new Set(['load_session', 'focus_session', 'delete_session']);

export function createPrioritizedWsDispatcher(dispatchMessage: DispatchFn) {
  const queues = new WeakMap<object, SocketQueue>();
  const disposed = new WeakSet<object>();

  function getQueue(ws: object): SocketQueue {
    let queue = queues.get(ws);
    if (!queue) {
      queue = { messages: [], scheduled: null, draining: false };
      queues.set(ws, queue);
    }
    return queue;
  }

  function sameSession(left: ScheduledWsMessage, right: ScheduledWsMessage): boolean {
    return String(left?.sessionId || '') === String(right?.sessionId || '');
  }

  function cancelQueuedPreload(ws: object, msg: ScheduledWsMessage): void {
    if (!PRELOAD_CANCEL_TYPES.has(String(msg?.type || ''))) return;
    const queue = queues.get(ws);
    if (!queue?.messages.length) return;
    queue.messages = queue.messages.filter((item) => !(
      String(item?.type || '') === 'preload_session' && sameSession(item, msg)
    ));
  }

  function processNext(ws: object): void {
    const queue = getQueue(ws);
    if (!queue.messages.length) {
      queue.draining = false;
      queue.scheduled = null;
      return;
    }

    // 每次只处理一个低优先级消息；两个 preload 之间把事件循环还给高优先级命令。
    const msg = queue.messages.shift()!;
    try {
      dispatchMessage(ws, msg);
    } finally {
      queue.draining = false;
      if (queue.messages.length > 0) {
        scheduleNext(ws);
      } else {
        queue.scheduled = null;
      }
    }
  }

  function scheduleNext(ws: object): void {
    const queue = getQueue(ws);
    if (queue.draining || queue.scheduled) return;
    queue.scheduled = setImmediate(() => {
      queue.scheduled = null;
      if (queue.draining || queue.messages.length === 0) return;
      queue.draining = true;
      processNext(ws);
    });
  }

  function dispatch(ws: object, msg: ScheduledWsMessage): void {
    if (disposed.has(ws)) return;
    const messageType = String(msg?.type || '');
    if (!LOW_PRIORITY_TYPES.has(messageType)) {
      cancelQueuedPreload(ws, msg);
      dispatchMessage(ws, msg);
      return;
    }

    const queue = getQueue(ws);
    // 批量侧边栏预热经常重复触发；同会话排队一条就足够。
    if (queue.messages.some((item) => String(item?.type || '') === messageType && sameSession(item, msg))) {
      return;
    }
    queue.messages.push(msg);
    scheduleNext(ws);
  }

  // 连接关闭即取消后台工作；错误示范：WeakMap 不会取消仍持有 ws 的定时回调。
  function dispose(ws: object): void {
    disposed.add(ws);
    const queue = queues.get(ws);
    if (!queue) return;
    if (queue.scheduled) clearImmediate(queue.scheduled);
    queue.scheduled = null;
    queue.messages.length = 0;
    queues.delete(ws);
  }

  function getQueuedPreloadCount(ws: object, sessionId?: string): number {
    const queue = queues.get(ws);
    if (!queue) return 0;
    return queue.messages.filter((item) => String(item?.type || '') === 'preload_session'
      && (!sessionId || String(item?.sessionId || '') === String(sessionId))).length;
  }

  return {
    dispatch,
    dispose,
    getQueuedPreloadCount,
  };
}
