import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';
import { waitForFrontend } from '../replay/session-traffic-waits';
import { setImmediate as yieldEventLoop } from 'node:timers/promises';

/** 正确预期由场景字面声明，不从录制时的终态自动生成。 */
test('实际打开会话录制→导出→恢复初态→真实前端回放200及304', async () => {
  const app = await createFrontendTrafficHarness();
  try {
    const sample = await app.capture(async () => {
      app.setPeer(frame => { if (frame.type === 'focus_session') queueMicrotask(() => app.inbound({ type: 'session_focused', sessionId: frame.sessionId, loadRequestId: frame.loadRequestId })); });
      let count = 0;
      globalThis.fetch = async (input, init) => {
        if (count++ > 0) { assert.equal(new Headers(init?.headers).get('if-none-match'), 'v1'); return new Response(null, { status: 304 }); }
        const url = new URL(String(input), 'http://localhost');
        return new Response(JSON.stringify({ ok: true, snapshot: { sessionId: 'session', loadRequestId: url.searchParams.get('loadRequestId'),
          authoritative: true, eventSequence: 1, agent: 'codex', isRunning: false, complete: true,
          messages: [{ role: 'assistant', messageId: 'server-message', content: '正确原文', status: 'completed' }], historyTotal: 1, historyBuffered: 1 } }), { headers: { etag: 'v1' } });
      };
      app.manager.openSession('session', { forceSync: true, focusComposer: true });
      await app.waitForIdle('session');
      app.manager.openSession('session', { forceSync: true, focusComposer: true });
      await app.waitForIdle('session');
    });
    assert.ok(sample.events.some(event => event.kind === 'action'));
    assert.deepEqual(sample.incomplete, []);
    app.reset(); await app.replay(sample);
    const verify = () => {
    assert.equal(app.sessionState.currentSessionId, 'session');
    assert.equal(app.sessionState.activeSessionLoad, null);
    assert.equal(app.sessionState.currentSessionRunning, false);
    assert.equal(app.nodes.get('abort-btn')!.hidden, true);
    assert.deepEqual(app.rendered.map(message => [message.messageId, message.content]), [['server-message', '正确原文']]);
    assert.deepEqual(app.errors, []);
    };
    verify();
    const corrupt = structuredClone(sample);
    for (const event of corrupt.events) if (event.kind === 'http-chunk') event.data = { text: (event.data as { text: string }).text.replace('server-message', 'wrong-server-id') };
    await assert.rejects(async () => { app.reset(); await app.replay(corrupt); verify(); }, /AssertionError/);
    for (const kind of ['http-request', 'http-end']) {
      const missing = structuredClone(sample), index = missing.events.findIndex(event => event.kind === kind);
      missing.events.splice(index, 1);
      await assert.rejects(async () => { app.reset(); await app.replay(missing); }, /replay event/);
    }
  } finally { await app.dispose(); }
});

test('真实HTTP部分正文超时降级WS，录制样本用受控时间重放而不等待五秒', async t => {
  const app = await createFrontendTrafficHarness();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  try {
    const sample = await app.capture(async () => {
      app.setPeer(frame => {
        if (frame.type === 'focus_session') queueMicrotask(() => app.inbound({ type: 'session_focused', sessionId: frame.sessionId, loadRequestId: frame.loadRequestId }));
        if (frame.type === 'load_session') queueMicrotask(() => app.inbound({ type: 'session_info', sessionId: 'slow', authoritative: true,
          agent: 'codex', loadRequestId: frame.loadRequestId, eventSequence: 3, complete: true, isRunning: false,
          messages: [{ role: 'assistant', messageId: 'recovered', content: '恢复成功', status: 'completed' }], historyTotal: 1, historyBuffered: 1 }));
      });
      globalThis.fetch = async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"ok":')); } }));
      app.manager.openSession('slow', { forceSync: true, focusComposer: true });
      await settle(); t.mock.timers.tick(5000); await settle(); t.mock.timers.tick(0); await settle();
    });
    assert.ok(sample.events.some(event => event.kind === 'http-error'));
    assert.ok(sample.events.some(event => event.kind === 'ws-send' && (event.data as any).type === 'load_session'));
    assert.deepEqual(sample.incomplete, []);
    app.reset(); t.mock.timers.setTime(sample.startedAt);
    let at = 0;
    await app.replay(sample, { waitUntil: async next => { t.mock.timers.tick(next - at); at = next; await settle(); },
      flush: async () => { t.mock.timers.tick(0); await settle(); } });
    assert.equal(app.sessionState.currentSessionId, 'slow');
    assert.equal(app.sessionState.activeSessionLoad, null);
    assert.deepEqual(app.rendered.map(message => [message.messageId, message.content]), [['recovered', '恢复成功']]);
  } finally { await app.dispose(); t.mock.timers.reset(); }
});

