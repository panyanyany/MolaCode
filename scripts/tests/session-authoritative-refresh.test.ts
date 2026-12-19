import assert from 'node:assert/strict';
import test from 'node:test';

/** 只替换浏览器环境与最终绘制入口，快照解析、序号决策及缓存使用真实实现。 */
function installBrowser() {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key), clear: () => storage.clear(),
  } });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: 'localhost' } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    readyState: 'loading', addEventListener() {}, dispatchEvent() {}, querySelector() { return null; },
    getElementById() { return null; },
  } });
  Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: class {
    constructor(public type: string, public options: unknown) {}
  } });
}

test('same-sequence foreground HTTP snapshot reaches rendering with updated remote content', async () => {
  installBrowser();
  const { setupMessageHandlers, handleServerMessage } = await import('../../src/ws/handlers');
  const { sessionState, composeState } = await import('../../src/state');
  const applied: any[] = [];
  const sessionId = 'same-sequence-remote-refresh';
  sessionState.currentSessionId = sessionId;
  sessionState.sessionCache.clear();
  composeState.isGenerating = false;
  sessionState.currentSessionRunning = true;
  sessionState.activeSessionLoad = { sessionId, blocking: false, context: { reason: 'foreground_resync' } } as any;
  setupMessageHandlers({ sessionState, composeState,
    isBlockingSessionLoad: () => false,
    applySessionSnapshot: (snapshot: any, options: any) => applied.push({ snapshot, options }),
  } as any);
  const base = { type: 'session_info', sessionId, agent: 'codex', eventSequence: 7,
    authoritative: true, replaceMessages: true, isRunning: true, historyPending: true,
    historyBuffered: 1, historyTotal: 58, readVersion: 2,
  };
  handleServerMessage({ ...base, notificationVersion: 3, updated: '2026-10-14T13:37:18.867Z',
    messages: [{ role: 'assistant', messageId: 'live', status: 'streaming', content: '旧内容' }],
  });
  // 同序号同时间只推进正文通知版时，也必须显示新系统提示。
  handleServerMessage({ ...base, notificationVersion: 4, updated: '2026-10-14T13:37:18.867Z',
    messages: [{ role: 'assistant', messageId: 'live', status: 'streaming', content: '另一端的最新内容' }],
  });
  assert.equal(applied.at(-1).options.skipMessageRender, false);
  assert.equal(applied.at(-1).options.preserveStreaming, false);
  assert.equal(applied.at(-1).snapshot.messages.at(-1).content, '另一端的最新内容');
});

// 通过真实 handler 验证拒绝刷新、缓存恢复与本地流式保护，防止只测纯函数漏掉应用层偏差。
test('权威刷新在缓存缺失、拒绝覆盖和本地流式场景保持边界', async () => {
  installBrowser();
  const { setupMessageHandlers, handleServerMessage } = await import('../../src/ws/handlers');
  const { sessionState, composeState } = await import('../../src/state');
  const scenarios = [
    { name: '缓存淘汰', clearCache: true, skip: false, preserve: false },
    { name: '同版本', updated: '2026-10-14T13:34:32.527Z', skip: true, preserve: false },
    { name: '旧序号', eventSequence: 6, skip: true, preserve: false },
    { name: 'preview', projection: 'preview', skip: true, preserve: false },
    { name: '本地流式', generating: true, skip: false, preserve: true },
  ];
  try {
    for (const scenario of scenarios) {
      const sessionId = `refresh-boundary-${scenario.name}`;
      const applied: any[] = [];
      sessionState.currentSessionId = sessionId;
      sessionState.sessionCache.clear();
      sessionState.currentSessionRunning = true;
      composeState.isGenerating = false;
      sessionState.activeSessionLoad = { sessionId, blocking: false, context: { reason: 'foreground_resync' } } as any;
      setupMessageHandlers({ sessionState, composeState,
        isBlockingSessionLoad: () => false,
        applySessionSnapshot: (snapshot: any, options: any) => applied.push({ snapshot, options }),
      } as any);
      const base = { type: 'session_info', sessionId, agent: 'codex', eventSequence: 7,
        authoritative: true, replaceMessages: true, isRunning: true,
        historyPending: true, historyBuffered: 1, historyTotal: 58,
      };
      handleServerMessage({ ...base, updated: '2026-10-14T13:34:32.527Z',
        messages: [{ role: 'assistant', messageId: 'live', status: 'streaming', content: '旧内容' }],
      });
      if (scenario.clearCache) sessionState.sessionCache.delete(sessionId);
      composeState.isGenerating = !!scenario.generating;
      handleServerMessage({ ...base, eventSequence: scenario.eventSequence ?? 7,
        updated: scenario.updated ?? '2026-10-14T13:37:18.867Z', projection: scenario.projection,
        messages: [{ role: 'assistant', messageId: 'live', status: 'streaming', content: '新内容' }],
      });
      assert.equal(applied.length, 2, scenario.name);
      assert.equal(applied[1].options.skipMessageRender, scenario.skip, scenario.name);
      assert.equal(applied[1].options.preserveStreaming, scenario.preserve, scenario.name);
      // 被拒绝的快照允许携带正文，但不得触发绘制；接受时必须把新正文送达。
      if (!scenario.skip) assert.equal(applied[1].snapshot.messages.at(-1).content, '新内容', scenario.name);
    }
  } finally {
    // 避免后续用例继承本地运行态和测试缓存。
    composeState.isGenerating = false;
    sessionState.currentSessionRunning = false;
    sessionState.activeSessionLoad = null;
    sessionState.sessionCache.clear();
  }
});
