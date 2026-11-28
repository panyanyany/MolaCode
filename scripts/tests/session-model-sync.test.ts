import test from 'node:test';
import assert from 'node:assert/strict';

type StorageMap = Map<string, string>;

function installBrowserMocks() {
  const storage: StorageMap = new Map();
  const documentMock = {
    getElementById() { return null; },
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
    },
  };
  const localStorageMock = {
    getItem(key: string) { return storage.has(key) ? storage.get(key)! : null; },
    setItem(key: string, value: string) { storage.set(key, String(value)); },
    removeItem(key: string) { storage.delete(key); },
    clear() { storage.clear(); },
  };

  Object.defineProperty(globalThis, 'document', {
    value: documentMock,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: localStorageMock,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'location', {
    value: {
      protocol: 'http:',
      host: 'localhost:8001',
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    value: (cb: FrameRequestCallback) => {
      cb(0);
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
}

test('applySessionSnapshot 在刷新 agent scoped UI 前先更新 currentModel', async () => {
  installBrowserMocks();

  const { setupSessionManager, applySessionSnapshot } = await import('../../src/session/manager');
  const { sessionState, composeState } = await import('../../src/state');

  sessionState.currentSessionId = null;
  sessionState.currentAgent = 'claude';
  sessionState.currentMode = 'yolo';
  sessionState.currentModel = 'old-model';
  sessionState.currentActiveRuntime = null;
  sessionState.currentRuntimeCount = 0;
  sessionState.currentCwd = null;
  sessionState.currentSessionRunning = false;
  sessionState.sessions = [];
  composeState.isGenerating = false;
  composeState.pendingText = '';
  composeState.activeToolCalls = new Map();

  let modelSeenDuringUiRefresh = '';

  setupSessionManager({
    updateCwdBadge: () => {},
    renderWorkspaceInsights: () => {},
    updateAgentScopedUI: () => {
      modelSeenDuringUiRefresh = sessionState.currentModel;
    },
    setSelectedAgent: () => {},
    setCurrentAgent: (agent: string) => {
      sessionState.currentAgent = agent;
    },
    getSavedModeForAgent: () => 'yolo',
    renderMessages: () => {},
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
    incrementRenderEpoch: () => {},
    clearPreviewCode: () => {},
    getSelectedAgent: () => 'claude',
  });

  applySessionSnapshot({
    sessionId: 'session-2',
    title: 'Test',
    agent: 'claude',
    mode: 'plan',
    model: 'new-model',
    activeRuntime: null,
    runtimeCount: 0,
    cwd: null,
    isRunning: false,
    historyTotal: 0,
    historyBuffered: 0,
    historyPending: false,
    messages: [],
  });

  assert.equal(modelSeenDuringUiRefresh, 'new-model');
  assert.equal(sessionState.currentModel, 'new-model');
});

test('applySessionSnapshot 以服务端停止快照重置当前流式状态', async () => {
  installBrowserMocks();

  const { setupSessionManager, applySessionSnapshot } = await import('../../src/session/manager');
  const { sessionState, composeState } = await import('../../src/state');

  sessionState.currentSessionId = 'session-running';
  sessionState.currentAgent = 'codex';
  sessionState.currentMode = 'yolo';
  sessionState.currentSessionRunning = true;
  composeState.isGenerating = true;
  composeState.pendingText = '正在生成';
  composeState.activeToolCalls = new Map([['tool-1', { name: 'exec' }]]);

  let rendered = false;
  setupSessionManager({
    updateCwdBadge: () => {},
    renderWorkspaceInsights: () => {},
    updateAgentScopedUI: () => {},
    setSelectedAgent: () => {},
    setCurrentAgent: () => {},
    getSavedModeForAgent: () => 'yolo',
    renderMessages: () => { rendered = true; },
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
    incrementRenderEpoch: () => {},
    clearPreviewCode: () => {},
    getSelectedAgent: () => 'codex',
  });

  applySessionSnapshot({
    sessionId: 'session-running',
    title: 'Running',
    agent: 'codex',
    mode: 'yolo',
    isRunning: false,
    messages: [{ role: 'user', content: '旧快照' }],
  });

  assert.equal(composeState.isGenerating, false);
  assert.equal(sessionState.currentSessionRunning, false);
  assert.equal(composeState.pendingText, '');
  assert.equal(composeState.activeToolCalls.has('tool-1'), false);
  assert.equal(rendered, true);
});

test('applySessionSnapshot 可同步过期快照状态但跳过消息重绘', async () => {
  installBrowserMocks();

  const { setupSessionManager, applySessionSnapshot } = await import('../../src/session/manager');
  const { sessionState, composeState } = await import('../../src/state');

  sessionState.currentSessionId = 'session-stale';
  sessionState.currentAgent = 'codex';
  sessionState.currentSessionRunning = false;
  composeState.isGenerating = false;

  let renderCount = 0;
  setupSessionManager({
    updateCwdBadge: () => {},
    renderWorkspaceInsights: () => {},
    updateAgentScopedUI: () => {},
    setSelectedAgent: () => {},
    setCurrentAgent: () => {},
    getSavedModeForAgent: () => 'yolo',
    renderMessages: () => { renderCount += 1; },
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
    incrementRenderEpoch: () => {},
    clearPreviewCode: () => {},
    getSelectedAgent: () => 'codex',
  });

  applySessionSnapshot({
    sessionId: 'session-stale',
    title: 'Stale',
    agent: 'codex',
    isRunning: false,
    messages: [{ role: 'user', content: '过期快照' }],
  }, { skipMessageRender: true });

  assert.equal(renderCount, 0);
  assert.equal(sessionState.currentSessionId, 'session-stale');
});
