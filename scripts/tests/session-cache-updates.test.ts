import assert from 'node:assert/strict';
import test from 'node:test';

Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });
Object.defineProperty(globalThis, 'location', { value: { protocol: 'http:', host: 'localhost' }, configurable: true });

test('增量只复制变化路径，历史工具结果和旧正文保持不变，计重与完整重算一致', async () => {
  const cache = await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');
  const id = 'structural-sharing';
  sessionState.sessions = [{ id, agent: 'codex' }]; sessionState.currentSessionId = id;
  cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: id, authoritative: true, isRunning: true,
    messages: [{ role: 'assistant', content: 'history', toolCalls: [{ result: 'x'.repeat(6_000_000) }] },
      { role: 'assistant', content: 'start', segments: [{ type: 'text', text: 'start' }] }] }));
  const before = (sessionState.sessionCache.get(id) as any).snapshot;
  for (let index = 0; index < 3; index++) cache.updateCachedSession(id, snapshot => {
    const message = snapshot.messages[1]; message.content += '!'; message.segments[0].text += '!';
  });
  const after = (sessionState.sessionCache.get(id) as any).snapshot;
  assert.equal(after.messages[0], before.messages[0], '历史工具数据应共享引用');
  assert.notEqual(after.messages[1], before.messages[1]);
  assert.equal(before.messages[1].segments[0].text, 'start');
  assert.equal(after.messages[1].segments[0].text, 'start!!!');
  // 完整重算使用新对象，不能借用结构共享对象的估重结果。
  assert.equal((sessionState.sessionCache.get(id) as any).weight,
    cache.estimateSessionSnapshotWeight(structuredClone(after)));
  sessionState.sessionCache.clear();
});

