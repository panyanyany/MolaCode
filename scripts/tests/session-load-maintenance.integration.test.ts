import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

/** 重连耗尽是终态：不能继续保留提示和前台占用，预览队列也必须恢复。 */
test('可读会话的重连耗尽后释放等待提示、请求归属和前台优先级', async t => {
  const app = await createFrontendTrafficHarness();
  const { waitForSessionNetworkIdle } = await import('../../src/session/session-network-priority');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const errors: string[] = [];
  try {
    app.connection.setupConnectionHandlers({ handleMessage: app.handlers.handleServerMessage,
      clearSessionLoading: app.manager.clearSessionLoading, appendError: text => errors.push(text), getPendingAuthPassword: () => null });
    app.sessionState.currentSessionId = 'give-up';
    app.manager.setSessionLoading('give-up', { blocking: false, loadRequestId: 'give-up-load' });
    let idle = false;
    void waitForSessionNetworkIdle(new AbortController().signal).then(() => { idle = true; });
    await flush();
    assert.equal(idle, false);
    t.mock.timers.tick(2300); await flush();
    assert.equal(app.nodes.get('session-sync-hint')!.hidden, false);
    app.connectionState.reconnectAttempts = 8;
    app.connection.scheduleReconnect(); await flush();
    assert.equal(errors.length, 1);
    assert.equal(app.sessionState.activeSessionLoad, null);
    assert.equal(app.nodes.get('session-sync-hint')!.hidden, true);
    assert.equal(idle, true);
    assert.equal(app.nodes.get('msg-input')!.disabled, false);
  } finally { app.connectionState.reconnectAttempts = 0; await app.dispose(); t.mock.timers.reset(); }
});

/** 缓存 focus 与随后 HTTP 属于一次用户等待，既不能少计耗时，也不能重置状态条起点。 */
test('focus 三次未确认转 HTTP 时保留累计计时和等待提示起点', async t => {
  const app = await createFrontendTrafficHarness();
  const cache = await import('../../src/session/cache');
  const debug = await import('../../src/ui/session-debug');
  const previousDebug = debug.getDebugSettings();
  const logs: string[] = [];
  t.mock.method(console, 'info', (line: string) => logs.push(line));
  debug.applyDebugSettings({ ...previousDebug, sessionReply: true });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let focuses = 0, finishHttp: (response: Response) => void;
  let httpId: string;
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    app.sessionState.sessions = [{ id: 'focus-chain', agent: 'codex', updated: 'v1' }];
    cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'focus-chain', agent: 'codex',
      authoritative: true, updated: 'v1', historyPending: true, historyTotal: 500,
      messages: [{ role: 'assistant', timestamp: 'tail', content: '可读正文' }] }));
    app.setPeer(frame => {
      if (frame.type === 'focus_session' && ++focuses > 3) app.inbound({ type: 'session_focused',
        sessionId: frame.sessionId, loadRequestId: frame.loadRequestId, updated: 'v1' });
    });
    globalThis.fetch = input => {
      httpId = new URL(String(input), 'http://localhost').searchParams.get('loadRequestId')!;
      return new Promise<Response>(resolve => { finishHttp = resolve; });
    };
    app.manager.openSession('focus-chain'); await flush();
    const firstId = app.sessionState.activeSessionLoad!.loadRequestId;
    for (let n = 0; n < 3; n++) { t.mock.timers.tick(1001); await flush(); }
    t.mock.timers.tick(0); await flush();
    assert.equal(app.nodes.get('session-sync-hint')!.hidden, false);
    assert.match(app.nodes.get('session-sync-hint-label')!.textContent, /已等待 3\.0s/);
    finishHttp!(new Response(JSON.stringify({ ok: true, snapshot: { sessionId: 'focus-chain',
      loadRequestId: httpId!, authoritative: true, updated: 'v1', agent: 'codex',
      messages: [{ role: 'assistant', timestamp: 'tail', content: '可读正文' }] } })));
    await flush();
    const summaries = logs.filter(line => line.includes(' session-load-e2e '))
      .map(line => JSON.parse(line.split(' session-load-e2e ')[1]));
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].chainRequestId, firstId);
    assert.ok(summaries[0].chainElapsedMs >= 3003);
    assert.equal(summaries[0].attempt, 2);
  } finally { debug.applyDebugSettings(previousDebug); await app.dispose(); t.mock.timers.reset(); }
});

/** 本地读取不是网络校验；指定文案必须与阶段和日志保持一致。 */
test('本地读取提示不被通用 checking 阶段覆盖', async t => {
  const app = await createFrontendTrafficHarness();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    app.manager.setSessionLoading('local-read', { blocking: false, loadRequestId: 'local-read-1', label: '正在读取本地会话…' });
    t.mock.timers.tick(2300); await flush();
    assert.match(app.nodes.get('session-sync-hint-label')!.textContent, /正在读取本地会话/);
  } finally { await app.dispose(); t.mock.timers.reset(); }
});

/** WebSocket 恢复失败不应取消另一路仍在传输的 HTTP 正文。 */
test('重连耗尽时独立 HTTP 下载继续，收到正文后正常结束提示', async t => {
  const app = await createFrontendTrafficHarness();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let respond: (response: Response) => void;
  let requestId: string;
  try {
    app.connection.setupConnectionHandlers({ handleMessage: app.handlers.handleServerMessage,
      clearSessionLoading: app.manager.clearSessionLoading, appendError() {}, getPendingAuthPassword: () => null });
    app.sessionState.currentSessionId = 'http-live';
    app.sessionState.sessions = [{ id: 'http-live', agent: 'codex', updated: 'v1' }];
    globalThis.fetch = input => {
      requestId = new URL(String(input), 'http://localhost').searchParams.get('loadRequestId')!;
      return new Promise<Response>(resolve => { respond = resolve; });
    };
    app.setPeer(frame => { if (frame.type === 'focus_session') app.inbound({ type: 'session_focused',
      sessionId: frame.sessionId, loadRequestId: frame.loadRequestId, updated: 'v1' }); });
    app.manager.openSession('http-live', { forceSync: true, blocking: false }); await flush();
    app.connectionState.reconnectAttempts = 8; app.connection.scheduleReconnect(); await flush();
    assert.equal(app.sessionState.activeSessionLoad?.loadRequestId, requestId!);
    respond!(new Response(JSON.stringify({ ok: true, snapshot: { sessionId: 'http-live', loadRequestId: requestId!,
      authoritative: true, updated: 'v1', agent: 'codex', messages: [{ role: 'assistant', content: 'HTTP 正文仍然可达' }] } })));
    await flush();
    assert.equal(app.rendered[0]?.content, 'HTTP 正文仍然可达');
    assert.equal(app.sessionState.activeSessionLoad, null);
  } finally { app.connectionState.reconnectAttempts = 0; await app.dispose(); t.mock.timers.reset(); }
});
