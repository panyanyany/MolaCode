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

function createMessages(count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `message-${index}`,
    clientMessageId: `message-${index}`,
  }));
}

test('turn-start tail snapshot preserves cached complete history', async () => {
  installBrowserMocks();
  const { normalizeSessionSnapshot, cacheSessionSnapshot } = await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');
  const cachedMessages = createMessages(18);
  const tailMessages = cachedMessages.slice(-2);

  sessionState.sessionCache = new Map([
    ['session-tail', {
      snapshot: {
        sessionId: 'session-tail',
        messages: cachedMessages,
        historyBuffered: 18,
        historyTotal: 18,
        historyPending: false,
      },
    }],
  ] as any);

  const normalized = normalizeSessionSnapshot({
    sessionId: 'session-tail',
    agent: 'codex',
    isRunning: true,
    projection: 'turn_start_tail',
    messages: tailMessages,
    historyBuffered: 2,
    historyTotal: 18,
    historyPending: true,
  });
  cacheSessionSnapshot(normalized);

  assert.equal(normalized.messages.length, 18);
  const cached = sessionState.sessionCache.get('session-tail')?.snapshot as any;
  assert.equal(cached.messages.length, 18);
  assert.equal(cached.historyBuffered, 18);
  assert.equal(cached.historyTotal, 18);
  assert.equal(normalized.historyBuffered, 18);
  // 已知边界：pending 快照不能因为缓存完整就自行伪装成 complete；
  // 权威加载仍负责最终确认完整状态。
  assert.equal(cached.historyPending, false);
  assert.equal(cached.complete, true);
  assert.equal(cached.projection, 'turn_start_tail');
});

test('preview projection never truncates cached assistant content', async () => {
  installBrowserMocks();
  const { normalizeSessionSnapshot, cacheSessionSnapshot } = await import('../../src/session/cache');
  const { mergeSnapshotHistoryWindow } = await import('../../src/session/history-window-policy');
  const { sessionState } = await import('../../src/state');
  const fullSegments = Array.from({ length: 114 }, (_, index) => ({ type: 'text', text: `segment-${index}-${'x'.repeat(50)}` }));
  const fullAssistant = {
    role: 'assistant',
    content: 'A'.repeat(867),
    segments: fullSegments,
    toolCalls: Array.from({ length: 111 }, (_, index) => ({ id: `tool-${index}`, name: 'Shell', result: 'r'.repeat(500) })),
    timestamp: '2026-10-02T09:53:00.309Z',
  };

  sessionState.sessionCache = new Map([['session-preview', {
    snapshot: {
      sessionId: 'session-preview',
      messages: [{ role: 'user', content: 'hello' }, fullAssistant],
      historyBuffered: 2,
      historyTotal: 2,
      historyPending: false,
      complete: true,
      updated: '2026-10-02T10:11:37.148Z',
    },
    version: '2026-10-02T10:11:37.148Z',
  }]]) as any;

  // 服务端侧边栏预览：正文截断到 800、segment/toolCall 只留尾部 20 条。
  const normalized = normalizeSessionSnapshot({
    sessionId: 'session-preview',
    agent: 'opencode',
    preloadOnly: true,
    projection: 'preview',
    messages: [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: `${'A'.repeat(800)}…`,
        segments: fullSegments.slice(-20),
        toolCalls: [],
        timestamp: '2026-10-02T09:53:00.309Z',
      },
    ],
    historyBuffered: 2,
    historyTotal: 2,
    historyPending: false,
    updated: '2026-10-02T10:11:37.148Z',
  }, { preferIncomingMessages: false });
  const cachedSnapshot = mergeSnapshotHistoryWindow(sessionState.sessionCache.get('session-preview')!.snapshot as any, normalized);
  cacheSessionSnapshot(cachedSnapshot);

  const cached = sessionState.sessionCache.get('session-preview')!.snapshot as any;
  const assistant = cached.messages.find((message: any) => message.role === 'assistant');
  assert.equal(assistant.content.length, 867);
  assert.equal(assistant.segments.length, 114);
  assert.equal(assistant.toolCalls.length, 111);
  // preview 不能冒充完整权威快照，否则 weak 缓存会被判 strong，切回会话不再拉权威内容。
  assert.equal(cached.complete, false);
  assert.equal(normalized.complete, false);
});

test('cold client keeps a turn-start tail window pending for authoritative loading', async () => {
  installBrowserMocks();
  const { normalizeSessionSnapshot } = await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');
  sessionState.sessionCache = new Map();
  const messages = createMessages(18);

  const snapshot = normalizeSessionSnapshot({
    sessionId: 'session-cold',
    agent: 'codex',
    isRunning: true,
    messages: messages.slice(-2),
    historyBuffered: 2,
    historyTotal: 18,
    historyPending: true,
  });

  assert.equal(snapshot.messages.length, 2);
  assert.equal(snapshot.historyBuffered, 2);
  assert.equal(snapshot.historyTotal, 18);
  assert.equal(snapshot.historyPending, true);
});
