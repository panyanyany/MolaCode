import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

/** 真实 manager/缓存/focus 分发：旧历史未加载完不应强制重复下载有效的最新窗口。 */
test('版本一致的权威尾部窗口直接可读，并通过轻量 focus 绑定实时消息', async () => {
  const app = await createFrontendTrafficHarness();
  const cache = await import('../../src/session/cache');
  const sent: any[] = [];
  let downloads = 0;
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    app.sessionState.sessions = [{ id: 'ready-window', agent: 'codex', updated: 'v1' }];
    cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'ready-window', agent: 'codex',
      authoritative: true, updated: 'v1', historyPending: true, historyBuffered: 1, historyTotal: 521,
      messages: [{ role: 'assistant', timestamp: 'tail', content: '最新窗口正文' }] }));
    globalThis.fetch = async () => { downloads++; throw new Error('不应下载已确认版本的正文'); };
    app.setPeer(frame => {
      sent.push(frame);
      if (frame.type === 'focus_session') app.inbound({ type: 'session_focused', sessionId: frame.sessionId,
        loadRequestId: frame.loadRequestId, updated: 'v1', eventSequence: 0 });
    });
    app.manager.openSession('ready-window', { focusComposer: true });
    await flush();
    assert.equal(app.rendered[0]?.content, '最新窗口正文');
    assert.equal(downloads, 0, '缺少旧历史不能成为重复下载最新窗口的原因');
    assert.equal(sent.filter(frame => frame.type === 'focus_session').length, 1, '复用窗口仍必须绑定 viewer');
    assert.equal(app.sessionState.activeSessionLoad, null);
    assert.equal(app.sessionState.currentHistoryPending, true, '旧历史分页进度独立保留');
    assert.equal(app.sessionState.currentHistoryTotal, 521);
  } finally { await app.dispose(); }
});

/** HTTP → WS 降级 → 断线 → 认证恢复 → 新快照，锁定现场的跨传输等待链。 */
test('缓存可见时超时转为连接恢复提示，重连后补回新消息并收尾', async t => {
  const app = await createFrontendTrafficHarness();
  const cache = await import('../../src/session/cache');
  const { emitWsEvent } = await import('../../src/ws/events');
  const debug = await import('../../src/ui/session-debug');
  const previousDebug = debug.getDebugSettings();
  const logs: string[] = [];
  t.mock.method(console, 'info', (line: string) => { logs.push(line); });
  debug.applyDebugSettings({ ...previousDebug, sessionReply: true });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let downloads = 0;
  const sent: any[] = [];
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    app.sessionState.sessions = [{ id: 'recover-window', agent: 'codex', updated: 'v2' }];
    cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'recover-window', agent: 'codex',
      authoritative: true, updated: 'v1', historyPending: true, historyBuffered: 1, historyTotal: 521,
      messages: [{ role: 'assistant', timestamp: 'tail', content: '旧窗口正文' }] }));
    globalThis.fetch = (input, init) => {
      downloads++;
      if (downloads === 1) return new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
      });
      const id = new URL(String(input), 'http://localhost').searchParams.get('loadRequestId');
      return Promise.resolve(new Response(JSON.stringify({ ok: true, snapshot: { sessionId: 'recover-window',
        loadRequestId: id, authoritative: true, updated: 'v2', agent: 'codex',
        messages: [{ role: 'assistant', timestamp: 'tail', content: '断线期间的新消息' }] } })));
    };
    app.setPeer(frame => {
      sent.push(frame);
      if (frame.type === 'focus_session') app.inbound({ type: 'session_focused', sessionId: frame.sessionId,
        loadRequestId: frame.loadRequestId, updated: 'v2' });
    });
    app.manager.openSession('recover-window', { focusComposer: true });
    await flush(); t.mock.timers.tick(5001); await flush();
    assert.equal(sent.filter(frame => frame.type === 'load_session').length, 1);
    emitWsEvent('connection_disconnected', {});
    assert.match(app.nodes.get('session-sync-hint-label')!.textContent, /连接恢复中/);
    assert.equal(app.nodes.get('msg-input')!.disabled, false);
    assert.equal(app.rendered[0]?.content, '旧窗口正文');
    t.mock.timers.tick(14000); await flush();
    app.inbound({ type: 'auth_result', success: true, token: 'isolated-token' });
    app.inbound({ type: 'session_list', sessions: [{ id: 'recover-window', agent: 'codex', updated: 'v2' }] });
    await flush();
    assert.equal(app.rendered[0]?.content, '断线期间的新消息');
    assert.equal(app.sessionState.activeSessionLoad, null);
    assert.equal(app.nodes.get('session-sync-hint')!.hidden, true);
    assert.equal(downloads, 2);
    const summaries = logs.filter(line => line.includes(' session-load-e2e '))
      .map(line => JSON.parse(line.split(' session-load-e2e ')[1]));
    assert.equal(summaries.length, 1);
    assert.ok(summaries[0].chainElapsedMs >= 19001, '总耗时必须包含超时及重连等待');
    assert.equal(summaries[0].attempt, 2);
    const phases = logs.filter(line => line.includes(' session-load:phase '))
      .map(line => JSON.parse(line.split(' session-load:phase ')[1]));
    assert.ok(phases.some(row => row.phase === 'recovering_connection' && row.chainRequestId === summaries[0].chainRequestId));
    const hints = logs.filter(line => / session-sync:(shown|hidden) /.test(line));
    assert.ok(hints.every(line => line.includes('loadRequestId') && line.includes(summaries[0].chainRequestId)));
    assert.ok(!logs.join('\n').includes('isolated-token'), '诊断不得输出认证凭据');
  } finally { debug.applyDebugSettings(previousDebug); await app.dispose(); t.mock.timers.reset(); }
});

