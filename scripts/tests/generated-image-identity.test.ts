import assert from 'node:assert/strict';
import test from 'node:test';

for (const source of ['live', 'segments', 'toolCalls'] as const) {
  test(`生图工具身份经过真实消息入口保留：${source}`, async () => {
    const descriptors = new Map(['document', 'window', 'location', 'localStorage', 'CustomEvent']
      .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    let cleanup = () => {};
    try {
      Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: 'localhost' } });
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
      Object.defineProperty(globalThis, 'document', { configurable: true, value: {
        readyState: 'loading', addEventListener() {}, dispatchEvent() {}, querySelectorAll: () => [],
        getElementById: (id: string) => id === 'streaming-msg' ? {} : null,
        querySelector: () => ({ innerHTML: '' }),
      } });
      Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {} } });
      Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: class { constructor(public type: string) {} } });
      const { sessionState, composeState } = await import('../../src/state');
      const { setupMessageHandlers, handleServerMessage } = await import('../../src/ws/handlers');
      cleanup = () => { composeState.activeToolCalls.clear(); sessionState.sessionCache.clear(); };
      const sessionId = `image-identity-${source}`;
      const toolId = `image-${source}`;
      Object.assign(sessionState, { currentSessionId: sessionId, currentAgent: 'codex', currentSessionRunning: true });
      Object.assign(composeState, { isGenerating: true, pendingText: '' });
      composeState.activeToolCalls.clear();
      sessionState.sessionCache.clear();
      sessionState.sessionCache.set(sessionId, { snapshot: { sessionId, agent: 'codex', isRunning: true,
        messages: [{ role: 'assistant', content: '', status: 'streaming', segments: [] }] }, weight: 100, lastUsed: Date.now() } as any);
      let updates = 0;
      setupMessageHandlers({ sessionState, composeState,
        updateStreamingAssistantMeta() {}, markStreamingProcessTextSegments() {}, appendToolCall() {},
        flushRender() {}, renderStreamingSegments() {}, setCurrentSessionRunningState() {}, renderComposerRunState() {},
        sendBtn: { hidden: false }, abortBtn: { hidden: false },
        updateToolCall: (id: string, result: string) => {
          // 渲染器接收 Map 中的对象；Map 的键不会自动成为对象的 id。
          const tool = composeState.activeToolCalls.get(id);
          assert.equal(tool.id, toolId);
          assert.equal(tool.kind, 'imageGeneration');
          assert.equal(tool.result, result);
          assert.equal(tool.done, true);
          updates++;
        },
      } as any);
      const tool = { id: toolId, name: 'imageGeneration', kind: 'imageGeneration', input: {}, done: false };
      if (source === 'live') {
        handleServerMessage({ type: 'tool_start', sessionId, toolUseId: toolId,
          name: tool.name, kind: tool.kind, input: tool.input });
      } else {
        handleServerMessage({ type: 'resume_generating', sessionId, runtimeId: `runtime-${source}`,
          [source]: [source === 'segments' ? { type: 'tool_call', ...tool } : tool] });
      }
      assert.equal(composeState.activeToolCalls.get(toolId)?.id, toolId);
      const result = JSON.stringify({ imageUrl: `/api/generated-images/${sessionId}/${toolId}` });
      handleServerMessage({ type: 'tool_end', sessionId, toolUseId: toolId, result, meta: { status: 'completed' } });
      assert.equal(updates, 1);
      const snapshot = (sessionState.sessionCache.get(sessionId) as any).snapshot;
      assert.equal(snapshot.messages.at(-1).toolCalls[0].id, toolId);
      assert.equal(snapshot.messages.at(-1).toolCalls[0].result, result);
    } finally {
      cleanup();
      for (const [key, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
}
