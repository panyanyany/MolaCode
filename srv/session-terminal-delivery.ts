import { performance } from 'node:perf_hooks';
import type { PlogFn, ViewerLike } from './process-runner-types';

type TerminalEventIdentity = { eventId: string; sessionId: string; sessionSeq: number };
type Attempt = TerminalEventIdentity & { sentAtMs: number };

const MAX_PENDING_SESSIONS = 32;
const attemptsByConnection = new WeakMap<ViewerLike, Map<string, Attempt>>();

/** 每个连接仅保留最近尝试的终态；发送尝试与客户端确认分别记录。 */
export function traceTerminalEventSend(viewer: ViewerLike, event: TerminalEventIdentity, source: 'broadcast' | 'replay', log?: PlogFn): void {
  if (!log) return;
  const wsOpen = viewer.readyState === 1;
  log('INFO', 'session_terminal_event_send_attempt', {
    sessionId: event.sessionId, eventId: event.eventId, sessionSeq: event.sessionSeq,
    wsId: viewer.wsId ?? null, wsOpen, source,
  });
  if (!wsOpen) return;
  const pending = attemptsByConnection.get(viewer) ?? new Map<string, Attempt>();
  attemptsByConnection.set(viewer, pending);
  pending.delete(event.sessionId);
  pending.set(event.sessionId, { eventId: event.eventId, sessionId: event.sessionId,
    sessionSeq: event.sessionSeq, sentAtMs: performance.now() });
  if (pending.size > MAX_PENDING_SESSIONS) {
    const oldest = pending.keys().next();
    if (!oldest.done) pending.delete(oldest.value);
  }
}

/** ACK 是累计确认；只有同连接且达到终态序号才记一次。 */
export function traceTerminalEventAck(viewer: ViewerLike, sessionId: string, sequence: number, log?: PlogFn): void {
  const pending = attemptsByConnection.get(viewer);
  if (!pending) return;
  const attempt = pending.get(sessionId);
  if (!attempt || sequence < attempt.sessionSeq) return;
  pending.delete(sessionId);
  log?.('INFO', 'session_terminal_event_ack', {
    sessionId, eventId: attempt.eventId, sessionSeq: attempt.sessionSeq, lastAppliedSeq: sequence,
    wsId: viewer.wsId ?? null, elapsedMs: Math.round(performance.now() - attempt.sentAtMs),
  });
}
