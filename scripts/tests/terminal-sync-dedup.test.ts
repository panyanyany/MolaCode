import assert from 'node:assert/strict';
import test from 'node:test';

/** 装配最小前端测试桩，验证 ws:terminal-event 落地后 done 与 background_done 不再重复强制拉取快照。 */
async function withTerminalSyncHarness(sessionId: string, run: (ctx: {
  sessionState: any;
  composeState: any;
  handleServerMessage: (msg: any) => any;
  openCalls: Array<{ sessionId: string; opts: any }>;
}) => Promise<void>) {
  const descriptors = new Map(['document', 'window', 'location', 'localStorage', 'CustomEvent']
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let cleanup = () => {};
  try {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: 'localhost' } });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
    const fakeEl = () => ({
      id: '',
      className: '',
      textContent: '',
      style: {},
      classList: { add() {}, remove() {} },
      setAttribute() {},
      addEventListener() {},
      appendChild() {},
      remove() {},
      querySelectorAll: () => [],
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        readyState: 'loading',
        body: { appendChild() {} },
        addEventListener() {},
        dispatchEvent() {},
        createElement: () => fakeEl(),
        querySelectorAll: () => [],
        getElementById: () => null,
        querySelector: () => null,
      },
    });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {} } });
    Object.defineProperty(globalThis, 'CustomEvent', {
      configurable: true,
      value: class {
        detail: unknown;
        constructor(public type: string, init?: { detail?: unknown }) {
          this.detail = init?.detail;
        }
      },
    });

    const { sessionState, composeState } = await import('../../src/state');
    const {
      setupMessageHandlers,
      handleServerMessage,
      captureMessageHandlerCheckpoint,
      restoreMessageHandlerCheckpoint,
    } = await import('../../src/ws/handlers');

    const initialCp = captureMessageHandlerCheckpoint();
    cleanup = () => {
      restoreMessageHandlerCheckpoint(initialCp);
      sessionState.sessionCache.clear();
      sessionState.activeSessionLoad = null;
      composeState.isGenerating = false;
    };

    const openCalls: Array<{ sessionId: string; opts: any }> = [];
    Object.assign(sessionState, {
      currentSessionId: sessionId,
      currentAgent: 'agy',
      currentSessionRunning: false,
      activeSessionLoad: null,
    });
    sessionState.sessionCache.clear();
    setupMessageHandlers({
      sessionState,
      composeState,
      connectionState: { authToken: 'tok' },
      sendBtn: { hidden: false },
      abortBtn: { hidden: true },
      getProjects: () => [],
      setCurrentSessionRunningState(running: boolean) {
        sessionState.currentSessionRunning = running;
      },
      applySessionSnapshot() {},
      isBlockingSessionLoad: () => false,
      finalizeLoadedSession() {},
      finishSessionSwitch() {},
      finishGenerating() {
        composeState.isGenerating = false;
      },
      openSession(id: string, opts: any) {
        openCalls.push({ sessionId: id, opts });
        sessionState.activeSessionLoad = { sessionId: id, context: opts?.context || null };
      },
      requestProjectsGitStatus() {},
    } as any);

    await run({ sessionState, composeState, handleServerMessage, openCalls });
  } finally {
    cleanup();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

test('终态 session_event 落地后，附带同 eventSequence 的 done 与 background_done 跳过重复 forceSync 拉取', async () => {
  const sessionId = 'terminal-dedup-1';
  await withTerminalSyncHarness(sessionId, async ({ handleServerMessage, openCalls }) => {
    // 1) 建立基线 seq=10
    handleServerMessage({
      type: 'session_info',
      sessionId,
      authoritative: true,
      isRunning: true,
      eventSequence: 10,
      updated: '2026-12-08T12:46:00.000Z',
      historyTotal: 1,
      historyBuffered: 1,
      historyPending: false,
      messages: [{ role: 'user', content: '你好', timestamp: '2026-12-08T12:45:59.000Z' }],
    });

    // 2) 终态有序事件 seq=11 落地（isRunning: false）
    handleServerMessage({
      type: 'session_event',
      event: {
        sessionId,
        eventId: 'evt-11',
        sessionSeq: 11,
        timestamp: '2026-12-08T12:46:05.000Z',
        type: 'session_snapshot',
        payload: {
          turnTerminal: true,
          snapshot: {
            type: 'session_info',
            sessionId,
            authoritative: true,
            isRunning: false,
            eventSequence: 11,
            updated: '2026-12-08T12:46:05.000Z',
            historyTotal: 2,
            historyBuffered: 2,
            historyPending: false,
            messages: [
              { role: 'user', content: '你好', timestamp: '2026-12-08T12:45:59.000Z' },
              { role: 'assistant', status: 'completed', content: '完成', timestamp: '2026-12-08T12:46:05.000Z' },
            ],
          },
        },
      },
    });

    // 3) 紧随而来的 done(eventSequence=11) 与 background_done(eventSequence=11) 均不应再发 openSession！
    handleServerMessage({ type: 'done', sessionId, eventSequence: 11, totalCost: 0, totalUsage: null });
    handleServerMessage({ type: 'background_done', sessionId, eventSequence: 11, title: 'Chat', status: 'completed' });
    assert.equal(openCalls.length, 0);
  });
});

test('旧服务端无 eventSequence 时 done 触发一次 completion_sync，且紧随的 background_done 不会打断它重发第二次', async () => {
  const sessionId = 'terminal-dedup-legacy';
  await withTerminalSyncHarness(sessionId, async ({ handleServerMessage, openCalls }) => {
    handleServerMessage({ type: 'done', sessionId, totalCost: 0, totalUsage: null });
    assert.equal(openCalls.length, 1);
    assert.equal(openCalls[0].opts.context.reason, 'completion_sync');

    // 在途 completion_sync 尚未返回时收到 background_done，不取消也不重复发起第二次请求。
    handleServerMessage({ type: 'background_done', sessionId, title: 'Chat', status: 'completed' });
    assert.equal(openCalls.length, 1);
  });
});
