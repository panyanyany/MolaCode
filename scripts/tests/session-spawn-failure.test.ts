import assert from 'node:assert/strict';
import test from 'node:test';

import { createProcessMessageHandler } from '../../srv/process-message-handler';

test('spawn spec failure sends a session-scoped error without a running snapshot', async () => {
  const viewer: any = { sent: [] };
  const session: any = { id: 'session-1', permissionMode: 'yolo', messages: [] };
  let snapshotCount = 0;
  const deps: any = {
    activeProcesses: new Map(),
    pendingSlashCommands: new Map(),
    pendingCompactRetries: new Map(),
    maxMessageAttachments: 4,
    wsSessionMap: new Map([[viewer, 'session-1']]),
    loadSession: () => session,
    saveSession: () => {},
    sendSessionList: () => {},
    getSessionAgent: () => 'codex',
    sessionModelLabel: () => 'model-a',
    buildSessionRuntimeMeta: () => ({}),
    getRuntimeSessionId: () => 'runtime-1',
    plog: () => {},
    wsSend: (target: any, message: any) => { target.sent.push(message); },
    normalizeMessageAttachments: (items: any[]) => items,
    resolveMessageAttachments: (items: any[]) => items,
    runDir: (id: string) => `/run/${id}`,
    outputPath: (id: string) => `/run/${id}/output`,
    errorPath: (id: string) => `/run/${id}/error`,
    pidPath: (id: string) => `/run/${id}/pid`,
    addViewer: () => {},
    broadcastSessionSnapshot: () => { snapshotCount += 1; },
    broadcastSessionListForSession: () => {},
    broadcastRunningSessionStart: () => { snapshotCount += 1; },
    handleSlashCommand: () => {},
    buildSpawnSpecForAgent: () => ({ error: '无效运行参数' }),
    startCodexAppServerTurn: () => false,
    runtimeConsumesPreparedInput: () => false,
    startOutputPolling: () => {},
    finalizeProcess: () => {},
    logReplyHistoryServer: () => {},
    compactStartMessage: () => '',
    buildStreamingEntry: () => ({ sessionId: 'session-1' }),
    collectLiveSessionViewers: () => [viewer],
  };

  await createProcessMessageHandler(deps).handleMessage(viewer, { sessionId: 'session-1', text: '继续' });

  const error = viewer.sent.find((message: any) => message.type === 'error');
  assert.equal(error.sessionId, 'session-1');
  assert.equal(error.message, '无效运行参数');
  assert.equal(snapshotCount, 0);
});
