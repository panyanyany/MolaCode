import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder, installSessionRecorder } from '../../src/diagnostics/session-recorder';

test('真实manager与追加入口只录制用户动作，检查点在乐观消息变更之前', async () => {
  const descriptors = new Map(['document', 'window', 'location', 'localStorage', 'CustomEvent'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const globals = { location: { protocol: 'http:', host: 'localhost' },
    localStorage: { getItem: (key: string) => key.startsWith('webcoding-debug') ? '0' : null, setItem() {}, removeItem() {} },
    document: { readyState: 'loading', addEventListener() {}, dispatchEvent() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null },
    window: { addEventListener() {} }, CustomEvent: class { constructor(public type: string) {} } };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  const storage = createRecordingStorage({ name: `actions-${crypto.randomUUID()}`, now: () => 2000 });
  let recorder: ReturnType<typeof createSessionRecorder> | undefined;
  try {
    const { sessionState, composeState } = await import('../../src/state');
    const { openSession } = await import('../../src/session/manager');
    const { sendRuntimeSteeringMessage } = await import('../../src/ui/codex-steering');
    Object.assign(sessionState, { currentSessionId: 's', activeSessionLoad: null, currentAgent: 'codex' });
    composeState.isGenerating = true; sessionState.sessionCache.clear();
    sessionState.sessionCache.set('s', { weight: 100, lastUsed: 1000, snapshot: { sessionId: 's', messages: [
      { role: 'assistant', content: '回复前缀', status: 'streaming' }], isRunning: true } } as any);
    recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => 1000,
      getInitialState: () => ({ messages: sessionState.sessionCache.get('s')!.snapshot.messages }) });
    await recorder.setOwnerToken('fixture'); installSessionRecorder(recorder);
    openSession('s'); // 自动同步路径不得制造第二个用户导航。
    openSession('s', { focusComposer: true });
    const sent: unknown[] = [];
    sendRuntimeSteeringMessage('s', '继续补充', { nextLocalId: () => 'client-steer', appendUserMessage() {}, send: frame => sent.push(frame) });
    const sample = await recorder.exportSample();
    assert.deepEqual(sample.events.filter(event => event.kind === 'action').map(event => (event.data as { name: string }).name), ['openSession', 'steer']);
    assert.equal((sample.initialState as { messages: unknown[] }).messages.length, 1);
    assert.equal(sessionState.sessionCache.get('s')!.snapshot.messages.length, 2);
    assert.equal((sent[0] as { type: string }).type, 'steer');
  } finally {
    installSessionRecorder(null); await recorder?.dispose(); await storage.close();
    for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  }
});
