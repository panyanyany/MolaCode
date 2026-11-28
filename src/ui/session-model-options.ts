import type { AgyOptionKind, AgySessionOptionsMessage } from '../shared/agy-session-options';

type Context = { agent: string; sessionId: string | null };
type Command = { type: 'get_agy_session_options'; sessionId: string }
  | { type: 'set_agy_session_option'; sessionId: string; kind: AgyOptionKind; value: string };

/** 管理当前会话的设置请求和回执，让两个选择器共用读取与重试规则。 */
export function createSessionModelOptions(deps: {
  context: () => Context;
  connected: () => boolean;
  send: (command: Command) => void;
}) {
  let sessionId: string | null = null;
  let response: AgySessionOptionsMessage | undefined;
  let loading = false;

  function activeId() {
    const context = deps.context();
    return context.agent === 'agy' ? context.sessionId : null;
  }

  function refresh() {
    const id = activeId();
    if (id !== sessionId) {
      sessionId = id;
      response = undefined;
      loading = false;
    }
    if (!id || !deps.connected() || loading || (response?.options && !response.error)) return;
    loading = true;
    deps.send({ type: 'get_agy_session_options', sessionId: id });
  }

  return {
    get response() { return sessionId === activeId() ? response : undefined; },
    refresh,
    reconnect() {
      loading = false;
      response = undefined;
      refresh();
    },
    /** 只消费当前会话的回执；查询失败时保留已确认值，以便下次重试。 */
    receive(message: AgySessionOptionsMessage): boolean {
      if (!message.sessionId || message.sessionId !== activeId()) return false;
      const previous = sessionId === message.sessionId ? response : undefined;
      sessionId = message.sessionId;
      loading = false;
      response = { ...message, options: message.options ?? previous?.options };
      return true;
    },
    select(kind: AgyOptionKind, value: string) {
      const id = activeId();
      if (id && deps.connected()) deps.send({ type: 'set_agy_session_option', sessionId: id, kind, value });
    },
  };
}
