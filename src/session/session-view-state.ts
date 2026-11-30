type ResponseType = 'session_focused' | 'session_info';

/** 订阅回执按导航目标、请求和连接确认，正文如何加载由 manager 决定。 */
export function createSessionViewState<Socket>(onChange: () => void) {
  let target: string | null = null;
  let generation = 0;
  let confirmed: { sessionId: string; socket: Socket } | null = null;
  const pending = new Map<ResponseType, { sessionId: string; loadRequestId: string; socket: Socket }>();

  function invalidate() {
    pending.clear();
    confirmed = null;
    onChange();
  }

  return {
    get target() { return target; },
    get generation() { return generation; },
    select(sessionId: string | null) {
      if (target === sessionId) return;
      target = sessionId;
      generation++;
      invalidate();
    },
    invalidate,
    isConfirmed(sessionId: string | null | undefined, socket: Socket) {
      return !!sessionId && target === sessionId && confirmed?.sessionId === sessionId && confirmed.socket === socket;
    },
    record(message: Record<string, unknown>, socket: Socket) {
      const { type, sessionId, loadRequestId } = message;
      if (type !== 'focus_session' && type !== 'load_session') return;
      if (typeof sessionId !== 'string' || sessionId !== target || typeof loadRequestId !== 'string') return;
      pending.set(type === 'focus_session' ? 'session_focused' : 'session_info', { sessionId, loadRequestId, socket });
    },
    confirm(raw: unknown, socket: Socket | null) {
      const ack = raw as { type?: string; sessionId?: string; loadRequestId?: string; viewBound?: boolean; preloadOnly?: boolean };
      if (ack?.type !== 'session_focused' && ack?.type !== 'session_info') return;
      const request = pending.get(ack.type);
      if (!request || request.socket !== socket || request.sessionId !== target || ack.sessionId !== request.sessionId
        || ack.loadRequestId !== request.loadRequestId || ack.preloadOnly
        || (ack.type === 'session_info' && ack.viewBound !== true)) return;
      confirmed = request;
      pending.clear();
      onChange();
    },
    reject(sessionId: string | undefined) {
      if (!confirmed || sessionId !== confirmed.sessionId) return;
      confirmed = null;
      onChange();
    },
  };
}