for (const change of ['version', 'sequence', 'running', 'unknown'] as const) for (const recovery of [false, true]) {
  test(`轻量 focus recovery=${recovery} 发现 ${change} 变化时只取一次权威正文`, async () => {
    const app = await createFrontendTrafficHarness();
    const cache = await import('../../src/session/cache');
    let downloads = 0;
    try {
      app.connectionState.pendingInitialSessionLoad = false;
      app.sessionState.sessions = [{ id: 'focus-version', agent: 'codex', updated: 'v1' }];
      cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'focus-version', agent: 'codex',
        authoritative: true, updated: 'v1', eventSequence: 1, historyPending: true, historyTotal: 521,
        messages: [{ role: 'assistant', timestamp: 'tail', content: '旧窗口' }] }));
      app.setPeer(frame => {
        if (frame.type === 'focus_session') app.inbound({ type: 'session_focused', sessionId: frame.sessionId,
          loadRequestId: frame.loadRequestId, ...(change === 'unknown' ? {} : {
            updated: change === 'version' ? 'v2' : 'v1', eventSequence: change === 'sequence' ? 2 : 1,
            isRunning: change === 'running',
          }) });
      });
      globalThis.fetch = async input => {
        downloads++;
        const id = new URL(String(input), 'http://localhost').searchParams.get('loadRequestId');
        return new Response(JSON.stringify({ ok: true, snapshot: { sessionId: 'focus-version',
          loadRequestId: id, authoritative: true, updated: 'v2', agent: 'codex',
          messages: [{ role: 'assistant', timestamp: 'tail', content: '服务端更新后的正文' }] } }));
      };
      if (recovery) app.sessionState.currentSessionId = 'focus-version';
      app.manager.openSession('focus-version', recovery
        ? { forceSync: true, blocking: false, context: { reason: 'foreground_resync' } } : { focusComposer: true }); await flush(); await flush();
      assert.equal(downloads, 1);
      assert.equal(app.rendered[0]?.content, '服务端更新后的正文');
      assert.equal(app.sessionState.activeSessionLoad, null);
    } finally { await app.dispose(); }
  });
}

