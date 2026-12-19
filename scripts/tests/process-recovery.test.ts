import assert from 'node:assert/strict';
import test from 'node:test';

import { createProcessRecovery } from '../../srv/process-recovery';

function createFs(files: Record<string, string>, directories: string[] = []) {
  return {
    existsSync: (path: string) => Object.hasOwn(files, path),
    readdirSync: () => directories.map((name) => ({ isDirectory: () => true, name })),
    readFileSync: (path: string) => {
      if (!Object.hasOwn(files, path)) throw new Error('missing');
      return files[path];
    },
  };
}

test('重启恢复兼容旧中断记录，并按原请求去重新提示', () => {
  const sessionId = 'session-1';
  const markerPath = `/run/${sessionId}-run/marker`;
  const marker = { sessionId, clientMessageId: 'msg-1', startedAt: '2026-09-14T00:00:00.000Z' };
  const session: any = {
    id: sessionId,
    messages: [{
      role: 'system',
      retryAction: { type: 'codex_interrupted_retry' },
      meta: { codexInterruptedClientMessageId: marker.clientMessageId },
    }],
  };
  const saved: any[] = [];
  const cleaned: string[] = [];
  const deps: any = {
    activeProcesses: new Map(),
    sessionsDir: '/run',
    fs: createFs({ [markerPath]: JSON.stringify(marker) }, [`${sessionId}-run`]),
    plog: () => {},
    codexActivityMarkerPath: (id: string) => `/run/${id}-run/marker`,
    pidPath: (id: string) => `/run/${id}-run/pid`,
    errorPath: (id: string) => `/run/${id}-run/error.log`,
    cleanupRunDir: (id: string) => cleaned.push(id),
    loadSession: () => session,
    saveSession: (target: any) => saved.push(target),
    getSessionAgent: () => 'codex',
    removeCodexActivityMarker: () => {},
    buildStreamingEntry: () => ({}),
    drainOutputFile: () => {},
    processRuntimeEvent: () => {},
    finalizeProcess: () => {},
    startOutputPolling: () => {},
    isProcessRunning: () => true,
  };
  const recovery = createProcessRecovery(deps);

  recovery.recoverCodexActivityMarkers();

  assert.equal(session.messages.length, 1);
  assert.equal(session.notificationVersion, undefined, '已存在同 marker 提示时不重复推进未读版');
  assert.deepEqual(saved, [session]);
  assert.deepEqual(cleaned, [sessionId]);

  session.messages = [];
  recovery.recoverCodexActivityMarkers();
  recovery.recoverCodexActivityMarkers();
  assert.equal(session.messages.length, 1);
  assert.equal(session.notificationVersion, 1, '首次补写中断提示时推进一次未读版');
  assert.equal(session.messages[0].retryAction, undefined);
  assert.equal(session.messages[0].meta.codexInterruptedClientMessageId, marker.clientMessageId);
  assert.equal(session.notificationVersion, 1, '同 marker 重复恢复不再次提醒');
});

test('recoverProcesses starts polling only when the recovered pid is alive', () => {
  const sessionId = 'session-1';
  const session: any = { id: sessionId, cwd: '/tmp' };
  const activeProcesses = new Map();
  const started: string[] = [];
  const finalized: string[] = [];
  const deps: any = {
    activeProcesses,
    sessionsDir: '/run',
    fs: createFs({
      '/run/session-1-run/pid': '1234',
      '/run/session-1-run/error.log': '',
    }, [`${sessionId}-run`]),
    plog: () => {},
    codexActivityMarkerPath: (id: string) => `/run/${id}-run/marker`,
    pidPath: (id: string) => `/run/${id}-run/pid`,
    errorPath: (id: string) => `/run/${id}-run/error.log`,
    cleanupRunDir: () => {},
    loadSession: () => session,
    saveSession: () => {},
    getSessionAgent: () => 'codex',
    removeCodexActivityMarker: () => {},
    buildStreamingEntry: (_ws: any, target: any) => ({ sessionId: target.id }),
    drainOutputFile: () => {},
    processRuntimeEvent: () => {},
    finalizeProcess: (entry: any) => finalized.push(entry.sessionId),
    startOutputPolling: (entry: any) => started.push(entry.sessionId),
    isProcessRunning: () => true,
  };
  const recovery = createProcessRecovery(deps);

  recovery.recoverProcesses();

  assert.equal(activeProcesses.has(sessionId), true);
  assert.deepEqual(started, [sessionId]);
  assert.deepEqual(finalized, []);
});

// 原生服务通过监护进程回收；恢复只重放输出并报告中断，不重新投递用户消息。
test('受管 OpenCode 服务恢复保留中断原因，不能误报正常完成', () => {
  const finalized: any[] = [];
  const deps: any = {
    activeProcesses: new Map(), sessionsDir: '/run',
    fs: createFs({ '/run/session-1-run/opencode-service': 'http-sse' }, ['session-1-run']),
    codexActivityMarkerPath: () => '/absent', pidPath: () => '/absent-pid', errorPath: () => '/absent-error',
    cleanupRunDir() {}, loadSession: () => ({ id: 'session-1', agent: 'opencode', messages: [] }), saveSession() {},
    getSessionAgent: () => 'opencode', removeCodexActivityMarker() {},
    buildStreamingEntry: () => ({ sessionId: 'session-1' }), drainOutputFile() {}, processRuntimeEvent() {},
    finalizeProcess: (entry: any) => finalized.push(entry), startOutputPolling() {}, isProcessRunning: () => false,
  };
  createProcessRecovery(deps).recoverProcesses();
  assert.equal(finalized.length, 1);
  assert.match(finalized[0].lastError, /重启中断/);
  assert.equal(deps.activeProcesses.size, 0);
});
