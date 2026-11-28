import assert from 'node:assert/strict';
import test from 'node:test';

// 回归：观察「别的设备起的运行中会话」时，本端 isGenerating=false、只有共享的
// currentSessionRunning=true。此时 applySessionSnapshot 必须走正常重渲染（不能跳过），
// 否则新到达的 user 消息不显示、且流式占位会把上一轮 assistant 气泡 adopt 成流式气泡
// （表现为「气泡合并 + 我的气泡丢失」）。

function installBrowserMocks() {
  const storage = new Map<string, string>();
  const messagesDiv: any = {
    scrollTop: 0, scrollHeight: 0, clientHeight: 0, children: [], dataset: {},
    classList: { add() {}, remove() {} }, querySelectorAll() { return []; }, innerHTML: '',
  };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      getElementById: (id: string) => (id === 'messages' ? messagesDiv : null),
      querySelector() { return null; },
      querySelectorAll() { return []; },
      dispatchEvent() { return true; },
      addEventListener() {}, removeEventListener() {},
      activeElement: null, readyState: 'complete',
      body: { appendChild() {}, removeChild() {}, classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} } },
    },
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
      setItem: (k: string, v: string) => storage.set(k, String(v)),
      removeItem: (k: string) => storage.delete(k), clear: () => storage.clear(),
    },
  });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: 'localhost:8001' } });
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: (cb: FrameRequestCallback) => { cb(0); return 1; } });
  Object.defineProperty(globalThis, 'CustomEvent', {
    configurable: true,
    value: class { type: string; detail: unknown; constructor(type: string, d?: { detail?: unknown }) { this.type = type; this.detail = (d as any)?.detail; } },
  });
  return messagesDiv;
}

function setupManager(onRender: () => void) {
  return import('../../src/session/manager').then(({ setupSessionManager }) => {
    setupSessionManager({
      updateCwdBadge: () => {}, renderWorkspaceInsights: () => {}, updateAgentScopedUI: () => {},
      setSelectedAgent: () => {}, setCurrentAgent: () => {}, getSavedModeForAgent: () => 'yolo',
      renderMessages: onRender, ensureStreamingPlaceholderVisible: () => {}, renderPendingAttachments: () => {},
      highlightActiveSession: () => {}, renderSessionList: () => {}, closeSidebar: () => {},
      scrollToBottom: () => {}, buildWelcomeMarkup: () => '', setStatsDisplay: () => {},
      getVisibleSessions: () => [], getSessionUpdatedTimestamp: () => 0,
      incrementRenderEpoch: () => {}, clearPreviewCode: () => {}, getSelectedAgent: () => 'opencode',
    } as any);
  });
}

test('观察远端运行中会话（isGenerating=false）时仍走重渲染，不保留旧气泡', async () => {
  installBrowserMocks();
  let renders = 0;
  await setupManager(() => { renders += 1; });
  const { applySessionSnapshot } = await import('../../src/session/manager');
  const { sessionState, composeState } = await import('../../src/state');

  sessionState.currentSessionId = 'session-remote';
  sessionState.currentAgent = 'opencode';
  // 关键：本端没有本地生成，只有共享的会话级运行态（别的设备在跑）。
  composeState.isGenerating = false;
  sessionState.currentSessionRunning = true;

  applySessionSnapshot({
    sessionId: 'session-remote',
    agent: 'opencode',
    isRunning: true,
    historyBuffered: 12,
    historyTotal: 40,
    historyPending: true,
    messages: [
      { role: 'user', content: '我在别的设备发的' },
      { role: 'assistant', status: 'streaming', content: '进度', firstResponseAt: '2026-10-11T08:51:36.000Z' },
    ],
  }, { preserveStreaming: false, immediate: true });

  assert.equal(renders, 1, '观察远端运行中会话必须重渲染，随后由占位逻辑新建流式气泡');
});