for (const action of ['navigate', 'credentials', 'delete'] as const) for (const recovery of [false, true]) {
  test(`轻量 focus recovery=${recovery} 等待期间 ${action} 会撤销归属，迟到 ack 不得触发加载`, async () => {
    const app = await createFrontendTrafficHarness();
    const cache = await import('../../src/session/cache');
    let focus: any, downloads = 0;
    try {
      app.connectionState.pendingInitialSessionLoad = false;
      app.sessionState.sessions = [{ id: 'focus-cancel', agent: 'codex', updated: 'v1' }, { id: 'other', agent: 'codex', updated: 'v1' }];
      cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'focus-cancel', agent: 'codex',
        authoritative: true, updated: 'v1', historyPending: true, historyTotal: 521,
        messages: [{ role: 'assistant', timestamp: 'tail', content: '旧窗口' }] }));
      cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'other', agent: 'codex', updated: 'v1',
        messages: [{ role: 'assistant', timestamp: 'other', content: '其他会话' }] }));
      app.setPeer(frame => { if (frame.type === 'focus_session') focus = frame; });
      globalThis.fetch = async () => { downloads++; throw new Error('迟到确认不应发起下载'); };
      if (recovery) app.sessionState.currentSessionId = 'focus-cancel';
      app.manager.openSession('focus-cancel', recovery
        ? { forceSync: true, blocking: false, context: { reason: 'reconnect_resync' } } : { focusComposer: true }); await flush();
      assert.ok(app.sessionState.activeSessionLoad);
      const abandonedFocus = focus;
      if (action === 'navigate') {
        app.manager.openSession('other', { focusComposer: true });
        assert.equal(app.sessionState.activeSessionLoad?.sessionId, 'other');
      } else if (action === 'credentials') app.connectionState.authToken = 'changed-token';
      else cache.invalidateSessionCache('focus-cancel');
      app.inbound({ ...abandonedFocus, type: 'session_focused', updated: 'v2' });
      if (action === 'navigate') app.inbound({ ...focus, type: 'session_focused', updated: 'v1' });
      await flush();
      assert.equal(downloads, 0);
      assert.equal(app.sessionState.activeSessionLoad, null);
      assert.equal(app.nodes.get('session-sync-hint')!.hidden, true);
      if (action === 'navigate') assert.equal(app.rendered[0]?.content, '其他会话');
    } finally { await app.dispose(); }
  });
}

test('轻量 focus 三次未确认后只降级一次，成功取回正文后结束等待', async t => {
  const app = await createFrontendTrafficHarness();
  const cache = await import('../../src/session/cache');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let downloads = 0, focuses = 0;
  try {
    app.sessionState.sessions = [{ id: 'focus-timeout', agent: 'codex', updated: 'v1' }];
    cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'focus-timeout', agent: 'codex',
      authoritative: true, updated: 'v1', historyPending: true, historyTotal: 521,
      messages: [{ role: 'assistant', timestamp: 'tail', content: '最新窗口' }] }));
    app.setPeer(frame => {
      if (frame.type === 'focus_session' && ++focuses > 3) app.inbound({ type: 'session_focused',
        sessionId: frame.sessionId, loadRequestId: frame.loadRequestId, updated: 'v1' });
    });
    globalThis.fetch = async input => {
      downloads++;
      const id = new URL(String(input), 'http://localhost').searchParams.get('loadRequestId');
      return new Response(JSON.stringify({ ok: true, snapshot: { sessionId: 'focus-timeout', loadRequestId: id,
        authoritative: true, agent: 'codex', updated: 'v1', messages: [{ role: 'assistant', content: '已确认的完整正文' }] } }));
    };
    app.manager.openSession('focus-timeout', { focusComposer: true });
    for (let attempt = 0; attempt < 3; attempt++) { t.mock.timers.tick(1001); await flush(); }
    assert.equal(downloads, 1);
    assert.equal(app.rendered[0]?.content, '已确认的完整正文');
    assert.equal(app.sessionState.activeSessionLoad, null);
    assert.equal(app.nodes.get('session-sync-hint')!.hidden, true);
  } finally { await app.dispose(); t.mock.timers.reset(); }
});

test('上一轮快照的延迟绘制收尾不能关闭下一轮同步提示', async t => {
  const app = await createFrontendTrafficHarness();
  const cache = await import('../../src/session/cache');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let downloads = 0;
  try {
    app.sessionState.sessions = [{ id: 'next-load', agent: 'codex', updated: 'v1' }];
    cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'next-load', authoritative: true,
      updated: 'v1', messages: [{ role: 'assistant', timestamp: 'tail', content: '正文' }] }));
    app.setPeer(frame => { if (frame.type === 'focus_session') app.inbound({ type: 'session_focused',
      sessionId: frame.sessionId, loadRequestId: frame.loadRequestId, updated: 'v1' }); });
    globalThis.fetch = (_input, init) => {
      if (++downloads === 1) return Promise.resolve(new Response(null, { status: 304 }));
      return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    };
    const open = () => app.manager.openSession('next-load', { forceSync: true, blocking: false });
    open(); await flush();
    assert.equal(app.sessionState.activeSessionLoad, null);
    open(); await flush();
    const requestId = app.sessionState.activeSessionLoad?.loadRequestId;
    assert.ok(requestId);
    t.mock.timers.tick(0); await flush();
    assert.equal(app.sessionState.activeSessionLoad?.loadRequestId, requestId, '旧帧不能用 sessionId 清理新请求');
  } finally { await app.dispose(); t.mock.timers.reset(); }
});

