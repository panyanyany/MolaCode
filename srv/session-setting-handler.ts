import { projectSessionSettings } from './session-settings';
// 会话级设置的公共保存边界：身份校验 → 相同值回显 → 权威保存 → 同会话广播。

type WsClient = { readyState?: number };

export type SessionSettingDeps<
  Session extends { id?: string; updated?: string },
  Value,
> = {
  loadSession: (sessionId: string) => Session | null;
  saveSession: (session: Session) => void;
  getSessionAgent: (session: Session) => string;
  getAuthenticatedClients: () => WsClient[];
  wsSessionMap: Map<WsClient, string>;
  wsSend: (client: WsClient, message: Record<string, unknown>) => void;
  sendSessionList: (client: WsClient, options?: { forceRefresh?: boolean }) => void;
};

export type SessionSettingConfig<
  Session extends { id?: string; updated?: string },
  Value,
  Message,
> = {
  label: string;
  /** 返回该会话支持的 Agent 名称（与 getSessionAgent 一致即视为支持）；不支持时由公共边界发送错误。 */
  getSupportedAgent: (session: Session) => string | null;
  /** 在访问会话存储前校验消息本身，用于保留思考强度原有的输入校验顺序。 */
  validateMessage?: (message: Message, sessionId: string) => string | null;
  normalize: (message: Message) => Value;
  /** 在加载会话后校验业务约束，用于 Provider 目录等依赖会话上下文的规则。 */
  validateSetting?: (session: Session, value: Value, sessionId: string) => string | null;
  getSetting: (session: Session) => Value;
  applySetting: (session: Session, value: Value) => void;
  /**
   * 回显消息按会话生成：同一控件在不同 Agent 下可能写入不同字段。
   * 错误示范：改这里的签名时必须同步所有 config 实现——曾只改了 provider，
   * reasoning-effort 仍把 session 对象当 sessionId 广播（该控件不做乐观更新，点了不动）。
   */
  changedMessage: (session: Session, value: Value) => Record<string, unknown>;
};

/** 收敛三个会话级控件的相同生命周期；协议差异只留在 config 中。 */
export function createSessionSettingHandler<
  Session extends { id?: string; updated?: string },
  Value,
  Message,
>(
  deps: SessionSettingDeps<Session, Value>,
  config: SessionSettingConfig<Session, Value, Message>,
) {
  const {
    loadSession,
    saveSession,
    getSessionAgent,
    getAuthenticatedClients,
    wsSessionMap,
    wsSend,
    sendSessionList,
  } = deps;

  function sendError(ws: WsClient, message: string, sessionId: string): void {
    wsSend(ws, { type: 'error', message, sessionId });
  }

  function handleSetSessionSetting(ws: WsClient, message: unknown): void {
    const payload = message as { sessionId?: unknown; agent?: unknown };
    const sessionId = String(payload?.sessionId || '').trim();
    if (!sessionId) {
      wsSend(ws, { type: 'error', message: '缺少 sessionId' });
      return;
    }

    const preValidateError = config.validateMessage?.(message as Message, sessionId) || null;
    if (preValidateError) {
      sendError(ws, preValidateError, sessionId);
      return;
    }

    const session = loadSession(sessionId);
    if (!session) {
      sendError(ws, '会话不存在', sessionId);
      return;
    }

    const supportedAgent = config.getSupportedAgent(session);
    if (!supportedAgent) {
      sendError(ws, `当前 Agent 不支持${config.label}`, sessionId);
      return;
    }
    if (getSessionAgent(session) !== supportedAgent) {
      sendError(ws, `当前 Agent 不支持${config.label}`, sessionId);
      return;
    }

    const requestedAgent = String(payload?.agent || '').trim();
    if (requestedAgent && requestedAgent !== getSessionAgent(session)) {
      sendError(ws, '会话 Agent 不匹配', sessionId);
      return;
    }

    const value = config.normalize(message as Message);
    // Provider 必须在“重复值快速回显”前校验；否则丢失的 Provider 会被误认为仍可继续选择。
    const validationError = config.validateSetting?.(session, value, sessionId) || null;
    if (validationError) {
      sendError(ws, validationError, sessionId);
      return;
    }

    if ((config.getSetting(session) ?? null) === value) {
      // 重复选择也回显一次，保证失败重试后的 UI 能拿到权威确认。
      wsSend(ws, { ...config.changedMessage(session, value), settings: projectSessionSettings(session) });
      return;
    }

    config.applySetting(session, value);
    session.updated = new Date().toISOString();
    saveSession(session);

    const changedMessage = { ...config.changedMessage(session, value), settings: projectSessionSettings(session) };
    wsSend(ws, changedMessage);
    for (const client of getAuthenticatedClients()) {
      if (client === ws || client?.readyState !== 1) continue;
      if (wsSessionMap.get(client) !== sessionId) continue;
      wsSend(client, changedMessage);
    }
    sendSessionList(ws, { forceRefresh: true });
  }

  return { handleSetSessionSetting };
}
