import { isRecordableTrafficFrame } from '../shared/traffic-recording';
import { recordTraffic } from './session-recorder';

// 精确白名单：设置/文件/项目管理和诊断控制不会混入会话现场。
const outgoing = new Set(['ping', 'list_sessions', 'new_session', 'load_session', 'focus_session', 'session_read', 'preload_session',
  'request_session_history', 'replay_session_events', 'session_event_ack', 'delete_session', 'rename_session', 'set_session_flagged',
  'truncate_session_for_edit', 'set_mode', 'set_session_model', 'set_session_reasoning_effort', 'set_session_provider',
  'message', 'steer', 'steer_status', 'cancel_queued_message', 'resume_queued_messages', 'clear_queued_messages',
  'retry_failed_session', 'abort', 'detach_view', 'get_user_input', 'stop_user_input']);
const incoming = new Set(['pong', 'session_list', 'session_info', 'session_focused', 'session_read_state', 'session_cleared', 'session_event',
  'session_event_correction', 'session_truncated_for_edit', 'session_history_chunk', 'session_renamed', 'session_flagged', 'text_delta',
  'assistant_completed', 'assistant_failed',
  'codex_turn_boundary', 'tool_start', 'tool_end', 'runtime_activity', 'cost', 'usage', 'done', 'system_message',
  'mode_changed', 'mode_change_rejected', 'model_changed', 'reasoning_effort_changed', 'codex_provider_changed', 'claude_provider_changed',
  'resume_generating', 'steer_result', 'session_queue_updated', 'queued_message_cancelled', 'background_done', 'user_input_state', 'user_input_result']);

/** 保留稳定会话身份；有序事件的身份位于 event 内，不能只看顶层。 */
function sessionIdOf(frame: { sessionId?: unknown; event?: { sessionId?: unknown } }): string | undefined {
  const value = frame.sessionId ?? frame.event?.sessionId;
  return typeof value === 'string' && value ? value : undefined;
}

/** 精确分类也供失败路径复用，失败的诊断/设置消息同样不能进入样本。 */
export function isSessionWsFrame(direction: 'send' | 'receive', frame: unknown): boolean {
  if (!isRecordableTrafficFrame(frame)) return false;
  const value = frame as { type: string; sessionId?: unknown; event?: { sessionId?: unknown }; loadRequestId?: unknown };
  const sessionId = sessionIdOf(value);
  if (!(direction === 'send' ? outgoing : incoming).has(value.type) &&
    !(direction === 'receive' && value.type === 'error' && (sessionId || typeof value.loadRequestId === 'string'))) return false;
  return true;
}

/** 只记录真正成功的收发；发送失败另记连接事件，不伪造已发网络帧。 */
export function recordWsFrame(direction: 'send' | 'receive', frame: unknown): boolean {
  if (!isSessionWsFrame(direction, frame)) return false;
  const sessionId = sessionIdOf(frame as { sessionId?: unknown; event?: { sessionId?: unknown } });
  try { recordTraffic(direction === 'send' ? 'ws-send' : 'ws-receive', frame, sessionId ? { sessionId } : {}); }
  catch { /* 诊断故障不得阻断真实 WebSocket。 */ }
  return true;
}

/** 心跳也走收发白名单；强制换 socket 用 close+reason 表达，回放可重建活性链路。 */
export function recordWsConnection(state: 'open' | 'close' | 'error' | 'send-failed' | 'visibility', connectionId: number,
  details: { reason?: string; messageType?: string | null; visibilityState?: DocumentVisibilityState } = {}): void {
  try { recordTraffic('connection', { state, connectionId, ...details }); }
  catch { /* 录制不能改变连接或聊天状态。 */ }
}
