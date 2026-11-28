import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';
import { waitForFrontend } from '../replay/session-traffic-waits';

const sessionId = 'compacted-session';

function snapshot(text: string) {
  return {
    sessionId, agent: 'codex', updated: '2026-11-20T07:31:15.000Z', authoritative: true, complete: true,
    messages: [{ role: 'assistant', messageId: 'message-1', content: text }],
  };
}

function event(sequence: number, text: string) {
  return { type: 'session_event', event: { sessionId, eventId: `event-${sequence}`, sessionSeq: sequence,
    type: 'session_snapshot', timestamp: '2026-11-20T07:31:15.000Z', payload: { snapshot: snapshot(text) } } };
}

function snapshotResponse(loadRequestId: string, sequence: number, text: string, etag?: string) {
  return Response.json({ ok: true, snapshot: { ...snapshot(text), loadRequestId, eventSequence: sequence } },
    etag ? { headers: { ETag: etag } } : undefined);
}

function connectPeer(app: Awaited<ReturnType<typeof createFrontendTrafficHarness>>) {
  const sent: any[] = [];
  app.setPeer(frame => {
    sent.push(frame);
    if (frame.type === 'focus_session') queueMicrotask(() => app.inbound({ ...frame, type: 'session_focused' }));
  });
  app.sessionState.sessions = [{ id: sessionId, agent: 'codex', title: '已压缩会话' } as any];
  return sent;
}

function toastMessages() {
  const stack = (document.body.children[0] as HTMLElement | undefined);
  return Array.from(stack?.children ?? [], child => child.textContent);
}

/** 模拟日志从 checkpoint(20) 开始，冷打开复用已在途的真实 HTTP 请求。 */
test('冷打开先取得权威基线，再回放其后的增量，自动恢复期间不提示重试', async () => {
  const renderOptions: { preserveViewport?: boolean }[] = [];
  const app = await createFrontendTrafficHarness({ onRender: options => renderOptions.push(options) });
  try {
    const sent = connectPeer(app);
    let resolveBaseline: ((response: Response) => void) | undefined;
    let loadRequestId = '';
    globalThis.fetch = input => {
      assert.equal(resolveBaseline, undefined, '只能发起一个权威请求');
      loadRequestId = new URL(String(input), 'http://localhost').searchParams.get('loadRequestId')!;
      return new Promise(resolve => { resolveBaseline = resolve; });
    };
    app.manager.openSession(sessionId, { forceSync: true, context: { reason: 'event_correction' } });
    await waitForFrontend(() => resolveBaseline, value => !!value, 'HTTP snapshot started');
    app.inbound(event(21, '打开期间收到的事件'));
    app.inbound({ type: 'session_info', ...snapshot('旧协议尾部广播'), authoritative: false, eventSequence: 21 });
    app.inbound({ type: 'session_info', ...snapshot('旧请求'), eventSequence: 22, loadRequestId: 'other-request' });
    app.inbound(event(24, '最终正文'));
    assert.equal(app.sessionState.activeSessionLoad?.loadRequestId, loadRequestId);
    assert.deepEqual(app.rendered, []);
    assert.deepEqual(toastMessages(), []);
    assert.equal(sent.some(frame => frame.type === 'replay_session_events'), false);

    resolveBaseline!(snapshotResponse(loadRequestId, 22, '最新快照'));
    await app.waitForIdle(sessionId);
    assert.deepEqual(app.rendered.map(message => message.content), ['最新快照']);
    assert.equal(renderOptions.at(-1)?.preserveViewport, false, '跨会话首次校正仍按导航渲染');
    assert.deepEqual(sent.filter(frame => frame.type === 'replay_session_events'),
      [{ type: 'replay_session_events', sessionId, afterSeq: 22 }]);
    app.inbound(event(23, '回放正文'));
    assert.deepEqual(app.rendered.map(message => message.content), ['最终正文']);
    assert.deepEqual(sent.at(-1), { type: 'session_event_ack', sessionId, lastAppliedSeq: 24 });
    assert.deepEqual(toastMessages(), []);
  } finally { await app.dispose(); }
});

