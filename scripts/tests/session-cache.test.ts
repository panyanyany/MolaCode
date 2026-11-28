import assert from 'node:assert/strict';
import test from 'node:test';

function installBrowserMocks(): void {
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
}

test('权威会话快照不会把缓存中已删除的消息合并回来', async () => {
  installBrowserMocks();

  const { normalizeSessionSnapshot } = await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');
  sessionState.sessionCache = new Map([
    ['session-1', {
      snapshot: {
        sessionId: 'session-1',
        messages: [
          { role: 'user', content: '原始请求' },
          { role: 'assistant', content: '应该被删除的气泡 A' },
        ],
      },
    }],
  ] as any);

  const snapshot = normalizeSessionSnapshot({
    sessionId: 'session-1',
    agent: 'codex',
    historyPending: true,
    historyTotal: 2,
    historyBuffered: 2,
    messages: [{ role: 'user', content: '原始请求' }],
    replaceMessages: true,
  }, { preferIncomingMessages: true });

  assert.deepEqual(snapshot.messages, [{ role: 'user', content: '原始请求' }]);
  assert.equal(snapshot.replaceMessages, true);
});

test('普通历史窗口仍保留缓存合并能力', async () => {
  const { normalizeSessionSnapshot } = await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');
  sessionState.sessionCache = new Map([
    ['session-2', {
      snapshot: {
        sessionId: 'session-2',
        messages: [
          { role: 'user', content: '更早的请求' },
          { role: 'user', content: '当前请求' },
        ],
      },
    }],
  ] as any);

  const snapshot = normalizeSessionSnapshot({
    sessionId: 'session-2',
    agent: 'codex',
    historyPending: true,
    historyTotal: 3,
    historyBuffered: 1,
    messages: [{ role: 'user', content: '当前请求' }],
  });

  assert.deepEqual(snapshot.messages.map((message: any) => message.content), ['更早的请求', '当前请求']);
});

test('preload 小窗口合并时不会覆盖已有的历史缓存', async () => {
  const { mergeSnapshotMetadataPreservingMessages } = await import('../../src/ws/handlers');
  const { sessionState } = await import('../../src/state');
  const cachedMessages = Array.from({ length: 27 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `历史消息 ${index + 1}`,
  }));
  sessionState.sessionCache = new Map([
    ['session-preload', {
      snapshot: {
        sessionId: 'session-preload',
        messages: cachedMessages,
        historyBuffered: 27,
        historyPending: true,
        historyRemaining: 68,
        historyTotal: 95,
        complete: false,
      },
    }],
  ] as any);

  const merged = mergeSnapshotMetadataPreservingMessages({
    sessionId: 'session-preload',
    messages: cachedMessages.slice(-3),
    historyBuffered: 3,
    historyPending: true,
    historyRemaining: 92,
    historyTotal: 95,
    complete: false,
  });

  assert.equal(merged.messages.length, 27);
  assert.equal(merged.historyBuffered, 27);
  assert.equal(merged.historyRemaining, 68);
  assert.equal(merged.historyTotal, 95);
});

test('较大的普通快照可以补充缓存，但较小快照不能让消息数量回退', async () => {
  const { mergeSnapshotMetadataPreservingMessages } = await import('../../src/ws/handlers');
  const { sessionState } = await import('../../src/state');
  const cachedMessages = Array.from({ length: 3 }, (_, index) => ({ role: 'user', content: `旧窗口 ${index}` }));
  const largerMessages = Array.from({ length: 12 }, (_, index) => ({ role: 'user', content: `新窗口 ${index}` }));
  sessionState.sessionCache = new Map([
    ['session-window', { snapshot: { sessionId: 'session-window', messages: cachedMessages } }],
  ] as any);

  const larger = mergeSnapshotMetadataPreservingMessages({
    sessionId: 'session-window',
    messages: largerMessages,
  });
  assert.equal(larger.messages.length, 12);

  sessionState.sessionCache = new Map([
    ['session-window', { snapshot: { sessionId: 'session-window', messages: largerMessages } }],
  ] as any);
  const smaller = mergeSnapshotMetadataPreservingMessages({
    sessionId: 'session-window',
    messages: cachedMessages,
  });
  assert.equal(smaller.messages.length, 12);
});

test('历史加载期间缓存快照不能把已加载的 36 条消息缩回 12 条', async () => {
  installBrowserMocks();

  const { cacheSessionSnapshot } = await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');
  const loadedMessages = Array.from({ length: 36 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `消息 ${index + 1}`,
  }));
  sessionState.sessionCache = new Map([
    ['session-monotonic', {
      snapshot: {
        sessionId: 'session-monotonic',
        messages: loadedMessages,
        historyPending: true,
        historyBuffered: 36,
        historyTotal: 103,
        historyRemaining: 67,
        complete: false,
      },
    }],
  ] as any);

  cacheSessionSnapshot({
    sessionId: 'session-monotonic',
    messages: loadedMessages.slice(-12),
    historyPending: true,
    historyBuffered: 12,
    historyTotal: 103,
    historyRemaining: 91,
    complete: false,
  });

  const cached = (sessionState.sessionCache.get('session-monotonic') as any).snapshot;
  assert.equal(cached.messages.length, 36);
  assert.equal(cached.historyBuffered, 36);
  assert.equal(cached.historyRemaining, 67);
});

