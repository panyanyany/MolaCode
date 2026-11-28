import assert from 'node:assert/strict';
import test from 'node:test';
for (const agent of ['codex', 'opencode'] as const) for (const count of [1, 3]) test(`${agent} 连续追加 ${count} 条消息后，分段重绘保留完整回复前缀与同一 assistant`, async () => {
  const descriptors = new Map(['document', 'window', 'location', 'localStorage', 'CustomEvent'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: 'localhost' } });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
    const document = { readyState: 'loading', addEventListener() {}, dispatchEvent() {},
      querySelector: () => null, querySelectorAll: () => [], getElementById: () => null };
    Object.defineProperty(globalThis, 'document', { configurable: true, value: document });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {} } });
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: class { constructor(public type: string) {} } });
    const { sessionState, composeState } = await import('../../src/state');
    const { setupMessageHandlers, handleServerMessage } = await import('../../src/ws/handlers');
    const sessionId = 'steering-prefix-regression';
    const prefix = '已经显示的完整回复前半段。';
    sessionState.currentSessionId = sessionId;
    sessionState.currentAgent = agent;
    sessionState.currentSessionRunning = true;
    composeState.isGenerating = true;
    composeState.pendingText = '';
    composeState.pendingAttachments = [];
    sessionState.sessionCache.clear();
    sessionState.sessionCache.set(sessionId, { snapshot: { sessionId, agent, isRunning: true, messages: [
      { role: 'user', content: '开始' },
      { role: 'assistant', messageId: 'live-assistant', status: 'streaming', content: prefix,
        segments: [{ type: 'text', text: prefix, phase: 'final' }] },
    ] }, weight: 100, lastUsed: Date.now() } as any);
    let displayed = prefix;
    setupMessageHandlers({ sessionState, composeState, updateStreamingAssistantMeta() {},
      recordStreamingDeltaMetrics() {}, scheduleRender() {},
      renderStreamingSegments: (segments: any[]) => { displayed = segments.filter(s => s.type === 'text').map(s => s.text).join(''); },
    } as any);
    const sent: any[] = [];
    const projected: any[] = [];
    let sequence = 0;
    const msgInput = { value: '' };
    const { sendCodexSteeringMessage } = await import('../../src/ui/codex-steering');
    const sendMessage = () => sendCodexSteeringMessage(sessionId, msgInput.value, {
      nextLocalId: () => `steer-regression-${++sequence}`,
      appendUserMessage: (_text, _attachments, message, placement) => { projected.push({ message, placement }); },
      send: (message) => sent.push(message),
    });
    for (let index = 0; index < count; index++) { msgInput.value = `追加要求${index}`; sendMessage(); }
    assert.equal(sent[0]?.type, 'steer');
    // 普通 delta 尚可追加到旧 DOM；随后的 process/runtime 分段重绘才暴露缓存前缀丢失。
    handleServerMessage({ type: 'text_delta', sessionId, text: '后续正文', phase: 'final' });
    handleServerMessage({ type: 'text_delta', sessionId, text: '处理中', phase: 'process' });
    handleServerMessage({ type: 'runtime_activity', sessionId, activityId: 'run-1', title: '执行中', status: 'running' });
    assert.ok(displayed.startsWith(prefix), '分段重绘删掉了追加消息前的回复内容');
    const messages = (sessionState.sessionCache.get(sessionId) as any).snapshot.messages;
    assert.equal(messages.filter((m: any) => m.role === 'assistant').length, 1);
    assert.deepEqual(messages.map((m: any) => m.role), [...Array(count + 1).fill('user'), 'assistant']);
    assert.equal(messages.at(-1).messageId, 'live-assistant');
    assert.ok(projected.every(item => item.placement.beforeStreaming));
    for (let index = 0; index < count; index++) {
      assert.equal(projected[index].message.clientMessageId, messages[index + 1].clientMessageId);
      assert.equal(projected[index].message.timestamp, messages[index + 1].timestamp);
    }
    assert.equal(messages.at(-1).content, `${prefix}后续正文`);
    // 无活动回复、已完成回复和等待首字时追加到末尾；同一身份不重复投影。
    for (const initial of [[], [{ role: 'user', content: '等待首字' }],
      [{ role: 'assistant', status: 'completed', content: '旧回复' }]]) {
      sessionState.sessionCache.set(sessionId, { snapshot: { sessionId, messages: initial }, weight: 10, lastUsed: Date.now() } as any);
      const projections: any[] = [];
      const options = { nextLocalId: () => 'same-client-id', send() {},
        appendUserMessage: (_text: string, _attachments: unknown[], message: unknown, placement: unknown) => projections.push({ message, placement }) };
      sendCodexSteeringMessage(sessionId, '追加要求', options);
      sendCodexSteeringMessage(sessionId, '重复提交', options);
      const snapshot = (sessionState.sessionCache.get(sessionId) as any).snapshot;
      assert.equal(snapshot.messages.length, initial.length + 1);
      assert.equal(snapshot.messages.at(-1).content, '追加要求');
      assert.equal(projections.length, 1);
      assert.equal(projections[0].placement.beforeStreaming, false);
      assert.equal(projections[0].message.timestamp, snapshot.messages.at(-1).timestamp);
    }
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