/** 服务端明确要求基线时先静默恢复，只有本次加载终态失败才提示。 */
test('校正请求合并，真正失败时保留正文并允许重新打开重试', async () => {
  const app = await createFrontendTrafficHarness();
  try {
    const sent = connectPeer(app);
    app.sessionState.currentSessionId = sessionId;
    app.inbound({ type: 'session_info', ...snapshot('已显示正文'), eventSequence: 3 });
    const { setSessionCacheValidator, getSessionCacheValidator } = await import('../../src/session/cache');
    setSessionCacheValidator(sessionId, '"cached-v3"');
    assert.equal(getSessionCacheValidator(sessionId), '"cached-v3"');
    const requests: { id: string; validator: string | null; resolve: (response: Response) => void }[] = [];
    globalThis.fetch = (input, init) => new Promise(resolve => {
      requests.push({ id: new URL(String(input), 'http://localhost').searchParams.get('loadRequestId')!,
        validator: new Headers(init?.headers).get('If-None-Match'), resolve });
    });
    const correction = { type: 'session_event_correction', sessionId, message: '已超过日志保留范围' };
    app.inbound(event(21, '需要校正'));
    app.inbound(correction);
    app.inbound(correction);
    await waitForFrontend(() => requests, value => value.length > 0, 'correction started');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].validator, null);
    assert.deepEqual(sent.filter(frame => frame.type === 'replay_session_events'),
      [{ type: 'replay_session_events', sessionId, afterSeq: 3 }]);
    assert.deepEqual(toastMessages(), []);

    requests[0].resolve(new Response(null, { status: 404 }));
    await waitForFrontend(() => app.sessionState.activeSessionLoad, value => !value, 'correction failed');
    assert.deepEqual(toastMessages(), ['会话同步需要重试，当前内容已保留。']);
    assert.deepEqual(app.rendered.map(message => message.content), ['已显示正文']);
    app.inbound(event(22, '失败后仍需基线'));
    app.inbound(correction);
    assert.equal(requests.length, 1);

    app.manager.openSession(sessionId);
    await waitForFrontend(() => requests, value => value.length === 2, 'manual retry started');
    requests[1].resolve(snapshotResponse(requests[1].id, 22, '重试后的正文'));
    await app.waitForIdle(sessionId);
    assert.deepEqual(app.rendered.map(message => message.content), ['重试后的正文']);
    assert.equal(app.handlers.sessionSyncRecovery.needsSnapshot(sessionId), false);
    assert.deepEqual(toastMessages(), ['会话同步需要重试，当前内容已保留。']);
  } finally { await app.dispose(); }
});

/** 304 的前置条件是 ETag 对应真实缓存；拒绝与即时补增量都不能把标签写给另一份正文。 */
test('拒绝的校正快照与被后续事件替换的快照均不能提交 ETag', async () => {
  const app = await createFrontendTrafficHarness();
  try {
    connectPeer(app);
    app.sessionState.currentSessionId = sessionId;
    app.inbound({ type: 'session_info', ...snapshot('序号 10'), eventSequence: 10 });
    const requests: { id: string; resolve: (response: Response) => void }[] = [];
    globalThis.fetch = input => new Promise(resolve => {
      requests.push({ id: new URL(String(input), 'http://localhost').searchParams.get('loadRequestId')!, resolve });
    });
    app.inbound({ type: 'session_event_correction', sessionId });
    await waitForFrontend(() => requests.length, count => count === 1, '校正请求');
    requests[0].resolve(snapshotResponse(requests[0].id, 9, '过期正文', '"rejected-9"'));
    await waitForFrontend(() => app.sessionState.activeSessionLoad, value => !value, '拒绝过期快照');
    const { getSessionCacheValidator } = await import('../../src/session/cache');
    const { snapshotEtags } = await import('../../src/session/http-session-lifecycle');
    assert.equal(getSessionCacheValidator(sessionId), null);
    assert.equal(snapshotEtags.has(sessionId), false);
    assert.equal(app.rendered[0].content, '序号 10');

    app.manager.openSession(sessionId);
    await waitForFrontend(() => requests.length, count => count === 2, '重新校正');
    app.inbound(event(12, '序号 12'));
    requests[1].resolve(snapshotResponse(requests[1].id, 11, '序号 11', '"baseline-11"'));
    await app.waitForIdle(sessionId);
    assert.equal(app.rendered[0].content, '序号 12');
    assert.equal(getSessionCacheValidator(sessionId), null);
    assert.equal(snapshotEtags.has(sessionId), false);
  } finally { await app.dispose(); }
});

