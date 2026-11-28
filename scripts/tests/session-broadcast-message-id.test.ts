import assert from 'node:assert/strict';
import test from 'node:test';

import { createSessionBroadcast } from '../../srv/session-broadcast';

test('running assistant snapshot carries its stable messageId', () => {
  const viewer: any = { readyState: 1, sent: [] };
  const session: any = {
    id: 'session-1',
    title: 'Session',
    permissionMode: 'yolo',
    messages: [{ role: 'user', messageId: 'user-message-1', content: '请求' }],
  };
  const entry: any = {
    sessionId: 'session-1',
    runtimeId: 'runtime-1',
    assistantMessageId: 'assistant-message-1',
    assistantItemId: 'assistant-item-1',
    codexTurnId: 'turn-1',
    fullText: '回复',
    segments: [{ type: 'text', text: '回复' }],
    toolCalls: [],
    firstResponseAt: '2026-09-14T00:00:01.000Z',
    lastAppendedAt: '2026-09-14T00:00:02.000Z',
    viewers: new Set([viewer]),
  };
  const broadcast = createSessionBroadcast({
    activeProcesses: new Map([['session-1', entry]]),
    initialHistoryCount: 12,
    addViewer: () => {},
    buildSessionModelMeta: () => ({}),
    buildSessionRuntimeMeta: () => ({}),
    getAuthenticatedClients: () => [viewer],
    getSessionAgent: () => 'codex',
    logCodexSteeringDebug: () => {},
    plog: () => {},
    resolveSessionDisplayModel: () => 'display-model',
    saveSession: () => {},
    sendSessionList: () => {},
    sessionEventStore: {
      appendAndCommit: () => { throw new Error('legacy fallback should not append events'); },
    },
    sessionModelLabel: () => 'model-a',
    wsSend: (target: any, message: any) => { target.sent.push(message); },
    wsSessionMap: new Map(),
  });

  broadcast.sendSessionSnapshot(viewer, session, entry);
  const snapshot = viewer.sent.at(-1);
  const assistant = snapshot.messages.at(-1);

  assert.equal(snapshot.isRunning, true);
  assert.equal(assistant.messageId, 'assistant-message-1');
  assert.equal(assistant.assistantItemId, 'assistant-item-1');
  assert.equal(assistant.turnId, 'turn-1');
  assert.equal(assistant.status, 'streaming');
});
