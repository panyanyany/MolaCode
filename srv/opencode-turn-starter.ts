import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OpenCodeService, type OpenCodeRunSpec } from './opencode-service';
import type { PlogFn, RuntimeEntryLike, SessionLike, ViewerLike } from './process-runner-types';

type StarterDeps = {
  runDir: (id: string) => string;
  outputPath: (id: string) => string;
  pidPath: (id: string) => string;
  activeProcesses: Map<string, RuntimeEntryLike>;
  buildStreamingEntry: (viewer: ViewerLike, session: SessionLike, spec: OpenCodeRunSpec, proc: null) => RuntimeEntryLike;
  collectLiveSessionViewers: (id: string, entry: RuntimeEntryLike) => void;
  broadcastRunningSessionStart: (session: SessionLike, entry: RuntimeEntryLike, state: { isRunning: boolean }) => void;
  processRuntimeEvent: (entry: RuntimeEntryLike, event: Record<string, unknown>, id: string) => void;
  finalizeProcess: (entry: RuntimeEntryLike, code: number, signal: string | null, error: string) => void;
  plog?: PlogFn;
};

/** 先持久化再推进游标和投影，实时路径不重复读取累计文件。 */
export function persistOpenCodeEvent(entry: RuntimeEntryLike, event: Record<string, unknown>,
  project: StarterDeps['processRuntimeEvent']): void {
  if (entry.finalized) return;
  const line = JSON.stringify(event) + '\n';
  fs.appendFileSync(entry.outputPath!, line);
  // 错误示范：逐事件 drain 会反复读取整个累计文件；先推进字符游标再投影，
  // 即使投影触发同步收尾，reader 也不会重放本条及此前事件。
  entry.outputOffset = (entry.outputOffset || 0) + line.length;
  project(entry, event, entry.sessionId);
}

/** 启动装配和实时事件投影集中在此，恢复仍使用持久化 JSONL reader。 */
export function createOpenCodeTurnStarter(deps: StarterDeps) {
  const service = new OpenCodeService({
    plog: deps.plog,
    spawned(entry) {
      fs.writeFileSync(path.join(deps.runDir(entry.sessionId), 'opencode-service'), 'http-sse');
      fs.writeFileSync(deps.pidPath(entry.sessionId), String(entry.pid || ''));
    },
    emit: (entry, event) => persistOpenCodeEvent(entry, event, deps.processRuntimeEvent),
    finish: deps.finalizeProcess,
  });
  return {
    closeAll: () => service.closeAll(),
    start(viewer: ViewerLike, session: SessionLike, spec: OpenCodeRunSpec, onStarted: () => void) {
      fs.mkdirSync(deps.runDir(session.id), { recursive: true });
      fs.writeFileSync(deps.outputPath(session.id), '');
      const entry = deps.buildStreamingEntry(viewer, session, spec, null);
      entry.openCodeService = true;
      deps.collectLiveSessionViewers(session.id, entry);
      deps.activeProcesses.set(session.id, entry);
      deps.broadcastRunningSessionStart(session, entry, { isRunning: true });
      service.start(session, spec, entry, () => {
        deps.plog?.('INFO', 'process_spawn', {
          sessionId: session.id.slice(0, 8), pid: entry.pid, agent: 'opencode',
          mode: spec.mode, model: spec.opencodeInput.model || 'default', resume: !!spec.resume,
          transport: 'http-sse', command: process.execPath,
          args: [fileURLToPath(new URL('./opencode-serve.cjs', import.meta.url)), spec.command, spec.useShell ? 'shell' : 'direct'],
          nativeCommand: spec.command, nativeArgs: ['serve', '--hostname', '127.0.0.1', '--port', '0'],
          variant: spec.opencodeInput.variant || null,
        });
        onStarted();
      });
    },
  };
}