test('无正文的 WS 冷加载断开后释放旧归属，允许重连重新发起加载', async t => {
  const app = await createFrontendTrafficHarness();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    class Socket {
      static OPEN = 1; static CONNECTING = 0;
      readyState = 0;
      send() {} close() {}
    }
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: Socket });
    app.connection.setupConnectionHandlers({ handleMessage: app.handlers.handleServerMessage,
      clearSessionLoading: app.manager.clearSessionLoading, appendError() {}, getPendingAuthPassword: () => null });
    app.connectionState.ws = null; app.connection.connect();
    app.sessionState.currentSessionId = null;
    app.manager.setSessionLoading('cold-disconnect', { loadRequestId: 'cold-request', blocking: true });
    app.connectionState.ws!.onclose!({} as CloseEvent);
    assert.equal(app.sessionState.activeSessionLoad, null, '无正文也保留旧归属会阻止恢复入口重发请求');
  } finally {
    if (app.connectionState.reconnectTimer) clearTimeout(app.connectionState.reconnectTimer);
    app.connectionState.reconnectTimer = null; app.connectionState.reconnectAttempts = 0;
    await app.dispose(); t.mock.timers.reset();
  }
});

/** 真实 HTTP 304 收尾必须立即撤掉等待提示，不能在已完成后继续保留加载文案。 */
test('缓存可见时只提示后台同步，304 到达后立即结束提示', async t => {
  const app = await createFrontendTrafficHarness();
  const cache = await import('../../src/session/cache');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let respond: (response: Response) => void;
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    app.sessionState.sessions = [{ id: 'check-window', agent: 'codex', updated: 'v2' }];
    cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'check-window', agent: 'codex',
      authoritative: true, updated: 'v1', historyPending: true, historyBuffered: 1, historyTotal: 521,
      messages: [{ role: 'assistant', timestamp: 'tail', content: '已显示的正文' }] }), { etag: '"v1"' });
    globalThis.fetch = () => new Promise<Response>(resolve => { respond = resolve; });
    app.setPeer(frame => {
      if (frame.type === 'focus_session') app.inbound({ type: 'session_focused', sessionId: frame.sessionId,
        loadRequestId: frame.loadRequestId, updated: 'v2' });
    });
    app.manager.openSession('check-window', { focusComposer: true });
    await flush(); t.mock.timers.tick(2300); await flush();
    assert.equal(app.rendered[0]?.content, '已显示的正文');
    assert.equal(app.nodes.get('session-loading-overlay')!.hidden, true);
    assert.equal(app.nodes.get('msg-input')!.disabled, false);
    assert.match(app.nodes.get('session-sync-hint-label')!.textContent, /正在确认是否有更新/);
    respond!(new Response(null, { status: 304 })); await flush();
    assert.equal(app.sessionState.activeSessionLoad, null);
    assert.equal(app.nodes.get('session-sync-hint')!.hidden, true, '304 已完成后不能再保留等待文案');
  } finally { await app.dispose(); t.mock.timers.reset(); }
});

for (const reason of ['foreground_resync', 'reconnect_resync']) {
  test(`已完成会话 ${reason} 版本相同仅确认不下载正文`, async () => {
    const app = await createFrontendTrafficHarness();
    const cache = await import('../../src/session/cache');
    let downloads = 0;
    try {
      app.connectionState.pendingInitialSessionLoad = false;
      app.sessionState.currentSessionId = 'quiet-complete';
      app.sessionState.loadedHistorySessionId = 'quiet-complete';
      app.sessionState.sessions = [{ id: 'quiet-complete', agent: 'codex', updated: 'v1', isRunning: false }];
      cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'quiet-complete', agent: 'codex',
        authoritative: true, updated: 'v1', eventSequence: 0, messages: [{ role: 'assistant', content: '已完成正文' }] }));
      globalThis.fetch = async () => { downloads++; throw new Error('相同版本不下载'); };
      app.setPeer(frame => { if (frame.type === 'focus_session') app.inbound({ type: 'session_focused',
        sessionId: frame.sessionId, loadRequestId: frame.loadRequestId, updated: 'v1', eventSequence: 0, isRunning: false }); });
      app.manager.openSession('quiet-complete', { forceSync: true, blocking: false, context: { reason } });
      await flush(); await flush();
      assert.equal(downloads, 0);
      assert.equal(app.sessionState.loadedHistorySessionId, 'quiet-complete');
      assert.equal(app.sessionState.activeSessionLoad, null);
      assert.equal(app.nodes.get('session-sync-hint')!.hidden, true);
    } finally { await app.dispose(); }
  });
}

