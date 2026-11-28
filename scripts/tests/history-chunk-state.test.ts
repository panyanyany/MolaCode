import assert from 'node:assert/strict';
import test from 'node:test';

function installDocumentMock(): void {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, String(value)),
      removeItem: (key: string) => storage.delete(key),
      clear: () => storage.clear(),
    },
  });
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { protocol: 'http:', host: 'localhost:8001' },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      readyState: 'loading',
      addEventListener: () => undefined,
      querySelector: () => null,
      dispatchEvent: () => true,
    },
  });
}

test('后台历史块完成时不受当前会话 pending 状态污染', async () => {
  installDocumentMock();

  const { setupMessageHandlers, handleServerMessage } = await import('../../src/ws/handlers');
  const { sessionState } = await import('../../src/state');
  const { seedHistoryTask, startHistoryTask, clearHistoryTasks } = await import('../../src/session/history-task-queue');

  clearHistoryTasks();
  sessionState.currentSessionId = 'session-current';
  sessionState.currentHistoryPending = true;
  sessionState.currentHistoryLoading = true;
  sessionState.currentHistoryBuffered = 999;
  sessionState.sessionCache = new Map([
    ['session-background', {
      snapshot: {
        sessionId: 'session-background',
        messages: [
          { role: 'user', content: '第 3 条' },
          { role: 'assistant', content: '第 4 条' },
        ],
        historyBuffered: 2,
        historyTotal: 4,
        historyPending: true,
        complete: false,
      },
    }],
  ] as any);

  setupMessageHandlers({
    sessionState,
    composeState: { isGenerating: false },
    prependHistoryMessages: () => {
      throw new Error('后台历史块不应写入当前视图');
    },
    isBlockingSessionLoad: () => false,
  } as any);

  const task = startHistoryTask('session-background', {
    pending: true,
    total: 4,
    buffered: 2,
  });
  handleServerMessage({
    type: 'session_history_chunk',
    sessionId: 'session-background',
    requestSeq: task.requestSeq,
    messages: [
      { role: 'user', content: '第 1 条' },
      { role: 'assistant', content: '第 2 条' },
    ],
    remaining: 0,
    historyRemaining: 0,
    historyBuffered: 4,
    historyTotal: 4,
    loadedCountBefore: 2,
    loadSource: 'background_test',
    loadKind: 'history_page',
    loadScope: 'out_of_session',
  });

  const cached = (sessionState.sessionCache.get('session-background') as any).snapshot;
  assert.deepEqual(cached.messages.map((message: any) => message.content), [
    '第 1 条',
    '第 2 条',
    '第 3 条',
    '第 4 条',
  ]);
  assert.equal(cached.complete, true);
  assert.equal(cached.historyPending, false);
  assert.equal(cached.historyBuffered, 4);

  // 当前会话仍处于自己的 pending 历史任务中，不能被后台响应改写。
  assert.equal(sessionState.currentHistoryPending, true);
  assert.equal(sessionState.currentHistoryBuffered, 999);
  clearHistoryTasks();
});

test('preload 合并长缓存后刷新侧边栏已加载数量', async t => {
  installDocumentMock();

  const { setupMessageHandlers, handleServerMessage, captureMessageHandlerCheckpoint, restoreMessageHandlerCheckpoint } = await import('../../src/ws/handlers');
  const { sessionState, connectionState } = await import('../../src/state');
  const cachedMessages = Array.from({ length: 12 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `历史消息 ${index + 1}`,
  }));
  sessionState.currentSessionId = 'session-current';
  sessionState.sessionCache = new Map([
    ['session-preload', {
      snapshot: {
        sessionId: 'session-preload',
        messages: cachedMessages,
        historyBuffered: 12,
        historyPending: true,
        historyTotal: 24,
        complete: false,
      },
    }],
  ] as any);

  const updatedSessionIds: string[] = [];
  setupMessageHandlers({
    sessionState,
    connectionState,
    composeState: { isGenerating: false },
    updateSessionItemLoadedMessageCount: (sessionId: string) => updatedSessionIds.push(sessionId),
  } as any);

  // 预览只能结算匹配的在途任务；通过正式检查点入口恢复身份，不能再投递无归属回包。
  const checkpoint = captureMessageHandlerCheckpoint();
  t.after(() => restoreMessageHandlerCheckpoint(checkpoint));
  restoreMessageHandlerCheckpoint({ ...checkpoint, preloadingSessionIds: ['session-preload'],
    previewFallbacks: [{ id: 'session-preload', requestId: 'merge-preview', version: null, wantedVersion: null, remainingMs: 10000 }] });

  handleServerMessage({
    type: 'session_info',
    sessionId: 'session-preload',
    preloadOnly: true,
    loadRequestId: 'merge-preview',
    updated: new Date().toISOString(),
    messages: cachedMessages.slice(-3),
    historyBuffered: 3,
    historyPending: true,
    historyRemaining: 21,
    historyTotal: 24,
    complete: false,
  });

  const cached = (sessionState.sessionCache.get('session-preload') as any).snapshot;
  assert.equal(cached.messages.length, 12);
  assert.equal(cached.historyBuffered, 12);
  assert.deepEqual(updatedSessionIds, ['session-preload']);
});