test('HTTP 降级晚于重连耗尽时结束校正并保留消息', async () => {
  const app = await createFrontendTrafficHarness();
  const originalAttempts = app.connectionState.reconnectAttempts;
  try {
    const sent = connectPeer(app);
    app.sessionState.currentSessionId = sessionId;
    app.inbound({ type: 'session_info', ...snapshot('已显示正文'), eventSequence: 10 });
    let respond: ((response: Response) => void) | undefined;
    globalThis.fetch = () => new Promise(resolve => { respond = resolve; });
    app.inbound({ type: 'session_event_correction', sessionId });
    await waitForFrontend(() => respond, value => !!value, '校正 HTTP 在途');
    const { RECONNECT_MAX_ATTEMPTS } = await import('../../src/constants');
    Object.defineProperty(app.connectionState.ws!, 'readyState', { value: 3 });
    app.connectionState.reconnectAttempts = RECONNECT_MAX_ATTEMPTS;
    app.connection.scheduleReconnect();
    assert.equal(toastMessages().length, 0);
    respond!(new Response(null, { status: 503 }));
    await waitForFrontend(() => app.sessionState.activeSessionLoad, value => !value, '终态收尾');
    assert.equal(app.rendered[0].content, '已显示正文');
    assert.equal(sent.filter(frame => frame.type === 'load_session').length, 0);
    assert.deepEqual(toastMessages(), ['会话同步需要重试，当前内容已保留。']);
  } finally {
    app.connectionState.reconnectAttempts = originalAttempts;
    await app.dispose();
  }
});

test('校正保留当前会话视口，跨会话打开保留调用方的输入框焦点意图', async () => {
  const rendered: { preserveViewport?: boolean }[] = [];
  const app = await createFrontendTrafficHarness({ onRender: options => rendered.push(options) });
  try {
    connectPeer(app);
    app.sessionState.currentSessionId = 'previous-session';
    app.inbound({ type: 'session_event_correction', sessionId });
    let requestId = '';
    let respond: ((response: Response) => void) | undefined;
    globalThis.fetch = input => new Promise(resolve => {
      requestId = new URL(String(input), 'http://localhost').searchParams.get('loadRequestId')!;
      respond = resolve;
    });
    const input = app.nodes.get('msg-input')!;
    let focusCalls = 0;
    Object.defineProperty(input, 'isConnected', { value: true });
    input.focus = () => { focusCalls += 1; };
    app.manager.openSession(sessionId, { focusComposer: true, context: { reason: 'event_correction' } });
    await waitForFrontend(() => respond, value => !!value, '跨会话读取');
    respond!(snapshotResponse(requestId, 10, '第一个快照', '"accepted-10"'));
    await app.waitForIdle(sessionId);
    await waitForFrontend(() => focusCalls, count => count === 1, '导航焦点');
    const { getSessionCacheValidator } = await import('../../src/session/cache');
    assert.equal(getSessionCacheValidator(sessionId), '"accepted-10"');
    assert.equal(rendered.at(-1)?.preserveViewport, false);

    respond = undefined;
    app.inbound({ type: 'session_event_correction', sessionId });
    await waitForFrontend(() => respond, value => !!value, '同会话读取');
    respond!(snapshotResponse(requestId, 11, '校正后快照'));
    await app.waitForIdle(sessionId);
    assert.equal(rendered.at(-1)?.preserveViewport, true);
    assert.equal(focusCalls, 1);
  } finally { await app.dispose(); }
});