test('刷新后本地缓存正文与ETag从录到的读取结果交付，再走真实304路径', async () => {
  const app = await createFrontendTrafficHarness();
  try {
    app.setPeer(frame => { if (frame.type === 'focus_session') queueMicrotask(() => app.inbound({ type: 'session_focused', sessionId: frame.sessionId, loadRequestId: frame.loadRequestId })); });
    globalThis.fetch = async input => {
      const url = new URL(String(input), 'http://localhost');
      return new Response(JSON.stringify({ ok: true, snapshot: { sessionId: 'disk-session', loadRequestId: url.searchParams.get('loadRequestId'),
        authoritative: true, eventSequence: 1, agent: 'codex', isRunning: false, complete: true,
        messages: [{ role: 'assistant', messageId: 'disk-message', content: '磁盘原文', status: 'completed' }], historyTotal: 1, historyBuffered: 1 } }), { headers: { etag: 'disk-v1' } });
    };
    app.manager.openSession('disk-session', { forceSync: true, focusComposer: true });
    await app.waitForIdle('disk-session');
    const { readPersistedSessionCache } = await import('../../src/session/session-cache-persistence');
    assert.ok(await waitForFrontend(() => readPersistedSessionCache('disk-session'), value => !!value,
      'disk-session persisted body'));
    app.reset();
    app.sessionState.sessions = [{ id: 'disk-session', agent: 'codex', title: '磁盘会话' } as any];
    globalThis.fetch = async (_input, init) => { assert.equal(new Headers(init?.headers).get('if-none-match'), 'disk-v1'); return new Response(null, { status: 304 }); };
    const sample = await app.capture(async () => {
      app.manager.openSession('disk-session', { force: true, focusComposer: true });
      await app.waitForIdle('disk-session');
      assert.equal(app.sessionState.currentSessionId, 'disk-session', JSON.stringify((await import('../../src/diagnostics/session-recorder')).getSessionRecorder()?.getStatus()));
    });
    assert.ok(sample.events.some(event => event.kind === 'cache-request'));
    assert.deepEqual((sample.initialState as any).cache, []);
    app.reset(); await app.replay(sample);
    assert.equal(app.sessionState.currentSessionId, 'disk-session');
    assert.equal(app.sessionState.activeSessionLoad, null);
    assert.deepEqual(app.rendered.map(message => [message.messageId, message.content]), [['disk-message', '磁盘原文']]);
  } finally { await app.dispose(); }
});

test('快速切换后旧HTTP无视取消迟到，回放仍只应用新会话', async () => {
  const app = await createFrontendTrafficHarness();
  try {
    const sample = await app.capture(async () => {
      let resolveOld: (response: Response) => void, oldUrl: URL;
      const snapshot = (sessionId: string, loadRequestId: string | null) => new Response(JSON.stringify({ ok: true,
        snapshot: { sessionId, loadRequestId, authoritative: true, agent: 'codex', isRunning: false, complete: true,
          messages: [{ role: 'assistant', messageId: `${sessionId}-message`, content: sessionId === 'new' ? '新会话' : '过期正文', status: 'completed' }], historyTotal: 1, historyBuffered: 1 } }));
      app.setPeer(frame => { if (frame.type === 'focus_session') queueMicrotask(() => app.inbound({ type: 'session_focused', sessionId: frame.sessionId, loadRequestId: frame.loadRequestId })); });
      globalThis.fetch = async input => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname.includes('/old/')) { oldUrl = url; return new Promise<Response>(resolve => { resolveOld = resolve; }); }
        return snapshot('new', url.searchParams.get('loadRequestId'));
      };
      app.manager.openSession('old', { forceSync: true, focusComposer: true });
      app.manager.openSession('new', { forceSync: true, focusComposer: true });
      await app.waitForIdle('new');
      resolveOld!(snapshot('old', oldUrl!.searchParams.get('loadRequestId')));
      await yieldEventLoop();
    });
    assert.deepEqual(sample.incomplete, []);
    app.reset(); await app.replay(sample);
    assert.equal(app.sessionState.currentSessionId, 'new');
    assert.equal(app.sessionState.activeSessionLoad, null);
    assert.deepEqual(app.rendered.map(message => [message.messageId, message.content]), [['new-message', '新会话']]);
  } finally { await app.dispose(); }
});

/** 替身只允许已声明绘制动作，未实现业务路径必须令回归失败。 */
test('Node 回放遇到未接入的补历史路径立即失败', async () => {
  const app = await createFrontendTrafficHarness();
  try {
    const { createReplayHandlerUi } = await import('../replay/session-traffic-adapters');
    assert.throws(() => createReplayHandlerUi().prependHistoryMessages(), /unsupported frontend replay dependency/);
  } finally { await app.dispose(); }
});
