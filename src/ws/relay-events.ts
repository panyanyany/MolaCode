export type RelaySessionAction = 'open' | 'status' | 'events' | 'review' | 'retry' | 'stop';
export interface RelaySessionResult {
  type: 'relay_session_result' | 'relay_session_error';
  requestId: string;
  sessionId: string;
  action: RelaySessionAction;
  relaySessionId?: string;
  result?: Record<string, any>;
  message?: string;
}
const actions = new Set(['open', 'status', 'events', 'review', 'retry', 'stop']);
// 仅识别显式控制应答；聊天正文和原生屏幕不能冒充审查结果。
export function decodeRelaySessionResult(value: unknown): RelaySessionResult | undefined {
  if (!value || typeof value !== 'object') return;
  const msg = value as RelaySessionResult;
  if (!['relay_session_result', 'relay_session_error'].includes(msg.type)
    || typeof msg.requestId !== 'string' || typeof msg.sessionId !== 'string'
    || !actions.has(msg.action)) return;
  if (msg.type === 'relay_session_result' && (!msg.result || typeof msg.result !== 'object' || Array.isArray(msg.result))) return;
  if (msg.type === 'relay_session_error' && typeof msg.message !== 'string') return;
  return msg;
}
