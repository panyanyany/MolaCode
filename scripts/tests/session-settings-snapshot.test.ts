import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';

/** 真实事件处理、快照应用及 IDB，浏览器外壳只提供无 DOM 的确定性环境。 */
test('有序事件与磁盘缓存切换统一应用模型、档位及 Provider，旧缓存缺字段回到默认', async () => {
  const keys = ['localStorage', 'location', 'window', 'document', 'CustomEvent', 'requestAnimationFrame'];
  const descriptors = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let cleanup = () => {};
  try {
    const storage = new Map<string, string>();
    const values: Record<string, unknown> = {
      localStorage: { getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
      location: { protocol: 'http:', host: 'localhost' }, window: { addEventListener() {} },
      // manager 初始化即订阅认证清理；即使测试只应用快照，退出时也会统一清理 body 加载样式。
      document: { body: { classList: { toggle() {} } }, readyState: 'loading', getElementById: () => null, querySelector: () => null,
        querySelectorAll: () => [], dispatchEvent() {}, addEventListener() {}, removeEventListener() {} },
      CustomEvent: class { constructor(public type: string, public init?: unknown) {} },
      requestAnimationFrame: (callback: FrameRequestCallback) => { callback(0); return 1; },
    };
    for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: values[key] });
    const { sessionState, composeState, connectionState } = await import('../../src/state');
    const { setupSessionManager, applySessionSnapshot } = await import('../../src/session/manager');
    const { setupMessageHandlers, handleServerMessage } = await import('../../src/ws/handlers');
    const cache = await import('../../src/session/cache');
    const { readPersistedSessionCache } = await import('../../src/session/session-cache-persistence');
    cleanup = () => { connectionState.ws = null; connectionState.authToken = null; sessionState.activeSessionLoad = null; };
    connectionState.authToken = `settings-${crypto.randomUUID()}`;
    connectionState.ws = { readyState: 1, send() {} } as any;
    sessionState.currentSessionId = 'settings-event'; sessionState.activeSessionLoad = null;
    sessionState.sessions = [{ id: 'settings-event', agent: 'codex' }]; composeState.isGenerating = false;
    const seen: unknown[] = [];
    const settings = () => [sessionState.currentModel, sessionState.reasoningEffort,
      sessionState.codexProviderOverride, sessionState.claudeProviderOverride];
    setupSessionManager({ setCurrentAgent: (agent: string) => { sessionState.currentAgent = agent; },
      updateAgentScopedUI: () => seen.push(settings()) } as any);
    setupMessageHandlers({ sessionState, composeState, applySessionSnapshot, isBlockingSessionLoad: () => false,
      finishSessionSwitch() {}, updateSessionItemLoadedMessageCount() {} } as any);
    const snapshot = { sessionId: 'settings-event', agent: 'codex', model: 'custom-a', reasoningEffort: 'high',
      codexProviderOverride: 'provider-a', claudeProviderOverride: null, messages: [], isRunning: false, authoritative: true };
    // 仅发送有序事件，不发送兼容 session_info，也不注册 app.ts 的旧旁路监听。
    handleServerMessage({ type: 'session_event', event: { eventId: 'settings-1', sessionId: snapshot.sessionId,
      sessionSeq: 1, type: 'session_snapshot', timestamp: new Date().toISOString(), payload: { snapshot } } });
    assert.deepEqual(settings(), ['custom-a', 'high', 'provider-a', null]);
    assert.deepEqual(seen.at(-1), settings());
    const disk = await readPersistedSessionCache(snapshot.sessionId);
    assert.equal(disk?.snapshot.reasoningEffort, 'high');
    applySessionSnapshot(cache.normalizeSessionSnapshot({ ...snapshot, sessionId: 'settings-b',
      model: 'custom-b', reasoningEffort: 'low', codexProviderOverride: 'provider-b' }));
    assert.deepEqual(settings(), ['custom-b', 'low', 'provider-b', null]);
    assert.ok(disk); applySessionSnapshot(disk.snapshot);
    assert.deepEqual(settings(), ['custom-a', 'high', 'provider-a', null]);
    const legacy = { ...snapshot, sessionId: 'old-cache', model: '' } as Record<string, unknown>;
    delete legacy.reasoningEffort; delete legacy.codexProviderOverride; delete legacy.claudeProviderOverride;
    applySessionSnapshot(cache.normalizeSessionSnapshot(legacy));
    assert.deepEqual(settings(), ['', null, null, null]);
  } finally {
    cleanup();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
  }
});