test('真实文本、工具、runtime 入口只更新变化对象，UI 不持有撤销的草稿', async () => {
  const descriptors = new Map(['document', 'window', 'CustomEvent'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const { isDraft } = await import('immer');
  const cache = await import('../../src/session/cache');
  const { sessionState, composeState } = await import('../../src/state');
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { readyState: 'loading',
      addEventListener() {}, dispatchEvent() {}, querySelectorAll: () => [],
      getElementById: (id: string) => id === 'streaming-msg' ? {} : null } });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {} } });
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: class { constructor(public type: string) {} } });
    const { setupMessageHandlers, handleServerMessage } = await import('../../src/ws/handlers');
    const id = 'large-stream';
    Object.assign(sessionState, { currentSessionId: id, currentAgent: 'codex', currentSessionRunning: true,
      sessions: [{ id, agent: 'codex' }] });
    Object.assign(composeState, { isGenerating: true, pendingText: '' });
    const tool = { id: 'old-tool', name: 'read', result: 'x'.repeat(6_000_000), done: true };
    cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: id, authoritative: true, isRunning: true,
      messages: [{ role: 'assistant', content: 'history', toolCalls: [tool] },
        { role: 'assistant', content: 'start', status: 'streaming', toolCalls: [tool],
          segments: [{ type: 'tool_call', ...tool }, { type: 'text', text: 'start', phase: 'final' }] }] }));
    const before = sessionState.sessionCache.get(id)!.snapshot;
    const uiMessages: any[] = []; const rendered: any[] = [];
    setupMessageHandlers({ sessionState, composeState, updateStreamingAssistantMeta(message) { uiMessages.push(message); },
      renderStreamingSegments(segments) { rendered.push(segments); }, recordStreamingDeltaMetrics() {}, scheduleRender() {},
      markStreamingProcessTextSegments() {}, appendToolCall() {}, updateToolCall() {}, flushRender() {},
    } as any);
    for (const phase of ['final', 'process']) handleServerMessage({ type: 'text_delta', sessionId: id, text: '!', phase });
    handleServerMessage({ type: 'runtime_activity', sessionId: id, activityId: 'run', title: '执行中', status: 'running' });
    const afterText = sessionState.sessionCache.get(id)!.snapshot;
    assert.equal(afterText.messages[0], before.messages[0]);
    assert.equal(afterText.messages[1].toolCalls, before.messages[1].toolCalls, '非工具增量不重建工具投影');
    assert.equal(afterText.messages[1].segments![0], before.messages[1].segments![0]);
    assert.equal(before.messages[1].content, 'start');
    assert.equal(afterText.messages[1].content, 'start!');
    handleServerMessage({ type: 'tool_start', sessionId: id, toolUseId: 'new-tool', name: 'test', input: {} });
    handleServerMessage({ type: 'tool_end', sessionId: id, toolUseId: 'new-tool', result: 'done' });
    const final = sessionState.sessionCache.get(id)!.snapshot;
    assert.equal(final.messages[1].toolCalls!.at(-1)!.result, 'done');
    assert.equal(afterText.messages[1].toolCalls!.length, 1, '工具事件不能修改旧快照');
    assert.equal(uiMessages.length, 5);
    assert.ok(uiMessages.every(message => !isDraft(message) && Array.isArray(message.segments)));
    assert.ok(rendered.every(segments => !isDraft(segments) && segments[0].id === 'old-tool'));
    assert.equal(sessionState.sessionCache.get(id)!.weight, cache.estimateSessionSnapshotWeight(structuredClone(final)));
  } finally {
    sessionState.sessionCache.clear(); composeState.activeToolCalls.clear();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('反重力设置独立于正文版本，模式按版本合并，增量快照保留选项', async () => {
  const cache = await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');
  const id = 'agy-options';
  sessionState.sessions = [{ id, agent: 'agy', mode: 'plan', permissionModeRevision: 2 }];
  const snapshot = { sessionId: id, agent: 'agy', updated: 'v1', mode: 'default', permissionModeRevision: 1, messages: [] };
  const agyOptions = { effort: { current: 'medium', choices: [] } };
  cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ ...snapshot, agyOptions }), { etag: 'validator' });
  assert.deepEqual(cache.buildCachedSessionSnapshot(id)?.agyOptions, agyOptions);
  assert.equal(cache.buildCachedSessionSnapshot(id)?.mode, 'plan');
  const next = { effort: { current: 'low', choices: [] } };
  const { sessionSettings } = await import('../../src/shared/session-settings');
  cache.cacheSessionSettings(sessionSettings({ ...snapshot, settingsRevision: 2, agyOptions: next }));
  const entry = sessionState.sessionCache.get(id)!;
  assert.equal(entry.version, 'v1');
  assert.equal(entry.etag, 'validator');
  cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot(snapshot));
  assert.deepEqual(cache.buildCachedSessionSnapshot(id)?.agyOptions, next);
  cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ ...snapshot, settingsRevision: 2, agyOptions }));
  assert.deepEqual(cache.buildCachedSessionSnapshot(id)?.agyOptions, next, '同版本正文不能覆盖新目录');
  cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ ...snapshot, settingsRevision: 3, agyOptions: {} }));
  assert.deepEqual(cache.buildCachedSessionSnapshot(id)?.agyOptions, {}, '新上下文可明确清除旧目录');
  sessionState.sessionCache.clear();
});

test('模型与运行时一起写入，保留正文引用和 ETag，过期回执整体丢弃', async t => {
  const cache = await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');
  const { sessionSettings } = await import('../../src/shared/session-settings');
  const snapshot = { sessionId: 'model-runtime', agent: 'codex', messages: [] };
  t.after(() => sessionState.sessionCache.delete(snapshot.sessionId));
  cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot(snapshot), { etag: 'body' });
  const entry = sessionState.sessionCache.get(snapshot.sessionId)!;
  const messages = entry.snapshot.messages;
  cache.cacheSessionSettings(sessionSettings({ ...snapshot, settingsRevision: 1, model: 'new' }),
    { runtimeCount: 2, activeChannelKey: 'local' });
  cache.cacheSessionSettings(sessionSettings(snapshot), { runtimeCount: 0 });
  assert.equal(entry.snapshot.model, 'new');
  assert.equal(entry.snapshot.runtimeCount, 2);
  assert.equal(entry.snapshot.activeChannelKey, 'local');
  assert.equal(entry.snapshot.messages, messages);
  assert.equal(entry.etag, 'body');
});
