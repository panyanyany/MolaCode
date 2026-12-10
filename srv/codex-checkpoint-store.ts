// Codex checkpoint store：按会话串行化延迟 checkpoint，避免旧快照覆盖最终消息。

import type { PlogFn, RuntimeEntryLike, SessionLike } from './process-runner-types';

type CheckpointStoreDeps = {
  codexCheckpointSaveQueues: Map<string, Promise<void>>;
  loadSession: (sessionId: string) => SessionLike | null;
  saveSession: (session: SessionLike) => void;
  /** 可选单行 SQLite checkpoint 更新：每 500ms 仅更新单行，避免全量读写数 MB 会话。 */
  upsertCheckpointMessage?: (sessionId: string, checkpointId: string, message: any, updatedIso: string) => boolean;
  buildCodexStreamingCheckpoint: (entry: RuntimeEntryLike, checkpointId: string) => any;
  removeCodexStreamingCheckpoint: (messages: any[], checkpointId: string) => any[];
  plog?: PlogFn;
};

export function createCodexCheckpointStore(deps: CheckpointStoreDeps) {
  const {
    codexCheckpointSaveQueues,
    loadSession,
    saveSession,
    buildCodexStreamingCheckpoint,
    removeCodexStreamingCheckpoint,
    plog,
  } = deps;

  function removeCodexCheckpoint(session: SessionLike, entry: RuntimeEntryLike): void {
    if (!session || !entry?.codexCheckpointId || !Array.isArray(session.messages)) return;
    session.messages = removeCodexStreamingCheckpoint(session.messages, entry.codexCheckpointId);
  }

  function persistCodexCheckpoint(entry: RuntimeEntryLike): void {
    if (!entry?.codexAppServer || !entry.codexCheckpointId) return;
    const content = String(entry.fullText || '');
    const toolCalls = Array.isArray(entry.toolCalls) ? entry.toolCalls : [];
    const segments = Array.isArray(entry.segments) ? entry.segments : [];
    if (!content.trim() && toolCalls.length === 0 && segments.length === 0) return;
    const previousSave = codexCheckpointSaveQueues.get(entry.sessionId) || Promise.resolve();
    const save = previousSave.catch(() => {}).then(() => {
      // 延迟 checkpoint 不能晚于最终收敛结果，避免旧快照覆盖最终消息。
      if (entry.finalized) return;
      const checkpointMessage = buildCodexStreamingCheckpoint(entry, entry.codexCheckpointId);
      const updatedIso = new Date().toISOString();
      if (typeof deps.upsertCheckpointMessage === 'function') {
        deps.upsertCheckpointMessage(entry.sessionId, entry.codexCheckpointId, checkpointMessage, updatedIso);
        return;
      }
      const session = loadSession(entry.sessionId);
      if (!session) return;
      session.messages = Array.isArray(session.messages) ? session.messages : [];
      removeCodexCheckpoint(session, entry);
      session.messages.push(checkpointMessage);
      session.updated = updatedIso;
      saveSession(session);
    });
    codexCheckpointSaveQueues.set(entry.sessionId, save);
    save.then(() => {
      if (codexCheckpointSaveQueues.get(entry.sessionId) === save) codexCheckpointSaveQueues.delete(entry.sessionId);
    }, () => {
      if (codexCheckpointSaveQueues.get(entry.sessionId) === save) codexCheckpointSaveQueues.delete(entry.sessionId);
    });
  }

  function scheduleCodexCheckpoint(entry: RuntimeEntryLike): void {
    if (!entry?.codexAppServer || !entry.codexCheckpointId) return;
    if (entry.codexCheckpointTimer) return;
    entry.codexCheckpointTimer = setTimeout(() => {
      entry.codexCheckpointTimer = null;
      try {
        persistCodexCheckpoint(entry);
      } catch (error: unknown) {
        plog?.('ERROR', 'codex_checkpoint_persist_failed', {
          sessionId: entry.sessionId,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : null,
        });
      }
    }, 500);
    entry.codexCheckpointTimer.unref?.();
  }

  return {
    persistCodexCheckpoint,
    removeCodexCheckpoint,
    scheduleCodexCheckpoint,
  };
}