/** 真实 manager→HTTP失败→focus→WS链路，复现304丢失后不该无条件重传正文。 */
for (const changed of [false, true]) {
  test(`HTTP失败后版本${changed ? '变化补正文' : '一致直接收尾'}`, async () => {
    const app = await createFrontendTrafficHarness();
    const cache = await import('../../src/session/cache');
    let downloads = 0, wsLoads = 0;
    try {
      app.connectionState.pendingInitialSessionLoad = false;
      app.sessionState.currentSessionId = 'lost-304';
      app.sessionState.sessions = [{ id: 'lost-304', agent: 'codex', updated: 'v1' }];
      cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'lost-304', agent: 'codex',
        authoritative: true, updated: 'v1', eventSequence: 0, messages: [{ role: 'assistant', content: '旧正文' }] }));
      globalThis.fetch = async () => { downloads++; throw new TypeError('Failed to fetch'); };
      app.setPeer(frame => {
        if (frame.type === 'focus_session') app.inbound({ type: 'session_focused', sessionId: frame.sessionId,
          loadRequestId: frame.loadRequestId, updated: changed ? 'v2' : 'v1', eventSequence: 0, isRunning: false });
        if (frame.type === 'load_session') {
          wsLoads++;
          app.inbound({ ...frame, sessionId: frame.sessionId, authoritative: true,
            updated: 'v2', agent: 'codex', messages: [{ role: 'assistant', content: '最新正文' }], type: 'session_info' });
        }
      });
      app.manager.openSession('lost-304', { forceSync: true, blocking: false, context: { reason: 'active_session_refresh' } });
      await flush(); await flush();
      assert.equal(downloads, 1);
      assert.equal(wsLoads, changed ? 1 : 0);
      assert.equal(app.sessionState.activeSessionLoad, null);
      assert.equal(app.nodes.get('session-sync-hint')!.hidden, true);
      assert.equal(app.rendered[0]?.content, changed ? '最新正文' : '旧正文');
    } finally { await app.dispose(); }
  });
}

test('新建空会话命中完整缓存时也确认订阅，忽略快速切换的旧回执和旧连接', async () => {
  const app = await createFrontendTrafficHarness();
  const { emitWsEvent } = await import('../../src/ws/events');
  const focus: Array<{ sessionId: string; loadRequestId: string }> = [];
  const acknowledge = (request: (typeof focus)[number]) => app.inbound({
    ...request, type: 'session_focused', updated: 'v1', eventSequence: 0,
  });
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    app.setPeer(frame => { if (frame.type === 'focus_session') focus.push(frame); });
    const existing = 'agy-existing', created = 'agy-created';
    for (const sessionId of [existing, created]) app.inbound({
      type: 'session_info', sessionId, agent: 'agy', updated: 'v1', messages: [], mode: 'default',
    });
    app.inbound({ type: 'session_list', sessions: [existing, created].map(id => ({ id, agent: 'agy', updated: 'v1' })) });
    app.manager.openSession(existing);
    acknowledge(focus[0]);
    await flush();
    assert.equal(app.manager.isSessionViewConfirmed(existing), true);

    app.inbound({ type: 'session_created', sessionId: created });
    assert.equal(app.sessionState.currentSessionId, created, '可以立即显示已缓存的新会话');
    assert.equal(app.manager.isSessionViewConfirmed(created), false);
    assert.equal(focus[1]?.sessionId, created, '完整缓存仍发起确认');
    app.manager.openSession(existing);
    app.manager.openSession(created);
    acknowledge(focus[1]);
    acknowledge(focus[2]);
    assert.equal(app.manager.isSessionViewConfirmed(created), false, '旧导航回执不可确认新导航');
    acknowledge(focus[3]);
    await flush();
    assert.equal(app.manager.isSessionViewConfirmed(created), true);

    emitWsEvent('connection_disconnected', null);
    assert.equal(app.manager.isSessionViewConfirmed(created), false);
    app.manager.openSession(created);
    acknowledge(focus[3]);
    assert.equal(app.manager.isSessionViewConfirmed(created), false, '断线前回执不可确认新请求');
    acknowledge(focus[4]);
    await flush();
    assert.equal(app.manager.isSessionViewConfirmed(created), true);

    app.inbound({ type: 'mode_change_rejected', sessionId: existing });
    assert.equal(app.manager.isSessionViewConfirmed(created), true);
    app.inbound({ type: 'mode_change_rejected', sessionId: created });
    assert.equal(app.manager.isSessionViewConfirmed(created), false);
    app.manager.openSession(created);
    acknowledge(focus[5]);
    await flush();
    assert.equal(app.manager.isSessionViewConfirmed(created), true, '被拒后重新打开应恢复确认');
  } finally { await app.dispose(); }
});

