// 进程恢复：服务启动时扫描 activity marker、PID 和残留 runtime output。

import path from 'node:path';
import { buildCodexInterruptedMessage, isCodexInterruptedMessage } from './codex-interruption';
import { resolveRecoveredTurnStartedAtMs } from './turn-timing';
import type { PlogFn, RuntimeEntryLike, SessionLike } from './process-runner-types';
import { advanceSessionNotification } from './session-read-state';

type FileSystemLike = {
  existsSync: (path: string) => boolean;
  readdirSync: (path: string, options: { withFileTypes: true }) => Array<{ isDirectory: () => boolean; name: string }>;
  readFileSync: (path: string, encoding: 'utf8') => string;
};

type ProcessRecoveryDeps = {
  activeProcesses: Map<string, RuntimeEntryLike>;
  sessionsDir: string;
  fs: FileSystemLike;
  plog?: PlogFn;
  codexActivityMarkerPath: (sessionId: string) => string;
  pidPath: (sessionId: string) => string;
  errorPath: (sessionId: string) => string;
  cleanupRunDir: (sessionId: string) => void;
  loadSession: (sessionId: string) => SessionLike | null;
  saveSession: (session: SessionLike) => void;
  getSessionAgent: (session: SessionLike) => string;
  removeCodexActivityMarker: (sessionId: string) => void;
  buildStreamingEntry: (ws: null, session: SessionLike, spawnSpec: Record<string, any>, proc: { pid: number }) => RuntimeEntryLike;
  drainOutputFile: (entry: RuntimeEntryLike, onLine: (line: string) => void, options?: { flushRemainder?: boolean }) => void;
  processRuntimeEvent: (
    entry: RuntimeEntryLike,
    event: any,
    sessionId: string,
    options?: { checkpoint?: boolean; replay?: boolean },
  ) => void;
  finalizeProcess: (entry: RuntimeEntryLike, exitCode: number | null, signal: string | null, stderrText?: string) => void;
  startOutputPolling: (entry: RuntimeEntryLike) => void;
  isProcessRunning: (pid: number) => boolean;
};

