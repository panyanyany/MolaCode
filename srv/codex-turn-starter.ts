import { applyCodexTurnModel } from './codex-turn-model';
import type { CodexTurnRequest } from './codex-turn-input';
import type { LiveSteerOutcome, PlogFn, RuntimeEntryLike, SessionLike, ViewerLike } from './process-runner-types';

type StarterDeps = {
  manager: {
    isAvailable(): boolean;
    startRequest(session: SessionLike, spec: Record<string, any>, request: CodexTurnRequest,
      onPrepared: (state: any) => void): Promise<unknown>;
    steer?(sessionId: string, text: string, clientMessageId: string, skills?: CodexTurnRequest['skills']): Promise<any>;
  } | undefined;
  activeProcesses: Map<string, RuntimeEntryLike>;
  buildStreamingEntry: (viewer: ViewerLike, session: SessionLike, spec: Record<string, any>, proc: any) => RuntimeEntryLike;
  writeActivityMarker: (sessionId: string, clientMessageId: string) => void;
  broadcastRunningSessionStart: (session: SessionLike, entry: RuntimeEntryLike, overrides: Record<string, any>) => void;
  finalizeProcess: (entry: RuntimeEntryLike, code: number, signal: string | null, error: string) => void;
  plog?: PlogFn;
};

/** 仅明确不支持 app-server 才允许调用方使用 exec，启动故障必须原路收尾。 */
export function createCodexTurnStarter(deps: StarterDeps) {
  return function start(viewer: ViewerLike, session: SessionLike, spec: Record<string, any>, request: CodexTurnRequest, onStarted?: () => void) {
    if (!deps.manager?.isAvailable()) return false;
    // 先占用业务会话，防止等待旧进程退出期间再次提交；此时尚未绑定任何旧进程。
    const entry = deps.buildStreamingEntry(viewer, session, spec, null);
    entry.codexAppServer = true;
    applyCodexTurnModel(entry, session.model || null);
    entry.clientMessageId = request.clientMessageId || null;
    entry.codexStarting = true;
    deps.activeProcesses.set(session.id, entry);
    const fail = (error: unknown, stage: string) => {
      const message = error instanceof Error ? error.message : String(error);
      deps.plog?.('ERROR', 'codex_app_server_turn_start_failed', {
        sessionId: session.id, stage, message,
        stack: error instanceof Error ? error.stack : null,
        code: (error as { code?: unknown })?.code || null,
      });
      entry.codexStarting = false;
      entry.lastError = message;
      deps.finalizeProcess(entry, 1, 'app-server', message);
    };
    try {
      deps.writeActivityMarker(session.id, request.clientMessageId);
    } catch (error) {
      fail(error, 'activity-marker');
      return true;
    }
    entry.cancelCodexStart = () => {
      entry.codexStartCancelled = true;
      entry.codexStarting = false;
      deps.finalizeProcess(entry, 0, 'SIGTERM', '');
    };
    entry.steerAdapter = {
      async tryLiveSteer({ text, clientMessageId, skills }): Promise<LiveSteerOutcome> {
        if (entry.codexStarting || entry.codexStartCancelled || entry.finalized || !deps.manager?.steer) {
          return { outcome: 'unavailable', reason: 'codex_turn_starting_or_closing' };
        }
        try {
          const result = skills?.length
            ? await deps.manager.steer(session.id, text, clientMessageId, skills)
            : await deps.manager.steer(session.id, text, clientMessageId);
          return { outcome: 'steered', turnId: result?.turnId ?? null, fallback: !!result?.fallback };
        } catch (error) {
          const code = (error as { code?: unknown })?.code;
          if (!skills?.length && code === 'CODEX_SESSION_NOT_RUNNING') {
            return { outcome: 'unavailable', reason: 'codex_session_unavailable' };
          }
          throw error;
        }
      },
    };
    deps.broadcastRunningSessionStart(session, entry, { isRunning: true });
    void deps.manager.startRequest(session, spec, request, (state) => {
      if (entry.codexStartCancelled) throw new Error('Codex startup cancelled');
      entry.proc = state.proc;
      entry.pid = state.proc.pid || null;
      entry.codexTurnState = state.turnState;
      state.entry = entry;
    }).then(() => {
      entry.codexStarting = false;
      if (!entry.codexStartCancelled) onStarted?.();
    }).catch((error: unknown) => {
      if (!entry.finalized) fail(error, 'turn-start');
    });
    return true;
  };
}