test('仅带 viewBound 的 WS 加载回执能够确认订阅', async () => {
  const app = await createFrontendTrafficHarness();
  const sessionId = 'agy-ws';
  let request: { loadRequestId: string } | undefined;
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    app.connectionState.authToken = null;
    app.sessionState.sessions = [{ id: sessionId, agent: 'agy', updated: 'v1' }];
    app.setPeer(frame => { if (frame.type === 'load_session') request = frame; });
    app.manager.openSession(sessionId, { forceSync: true });
    assert.ok(request);
    const snapshot = { type: 'session_info', sessionId, loadRequestId: request.loadRequestId,
      loadScope: 'in_session', agent: 'agy', updated: 'v1', authoritative: true, messages: [] };
    app.inbound(snapshot);
    assert.equal(app.manager.isSessionViewConfirmed(sessionId), false);
    app.inbound({ ...snapshot, viewBound: true });
    assert.equal(app.manager.isSessionViewConfirmed(sessionId), true);
  } finally { await app.dispose(); }
});

test('切换新会话期间旧会话的完成同步不能取消导航', async () => {
  const app = await createFrontendTrafficHarness();
  try {
    app.sessionState.currentSessionId = 'previous';
    app.sessionState.sessions = ['previous', 'target'].map(id => ({ id, agent: 'agy' }));
    app.connectionState.authToken = null;
    const loads: string[] = [];
    app.setPeer(frame => { if (frame.type === 'load_session') loads.push(frame.sessionId); });
    app.manager.openSession('target', { forceSync: true });
    app.inbound({ type: 'done', sessionId: 'previous' });
    assert.equal(app.sessionState.activeSessionLoad?.sessionId, 'target');
    assert.deepEqual(loads, ['target']);
    app.manager.clearSessionLoading();
    app.connectionState.pendingInitialSessionLoad = true;
    app.inbound({ type: 'session_list', sessions: app.sessionState.sessions });
    assert.equal(app.sessionState.activeSessionLoad?.sessionId, 'target');
    assert.deepEqual(loads, ['target', 'target'], 'WS 冷加载归属已清除时仍恢复原导航');
  } finally { await app.dispose(); }
});

test('权限确认先到时，旧 HTTP 正文不能还原已撤销的权限', async () => {
  const app = await createFrontendTrafficHarness();
  const cache = await import('../../src/session/cache');
  const sessionId = 'agy-mode';
  try {
    app.sessionState.currentSessionId = sessionId;
    app.sessionState.sessions = [{ id: sessionId, agent: 'agy', updated: 'v1' }];
    let deliver: (response: Response) => void = () => assert.fail('缺少 HTTP 请求');
    let requestId = '';
    globalThis.fetch = async input => new Promise(resolve => {
      requestId = new URL(String(input), 'http://localhost').searchParams.get('loadRequestId') ?? '';
      deliver = resolve;
    });
    app.setPeer(frame => {
      if (frame.type === 'focus_session') app.inbound({ type: 'session_focused', sessionId,
        loadRequestId: frame.loadRequestId, updated: 'v1' });
    });
    app.manager.openSession(sessionId, { forceSync: true, blocking: false });
    app.inbound({ type: 'mode_changed', sessionId, mode: 'default', permissionModeRevision: 2 });
    deliver(Response.json({ ok: true, snapshot: { sessionId, loadRequestId: requestId, mode: 'yolo', permissionModeRevision: 1, agent: 'agy',
      authoritative: true, updated: 'v1', eventSequence: 0, messages: [] } }));
    await flush();
    assert.equal(app.sessionState.currentMode, 'default');
    assert.equal(cache.buildCachedSessionSnapshot(sessionId)?.mode, 'default');
    assert.equal(app.sessionState.sessionCache.get(sessionId)?.snapshot.updated, 'v1');
  } finally { await app.dispose(); }
});