test('preload 不推进基线，同序号权威快照更新视图并接续有序事件', async (t) => {
  installDocumentMock();
  const { setupMessageHandlers, handleServerMessage } = await import('../../src/ws/handlers');
  const { sessionState, connectionState } = await import('../../src/state');
  const originalSessionState = { ...sessionState };
  const originalSocket = connectionState.ws;
  const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  t.after(() => {
    Object.assign(sessionState, originalSessionState);
    connectionState.ws = originalSocket;
    if (originalWebSocket) Object.defineProperty(globalThis, 'WebSocket', originalWebSocket);
    else Reflect.deleteProperty(globalThis, 'WebSocket');
  });
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: { OPEN: 1 } });
  const sent: any[] = [];
  connectionState.ws = { readyState: 1, send: (value: string) => sent.push(JSON.parse(value)) } as any;
  const sessionId = 'preload-authoritative-sequence';
  sessionState.currentSessionId = sessionId;
  sessionState.currentSessionRunning = false;
  sessionState.activeSessionLoad = { sessionId, blocking: true } as any;
  sessionState.sessionCache = new Map();
  const applied: any[] = [];
  let finished = 0;
  setupMessageHandlers({
    sessionState,
    composeState: { isGenerating: false },
    isBlockingSessionLoad: () => true,
    applySessionSnapshot: (snapshot: any, options: any) => applied.push({ snapshot, options }),
    finalizeLoadedSession: () => { finished++; sessionState.activeSessionLoad = null; },
    finishSessionSwitch: () => undefined,
  } as any);
  // 通过真实 handler 和 ACK 观察基线，不直接调用序号策略伪造通过结果。
  const snapshot = (content: string) => ({
    sessionId, messages: [{ role: 'assistant', content }],
    authoritative: true, historyBuffered: 1, historyTotal: 1, historyPending: false,
  });
  const event = (seq: number, content: string) => ({
    type: 'session_event',
    event: {
      eventId: `${sessionId}-${seq}`, sessionId, sessionSeq: seq,
      type: 'session_snapshot', timestamp: '2026-09-08T00:00:00.000Z',
      payload: { snapshot: snapshot(content) },
    },
  });
  handleServerMessage({ type: 'session_info', ...snapshot('预览'), authoritative: false, preloadOnly: true, eventSequence: 7 });
  assert.equal(applied.length, 0);
  assert.equal(finished, 0);
  assert.equal(sessionState.activeSessionLoad?.sessionId, sessionId);
  handleServerMessage(event(1, '连续事件 1'));
  assert.deepEqual(sent.at(-1), { type: 'session_event_ack', sessionId, lastAppliedSeq: 1 });

  sessionState.activeSessionLoad = { sessionId, blocking: true } as any;
  handleServerMessage({ type: 'session_info', ...snapshot('权威消息'), eventSequence: 7 });
  assert.equal(applied.at(-1).snapshot.messages[0].content, '权威消息');
  assert.equal(applied.at(-1).options.skipMessageRender, false);
  const cached = (sessionState.sessionCache.get(sessionId) as any).snapshot;
  assert.equal(cached.messages[0].content, '权威消息');
  assert.equal(cached.historyBuffered, 1);
  assert.equal(cached.historyTotal, 1);
  assert.equal(cached.historyPending, false);
  assert.equal(sessionState.activeSessionLoad, null);
  assert.equal(finished, 2);

  const terminal = event(8, '连续事件 8');
  const terminalLogs: string[] = [];
  const info = console.info;
  console.info = line => { if (typeof line === 'string') terminalLogs.push(line); };
  try {
    handleServerMessage({ ...terminal, event: { ...terminal.event, payload: {
      ...terminal.event.payload, turnTerminal: true,
    } } });
  } finally {
    console.info = info;
  }
  assert.ok(terminalLogs.some(line => line.includes('ws:terminal-event:received') &&
    line.includes(terminal.event.eventId)));
  assert.ok(terminalLogs.some(line => line.includes('ws:terminal-event:apply-result') &&
    line.includes('"outcome":"applied"')));
  assert.equal(applied.at(-1).snapshot.messages[0].content, '连续事件 8');
  assert.deepEqual(sent.at(-1), { type: 'session_event_ack', sessionId, lastAppliedSeq: 8 });
  assert.equal(sent.some((message) => message.type === 'replay_session_events'), false);
});
