import { connectionState, composeState, sessionState } from '../../src/state';
import { getSessionDiagnosticsRuntime } from '../../src/diagnostics/session-diagnostics-runtime';
import { openSession } from '../../src/session/manager';
import { bootstrapReplay } from './session-traffic-replay-entry';
import { handleServerMessage } from '../../src/ws/handlers';
import { startGenerating, startNextStreamingTurn } from '../../src/ui/chat/streaming';
import { captureMessageHandlerCheckpoint } from '../../src/ws/handlers';

// 只接入观察钩子，页面全部行为、DOM 与录制器由真实生产 App 初始化。
export let replayResult: unknown, replayError: string | undefined;
export const ready = (new URLSearchParams(location.search).has('artifact') ? bootstrapReplay(() => import('../../src/app'))
  .then(result => { replayResult = result; }).catch(error => { replayError = String(error); }) : import('../../src/app'));
export function inspect() {
  const runtime = getSessionDiagnosticsRuntime();
  const snapshot = sessionState.sessionCache.get(sessionState.currentSessionId ?? '')?.snapshot;
  return { targetId: runtime?.actions.getState().targetId, status: runtime?.recorder.getStatus(),
    initialPending: connectionState.pendingInitialSessionLoad, loadedSessionId: sessionState.loadedHistorySessionId,
    loading: !!sessionState.activeSessionLoad, sessionId: sessionState.currentSessionId, running: composeState.isGenerating,
    messages: snapshot?.messages, previewPending: captureMessageHandlerCheckpoint().preloadingSessionIds.length,
    text: document.getElementById('messages')?.textContent };
}
/** 初始加载验证结束后单独开一个稳定录制窗口，既有缓存/validator仍由真实检查点保存。 */
export async function prepare() { await getSessionDiagnosticsRuntime()!.recorder.clear(); }
export function navigate(id: string) { openSession(id, { focusComposer: true }); }
export function open(id: string) { openSession(id, { forceSync: true, focusComposer: true }); }
/** 已有正文的自动同步入口，与生产完成通知/前台恢复使用相同的非阻塞选项。 */
export function sync(id: string, reason = 'foreground_resync') { openSession(id, { forceSync: true, blocking: false, context: { reason } }); }
export async function segments() { return getSessionDiagnosticsRuntime()!.recorder.listSegments(); }
export async function flush() { await getSessionDiagnosticsRuntime()!.recorder.flush(); }
export async function sample() { return getSessionDiagnosticsRuntime()!.recorder.exportSample({ sessionId: 'traffic-other' }); }
export function connected() { return connectionState.ws?.readyState === WebSocket.OPEN; }

/** 隔离恢复验收只注入服务端事实；绘制和流式生命周期仍走生产入口。 */
export function recoveryFrame(frame: unknown) { handleServerMessage(frame); }
export function startStaleStreaming() { startGenerating('fixture_recovery'); }

/** 在较早快照抵达时保持切换目标不变，返回真实分发结果。 */
export function questionSnapshotDuringSwitch(frame: unknown) {
  const original = sessionState.activeSessionLoad;
  sessionState.activeSessionLoad = { sessionId: 'traffic-other', blocking: true, context: null, snapshot: null };
  try { return handleServerMessage(frame); }
  finally { sessionState.activeSessionLoad = original; }
}

export function startFreshStreaming() { startNextStreamingTurn(); }