test('历史窗口无法对齐时仍保留较长缓存，不回退到短窗口', async () => {
  const { mergeCachedHistoryWindow } = await import('../../src/session/history-window-merge');
  const cachedMessages = Array.from({ length: 36 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `缓存消息 ${index + 1}`,
  }));
  const incomingMessages = Array.from({ length: 12 }, (_, index) => ({
    role: 'user',
    content: `服务端窗口消息 ${index + 1}`,
  }));

  const merged = mergeCachedHistoryWindow(
    { sessionId: 'session-window', historyPending: true },
    incomingMessages,
    cachedMessages,
    () => undefined,
  );

  assert.equal(merged.length, 36);
  assert.deepEqual(merged, cachedMessages);
});

test('前台重同步的部分历史状态不会被完整缓存状态覆盖', async () => {
  installBrowserMocks();

  const { mergeSnapshotMetadataPreservingMessages } = await import('../../src/ws/handlers');
  const { cacheSessionSnapshot, normalizeSessionSnapshot } = await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');
  const cachedMessages = Array.from({ length: 71 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `缓存消息 ${index + 1}`,
  }));
  sessionState.sessionCache = new Map([
    ['session-foreground', {
      snapshot: {
        sessionId: 'session-foreground',
        messages: cachedMessages,
        historyBuffered: 69,
        historyTotal: 71,
        historyPending: false,
        historyRemaining: 0,
        complete: true,
      },
    }],
  ] as any);

  const incoming = {
    sessionId: 'session-foreground',
    messages: cachedMessages.slice(-12),
    historyBuffered: 12,
    historyTotal: 71,
    historyPending: true,
    historyRemaining: 59,
    complete: false,
  };
  const normalized = normalizeSessionSnapshot(incoming);
  assert.equal(normalized.historyPending, true);
  assert.equal(normalized.complete, false);
  const merged = mergeSnapshotMetadataPreservingMessages(incoming);

  assert.equal(merged.messages.length, 71);
  assert.equal(merged.historyBuffered, 69);
  assert.equal(merged.historyTotal, 71);
  assert.equal(merged.historyPending, true);
  assert.equal(merged.historyRemaining, 2);
  assert.equal(merged.complete, false);

  cacheSessionSnapshot(merged);
  const cached = (sessionState.sessionCache.get('session-foreground') as any).snapshot;
  assert.equal(cached.historyPending, true);
  assert.equal(cached.complete, false);
});

test('authoritative pending 快照写入缓存时不回填旧长缓存', async () => {
  installBrowserMocks();

  const { cacheSessionSnapshot } = await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');
  const staleMessages = Array.from({ length: 36 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `旧缓存 ${index + 1}`,
  }));
  sessionState.sessionCache = new Map([
    ['session-authoritative', {
      snapshot: {
        sessionId: 'session-authoritative',
        messages: staleMessages,
        historyPending: true,
        historyBuffered: 36,
        historyTotal: 103,
        historyRemaining: 67,
        complete: false,
      },
    }],
  ] as any);

  cacheSessionSnapshot({
    sessionId: 'session-authoritative',
    messages: staleMessages.slice(-12),
    historyPending: true,
    historyBuffered: 12,
    historyTotal: 103,
    historyRemaining: 91,
    complete: false,
    authoritative: true,
  });

  const cached = (sessionState.sessionCache.get('session-authoritative') as any).snapshot;
  assert.equal(cached.messages.length, 12);
  assert.equal(cached.historyBuffered, 12);
  assert.equal(cached.authoritative, true);
});

test('replaceMessages pending 快照写入缓存时不回填被删除的旧消息', async () => {
  installBrowserMocks();

  const { cacheSessionSnapshot } = await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');
  const cachedMessages = [
    { role: 'user', content: '原始请求' },
    { role: 'assistant', content: '应该被截断的消息' },
  ];
  sessionState.sessionCache = new Map([
    ['session-truncated', {
      snapshot: {
        sessionId: 'session-truncated',
        messages: cachedMessages,
        historyPending: true,
        historyBuffered: 2,
        historyTotal: 2,
        historyRemaining: 0,
        complete: false,
      },
    }],
  ] as any);

  cacheSessionSnapshot({
    sessionId: 'session-truncated',
    messages: [{ role: 'user', content: '原始请求' }],
    historyPending: true,
    historyBuffered: 1,
    historyTotal: 1,
    historyRemaining: 0,
    complete: false,
    replaceMessages: true,
  });

  const cached = (sessionState.sessionCache.get('session-truncated') as any).snapshot;
  assert.deepEqual(cached.messages, [{ role: 'user', content: '原始请求' }]);
  assert.equal(cached.historyBuffered, 1);
});

// 回归：运行态字段在快照合并时不能被丢掉，否则流式气泡会退回「完成」且不再显示等待子代理。
test('运行中 assistant 的 status 与 turnStartedAt 在快照合并后保留', async () => {
  installBrowserMocks();

  const { normalizeSessionSnapshot } = await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');
  const cachedAssistant = {
    role: 'assistant',
    content: '部分内容',
    status: 'streaming',
    turnStartedAt: '2026-09-30T12:53:15.922Z',
    firstResponseAt: '2026-09-30T12:53:20.000Z',
    lastAppendedAt: '2026-09-30T12:53:25.000Z',
  };
  sessionState.sessionCache = new Map([
    ['session-stream', {
      snapshot: {
        sessionId: 'session-stream',
        messages: [{ role: 'user', content: '问题' }, cachedAssistant],
      },
    }],
  ] as any);

  const snapshot = normalizeSessionSnapshot({
    sessionId: 'session-stream',
    agent: 'opencode',
    isRunning: true,
    messages: [
      { role: 'user', content: '问题' },
      { role: 'assistant', content: '部分内容', firstResponseAt: '2026-09-30T12:53:20.000Z' },
    ],
  });

  const assistant = snapshot.messages.at(-1) as any;
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.status, 'streaming');
  assert.equal(assistant.turnStartedAt, '2026-09-30T12:53:15.922Z');
});
