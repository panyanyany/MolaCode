// @ts-nocheck

import { projectSessionSettings } from './session-settings';
import { clearUnavailableEffort } from './session-effort-fallback';

export function setupSessionModel(deps) {
  const {
    buildSessionRuntimeMeta,
    getAuthenticatedClients,
    getSessionAgent,
    loadSession,
    saveSession,
    sendSessionList,
    wsSend,
    wsSessionMap,
    // 必传：返回会话实际生效模型（含「跟随默认」回落）声明的 variants。
    getOpencodeEffortVariants,
  } = deps;

  function normalizeRequestedModel(rawModel) {
    const normalized = String(rawModel || '').trim();
    if (!normalized || normalized.toLowerCase() === 'default') return null;
    return normalized;
  }

  /** 本会话的接收者：发起端 + 同一会话的其它已认证连接。多个事件复用同一口径。 */
  function sessionViewers(ws, sessionId) {
    const recipients = new Set([ws]);
    for (const client of getAuthenticatedClients()) {
      if (!client || client.readyState !== 1) continue;
      if (wsSessionMap.get(client) !== sessionId) continue;
      recipients.add(client);
    }
    return recipients;
  }

  function sendToSessionViewers(ws, sessionId, payload) {
    for (const client of sessionViewers(ws, sessionId)) wsSend(client, payload);
  }

  function broadcastModelChanged(ws, session) {
    sendToSessionViewers(ws, session.id, {
      type: 'model_changed', settings: projectSessionSettings(session),
      sessionId: session.id,
      model: session.model || '',
      ...buildSessionRuntimeMeta(session),
    });
  }

  function broadcastSessionList() {
    for (const client of getAuthenticatedClients()) {
      if (!client || client.readyState !== 1) continue;
      sendSessionList(client, { forceRefresh: true });
    }
  }

  function handleSetSessionModel(ws, msg) {
    const sessionId = String(msg?.sessionId || '').trim();
    if (!sessionId) {
      wsSend(ws, { type: 'error', message: '缺少 sessionId' });
      return;
    }

    const session = loadSession(sessionId);
    if (!session) {
      wsSend(ws, { type: 'error', message: '会话不存在', sessionId });
      return;
    }

    const requestedAgent = String(msg?.agent || '').trim();
    const sessionAgent = getSessionAgent(session);
    if (requestedAgent && requestedAgent !== sessionAgent) {
      wsSend(ws, { type: 'error', message: '会话 Agent 不匹配', sessionId });
      return;
    }
    if (sessionAgent === 'agy') {
      wsSend(ws, { type: 'error', message: '请使用 Antigravity 会话的模型菜单。', sessionId });
      return;
    }

    session.model = normalizeRequestedModel(msg?.model);
    // 换模型可能让已选档位失效（例如 Max 未在新模型声明）；opencode 会静默忽略，
    // 因此在这里显式退回 Default 并广播，避免用户以为还在用 Max。
    const clearedEffort = clearUnavailableEffort(session, sessionAgent, getOpencodeEffortVariants);
    saveSession(session);
    broadcastModelChanged(ws, session);
    if (clearedEffort) {
      sendToSessionViewers(ws, session.id, { type: 'reasoning_effort_changed', settings: projectSessionSettings(session), sessionId: session.id, reasoningEffort: null });
    }
    broadcastSessionList();
  }

  return {
    handleSetSessionModel,
  };
}