export function createProcessRecovery(deps: ProcessRecoveryDeps) {
  const {
    activeProcesses, sessionsDir, fs, plog, codexActivityMarkerPath, pidPath, errorPath, cleanupRunDir, loadSession, saveSession,
    getSessionAgent, removeCodexActivityMarker, buildStreamingEntry, drainOutputFile, processRuntimeEvent,
    finalizeProcess, startOutputPolling, isProcessRunning,
  } = deps;

  function recoverCodexActivityMarkers() {
    let runDirs: string[] = [];
    try {
      runDirs = fs.readdirSync(sessionsDir, { withFileTypes: true })
        .filter((item) => item.isDirectory() && item.name.endsWith('-run'))
        .map((item) => item.name);
    } catch (error: unknown) {
      plog?.('ERROR', 'codex_activity_marker_scan_failed', {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : null,
      });
      return;
    }
    for (const dirName of runDirs) {
      const sessionId = dirName.replace(/-run$/, '');
      const markerPath = codexActivityMarkerPath(sessionId);
      if (!fs.existsSync(markerPath)) continue;
      try {
        const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
        const session = loadSession(sessionId);
        if (!session) {
          plog?.('WARN', 'codex_activity_marker_session_missing', { sessionId });
        } else if (getSessionAgent(session) === 'codex' && marker?.sessionId === sessionId) {
          const timestamp = new Date().toISOString();
          session.messages = Array.isArray(session.messages) ? session.messages : [];
          // checkpoint 已经保留了中断前的回复，这里按中断身份追加一次系统提示，兼容旧记录。
          const hasCurrentInterruptedNotice = session.messages.some((message: any) => {
            if (!isCodexInterruptedMessage(message)) return false;
            if (marker.clientMessageId) {
              return message?.meta?.codexInterruptedClientMessageId === marker.clientMessageId;
            }
            return Boolean(marker.startedAt) && message.meta?.codexInterruptedStartedAt === marker.startedAt;
          });
          if (!hasCurrentInterruptedNotice) {
            session.messages.push(buildCodexInterruptedMessage(
              timestamp,
              marker.clientMessageId || '',
              marker.startedAt || '',
            ));
            advanceSessionNotification(session);
          }
          session.updated = timestamp;
          saveSession(session);
          plog?.('WARN', 'codex_activity_interrupted_on_startup', {
            sessionId,
            startedAt: marker.startedAt || null,
            clientMessageId: marker.clientMessageId || null,
          });
        } else {
          plog?.('WARN', 'codex_activity_marker_invalid_session', { sessionId, marker });
        }
      } catch (error: unknown) {
        plog?.('ERROR', 'codex_activity_marker_recovery_failed', {
          sessionId,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : null,
        });
      } finally {
        removeCodexActivityMarker(sessionId);
        cleanupRunDir(sessionId);
      }
    }
  }

  function recoverProcesses() {
    recoverCodexActivityMarkers();
    let runDirs: string[] = [];
    try {
      runDirs = fs.readdirSync(sessionsDir, { withFileTypes: true })
        .filter((item) => item.isDirectory() && item.name.endsWith('-run'))
        .map((item) => item.name);
    } catch {
      return;
    }
    for (const dirName of runDirs) {
      const sessionId = dirName.replace(/-run$/, '');
      const session = loadSession(sessionId);
      if (!session) {
        cleanupRunDir(sessionId);
        continue;
      }
      let pid = 0;
      try {
        pid = parseInt(fs.readFileSync(pidPath(sessionId), 'utf8'), 10) || 0;
      } catch (error: unknown) {
        // PID 文件缺失是正常恢复路径；权限或其他 IO 错误必须保留可观测性。
        if ((error as any)?.code !== 'ENOENT') {
          plog?.('WARN', 'process_recovery_pid_read_failed', {
            sessionId,
            code: (error as any)?.code || null,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const entry = buildStreamingEntry(null, session, {
        cwd: session.cwd || process.cwd(),
        channelKey: null,
        channelDescriptor: null,
        runtimeFingerprint: null,
      }, { pid });
      // 恢复时 buildStreamingEntry 用的是 Date.now()；用会话里最后一条 user 消息修正本轮起点，
      // 否则「等待时长」会被算成重启后的几十毫秒。
      const recoveredTurnStartedAtMs = resolveRecoveredTurnStartedAtMs(session);
      if (recoveredTurnStartedAtMs) entry.startedAtMs = recoveredTurnStartedAtMs;
      entry.proc = null;
      entry.pid = pid || null;
      // 受管服务的父管道已断开，监护进程会退出；恢复输出但绝不把这次中断当正常完成。
      if (getSessionAgent(session) === 'opencode' && fs.existsSync(path.join(sessionsDir, dirName, 'opencode-service'))) {
        entry.lastError = 'OpenCode 服务因网站重启中断，请检查历史后重新发送。';
      }
      if (getSessionAgent(session) === 'agy' && fs.existsSync(path.join(sessionsDir, dirName, 'agy-acp'))) {
        entry.lastError = 'Antigravity 任务因网站重启中断，可以在原会话继续发送。';
      }
      drainOutputFile(entry, (line) => {
        try {
          // replay：这是重启后的历史事件重放，不能触发只该对实时事件生效的运行时看门狗。
          processRuntimeEvent(entry, JSON.parse(line), sessionId, { checkpoint: false, replay: true });
        } catch (error: unknown) {
          plog?.('WARN', 'process_recovery_output_replay_failed', {
            sessionId,
            line: String(line).slice(0, 300),
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }, { flushRemainder: true });
      if (pid && isProcessRunning(pid)) {
        plog?.('INFO', 'recovery_alive', { sessionId: sessionId.slice(0, 8), pid, agent: getSessionAgent(session) });
        activeProcesses.set(sessionId, entry);
        startOutputPolling(entry);
      } else {
        let stderrText = '';
        try {
          stderrText = fs.readFileSync(errorPath(sessionId), 'utf8');
        } catch (error: unknown) {
          if ((error as any)?.code !== 'ENOENT') {
            plog?.('WARN', 'process_recovery_stderr_read_failed', {
              sessionId,
              code: (error as any)?.code || null,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
        finalizeProcess(entry, null, 'recovered', stderrText);
      }
    }
  }

  return {
    recoverCodexActivityMarkers,
    recoverProcesses,
  };
}
