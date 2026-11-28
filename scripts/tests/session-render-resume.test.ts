import assert from 'node:assert/strict';
import test from 'node:test';

type StorageMap = Map<string, string>;

function installBrowserMocks() {
  const storage: StorageMap = new Map();
  const messagesDiv = {
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    children: [],
    dataset: {} as Record<string, string>,
    classList: { add() {}, remove() {} },
    querySelectorAll() { return []; },
  };
  const documentMock = {
    getElementById(id: string) {
      return id === 'messages' ? messagesDiv : null;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    dispatchEvent() { return true; },
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
    readyState: 'complete',
    body: {
      appendChild() {},
      removeChild() {},
      classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
    },
  };
  const localStorageMock = {
    getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
    setItem: (key: string, value: string) => storage.set(key, String(value)),
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
  };

  Object.defineProperty(globalThis, 'document', { value: documentMock, configurable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, configurable: true });
  Object.defineProperty(globalThis, 'location', {
    value: { protocol: 'http:', host: 'localhost:8001' },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    value: (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'CustomEvent', {
    value: class CustomEventMock {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    configurable: true,
  });
  return messagesDiv;
}

function setupManager(incrementRenderEpoch: () => void, renderMessages: (messages: any[]) => void) {
  // 动态导入必须在浏览器 mock 就绪后执行，避免 constants 读取 location 失败。
  return import('../../src/session/manager').then(({ setupSessionManager }) => {
    setupSessionManager({
      updateCwdBadge: () => {},
      renderWorkspaceInsights: () => {},
      updateAgentScopedUI: () => {},
      setSelectedAgent: () => {},
      setCurrentAgent: () => {},
      getSavedModeForAgent: () => 'yolo',
      renderMessages,
      ensureStreamingPlaceholderVisible: () => {},
      renderPendingAttachments: () => {},
      highlightActiveSession: () => {},
      renderSessionList: () => {},
      closeSidebar: () => {},
      scrollToBottom: () => {},
      buildWelcomeMarkup: () => '',
      setStatsDisplay: () => {},
      getVisibleSessions: () => [],
      getSessionUpdatedTimestamp: () => 0,
      incrementRenderEpoch,
      clearPreviewCode: () => {},
      getSelectedAgent: () => 'codex',
    });
  });
}

test('同会话完成同步保留正在进行的分批渲染 epoch', async () => {
  installBrowserMocks();
  let epochCount = 0;
  await setupManager(() => { epochCount += 1; }, () => {});
  const { openSession } = await import('../../src/session/manager');
  const { sessionState } = await import('../../src/state');
  const { connectionState } = await import('../../src/state');

  sessionState.currentSessionId = 'session-current';
  const sent: unknown[] = [];
  connectionState.ws = {
    readyState: 1,
    send: (data: string) => { sent.push(JSON.parse(data)); },
  } as any;

  openSession('session-current', { forceSync: true, blocking: false });

  assert.equal(epochCount, 0);
  assert.equal(sent.some((item) => (item as any)?.type === 'load_session'), true);
});

test('stale 快照不能跳过未完成的消息树渲染', async () => {
  const messagesDiv = installBrowserMocks();
  let renderCount = 0;
  await setupManager(() => {}, () => { renderCount += 1; });
  const { applySessionSnapshot } = await import('../../src/session/manager');
  const { sessionState } = await import('../../src/state');

  sessionState.currentSessionId = 'session-current';
  // 必须同时给出会话归属：完成标记只在“同一个会话的消息树”上才有意义。
  messagesDiv.dataset.renderSessionId = 'session-current';
  messagesDiv.dataset.renderComplete = 'false';

  applySessionSnapshot({
    sessionId: 'session-current',
    agent: 'codex',
    mode: 'yolo',
    model: '',
    isRunning: false,
    historyTotal: 1,
    historyBuffered: 1,
    historyPending: false,
    messages: [{ role: 'assistant', content: 'current' }],
  }, { skipMessageRender: true });

  assert.equal(renderCount, 1);
});

test('已完成的同会话消息树仍然允许跳过 stale 快照渲染', async () => {
  const messagesDiv = installBrowserMocks();
  let renderCount = 0;
  await setupManager(() => {}, () => { renderCount += 1; });
  const { applySessionSnapshot } = await import('../../src/session/manager');
  const { sessionState } = await import('../../src/state');

  sessionState.currentSessionId = 'session-current';
  messagesDiv.dataset.renderSessionId = 'session-current';
  messagesDiv.dataset.renderComplete = 'true';

  applySessionSnapshot({
    sessionId: 'session-current',
    agent: 'codex',
    mode: 'yolo',
    model: '',
    isRunning: false,
    historyTotal: 1,
    historyBuffered: 1,
    historyPending: false,
    messages: [{ role: 'assistant', content: 'current' }],
  }, { skipMessageRender: true });

  // 回归：加上会话作用域后，正常完成的消息树不能被误判成未完成而重复全量重绘。
  assert.equal(renderCount, 0);
});

// 使用真实 manager 绘制入口，验证刷新决策不会被已完成消息树的跳过逻辑吞掉。
test('同序号新版本权威刷新会进入已完成消息树的绘制入口', async () => {
  const messagesDiv = installBrowserMocks();
  const { sessionState, composeState } = await import('../../src/state');
  const { decideSessionSnapshotApplication } = await import('../../src/session/snapshot-sequence');
  const { applySessionSnapshot } = await import('../../src/session/manager');
  let renderedContent = '';
  await setupManager(() => {}, (messages) => {
    renderedContent = String(messages.at(-1)?.content || '');
  });
  const sessionId = 'same-sequence-render';
  sessionState.currentSessionId = sessionId;
  composeState.isGenerating = false;
  messagesDiv.dataset.renderSessionId = sessionId;
  messagesDiv.dataset.renderComplete = 'true';
  const snapshot = {
    sessionId, agent: 'codex', mode: 'yolo', model: '', authoritative: true,
    updated: '2026-10-14T13:37:18.867Z', isRunning: true,
    historyTotal: 1, historyBuffered: 1, historyPending: false,
    messages: [{ role: 'assistant', messageId: 'live', status: 'streaming', content: '最新正文' }],
  };
  const decision = decideSessionSnapshotApplication({
    message: { eventSequence: 7 }, knownSequence: 7, isActiveSessionLoadResponse: true,
    cached: { snapshot: { updated: '2026-10-14T13:34:32.527Z' } }, snapshot,
  });
  applySessionSnapshot(snapshot, { skipMessageRender: decision.isStaleSnapshot });
  assert.equal(renderedContent, '最新正文');
});
