import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';
import { requestHttpSessionSnapshot, resetHttpSessionSnapshotCache } from '../../src/session/http-session-loader';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

/** 使用真实认证分发、manager、HTTP reader 和缓存，重演下载中发生 WS 重连。 */
test('同凭据重连复用在途快照并重新确认 focus，换凭据仍取消旧响应', async () => {
  const app = await createFrontendTrafficHarness();
  let body: ReadableStreamDefaultController<Uint8Array>;
  const requests: string[] = [], focusIds: string[] = [];
  let requestId = '';
  try {
    app.sessionState.currentSessionId = 'network-session';
    app.setPeer(frame => {
      if (frame.type === 'focus_session') {
        focusIds.push(frame.loadRequestId);
        app.inbound({ type: 'session_focused', sessionId: frame.sessionId, loadRequestId: frame.loadRequestId, updated: 'v1', eventSequence: 0 });
      }
    });
    globalThis.fetch = async input => {
      const url = new URL(String(input), 'http://localhost');
      requests.push(url.pathname); requestId = url.searchParams.get('loadRequestId')!;
      return new Response(new ReadableStream({ start(controller) { body = controller; } }));
    };
    app.manager.openSession('network-session', { forceSync: true, context: { reason: 'foreground_resync' } });
    await flush();
    const original = requestId;
    app.inbound({ type: 'auth_result', success: true, token: 'isolated-token' });
    app.inbound({ type: 'session_list', sessions: [{ id: 'network-session', agent: 'codex' }] });
    await flush();
    assert.equal(requests.length, 1, '重连不应取消正文后重新 GET');
    assert.equal(app.sessionState.activeSessionLoad?.loadRequestId, original);
    assert.ok(focusIds.filter(id => id === original).length >= 2, '新连接必须重新绑定 viewer');
    body!.enqueue(new TextEncoder().encode(JSON.stringify({ ok: true, snapshot: {
      sessionId: 'network-session', loadRequestId: original, agent: 'codex', authoritative: true,
      updated: 'v1', eventSequence: 0,
      complete: true, messages: [{ role: 'user', clientMessageId: 'kept', content: '完整正文' }],
    } }))); body!.close(); await flush();
    assert.equal(app.rendered[0]?.content, '完整正文');
    assert.equal(app.sessionState.activeSessionLoad, null);

    app.manager.openSession('network-session', { forceSync: true }); await flush();
    app.inbound({ type: 'auth_result', success: true, token: 'different-token' });
    // 模拟不遵守 abort 的传输，迟到结果仍不得提交。
    try { body!.enqueue(new TextEncoder().encode('old')); body!.close(); } catch { /* 真实 reader 可能已取消。 */ }
    await flush();
    assert.equal(app.rendered[0]?.content, '完整正文');
    assert.equal(app.sessionState.activeSessionLoad, null);
  } finally { await app.dispose(); }
});

test('响应头超时与总时长上限分别生效，持续小块不能无限延长加载', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const logs: any[] = [], fallbacks: any[] = [];
  let body: ReadableStreamDefaultController<Uint8Array>;
  const options = { sessionId: 'bounded', loadRequestId: 'headers', authToken: 'token', hasAuthoritativeContent: () => false,
    sendFocus() {}, apply() { assert.fail('不能应用未完成正文'); }, fallback: message => fallbacks.push(message),
    log: (event, payload) => logs.push({ event, payload }) };
  try {
    requestHttpSessionSnapshot({ ...options, fetchJson: (_input, init) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
    }) });
    t.mock.timers.tick(5001); await flush();
    assert.equal(logs.find(row => row.event === 'http-session-snapshot:timeout').payload.timeoutKind, 'headers');
    requestHttpSessionSnapshot({ ...options, loadRequestId: 'total', fetchJson: async () => new Response(new ReadableStream({ start(controller) { body = controller; } })) });
    await flush();
    for (let i = 0; i < 7; i++) { t.mock.timers.tick(4000); body!.enqueue(new Uint8Array([32])); await flush(); }
    t.mock.timers.tick(2001); await flush();
    assert.equal(logs.filter(row => row.event === 'http-session-snapshot:timeout').at(-1).payload.timeoutKind, 'total');
    assert.equal(fallbacks.length, 2);
  } finally { resetHttpSessionSnapshotCache(); t.mock.timers.reset(); }
});

test('重连复用正文落后于 focus 版本时，完成后条件校验并补回断线期间消息', async () => {
  const app = await createFrontendTrafficHarness();
  let body: ReadableStreamDefaultController<Uint8Array>, requestId = '';
  const validators: (string | null)[] = [];
  let revalidated: () => void;
  const nextFetch = new Promise<void>(resolve => { revalidated = resolve; });
  const payload = (id: string, content: string, version: string) => JSON.stringify({ ok: true, snapshot: {
    sessionId: 'versioned', loadRequestId: id, updated: version, eventSequence: 0, authoritative: true, complete: true,
    agent: 'codex', messages: [{ role: 'user', clientMessageId: 'question', content }],
  } });
  try {
    app.sessionState.currentSessionId = 'versioned';
    app.setPeer(frame => { if (frame.type === 'focus_session') app.inbound({ type: 'session_focused',
      sessionId: frame.sessionId, loadRequestId: frame.loadRequestId, eventSequence: 0, updated: validators.length ? 'v2' : 'v1' }); });
    globalThis.fetch = async (input, init) => {
      const id = new URL(String(input), 'http://localhost').searchParams.get('loadRequestId')!;
      validators.push(new Headers(init?.headers).get('If-None-Match')); requestId = id;
      if (validators.length === 2) revalidated();
      return validators.length === 1 ? new Response(new ReadableStream({ start(controller) { body = controller; } }), { headers: { etag: 'v1' } })
        : new Response(payload(id, '断线期间的新消息', 'v2'), { headers: { etag: 'v2' } });
    };
    app.manager.openSession('versioned', { forceSync: true, context: { reason: 'foreground_resync' } }); await flush();
    app.inbound({ type: 'auth_result', success: true, token: 'isolated-token' });
    app.inbound({ type: 'session_list', sessions: [{ id: 'versioned', agent: 'codex' }] }); await flush();
    assert.equal(validators.length, 1);
    body!.enqueue(new TextEncoder().encode(payload(requestId, '旧正文', 'v1'))); body!.close();
    await nextFetch; await flush();
    assert.deepEqual(validators, [null, 'v1']);
    assert.equal(app.rendered[0]?.content, '断线期间的新消息');
  } finally { await app.dispose(); }
});

/** 虚拟时钟锁住慢速但持续有进展的正文，避免依赖机器快慢。 */
test('正文持续有进展可超过旧 5 秒预算，正文停滞只降级一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  resetHttpSessionSnapshotCache();
  let body: ReadableStreamDefaultController<Uint8Array>;
  const applied: any[] = [], fallbacks: any[] = [], logs: any[] = [];
  const options = {
    sessionId: 'slow', loadRequestId: 'slow-1', authToken: 'token', hasAuthoritativeContent: () => false,
    sendFocus() {}, apply: message => applied.push(message), fallback: message => fallbacks.push(message),
    log: (event, payload) => logs.push({ event, payload }),
    fetchJson: async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { body = controller; } })),
  };
  try {
    requestHttpSessionSnapshot(options); await flush();
    body!.enqueue(new TextEncoder().encode('{"ok":true,"snapshot":')); await flush();
    for (let i = 0; i < 3; i++) { t.mock.timers.tick(2000); body!.enqueue(new TextEncoder().encode(' ')); await flush(); }
    body!.enqueue(new TextEncoder().encode(JSON.stringify({ sessionId: 'slow', loadRequestId: 'slow-1', authoritative: true, messages: [] }) + '}'));
    body!.close(); await flush();
    assert.equal(applied.length, 1); assert.equal(fallbacks.length, 0);
    requestHttpSessionSnapshot({ ...options, loadRequestId: 'slow-2' }); await flush();
    t.mock.timers.tick(5001); await flush();
    assert.equal(fallbacks.length, 1);
    assert.equal(logs.find(row => row.event === 'http-session-snapshot:timeout')?.payload.timeoutKind, 'body_idle');
    t.mock.timers.tick(60000); await flush(); assert.equal(fallbacks.length, 1);
  } finally { resetHttpSessionSnapshotCache(); t.mock.timers.reset(); }
});

/** 真实列表分发与事件总线共同验证：断线不留下 handler 自有 pending 阻挡下一轮。 */
test('预览 WS 降级断线后，真实列表分发可以重试同版本', async () => {
  const app = await createFrontendTrafficHarness();
  const { emitWsEvent } = await import('../../src/ws/events');
  const fallbacks: string[] = [];
  try {
    app.sessionState.currentSessionId = 'current';
    app.connectionState.pendingInitialSessionLoad = false;
    globalThis.fetch = async () => { throw new Error('network'); };
    app.setPeer(frame => { if (frame.type === 'preload_session') fallbacks.push(frame.sessionId); });
    const list = { type: 'session_list', sessions: [
      { id: 'current', agent: 'codex', updated: 'v1' }, { id: 'preview', agent: 'codex', updated: 'v1' },
    ] };
    app.inbound(list); await flush();
    assert.deepEqual(fallbacks, ['preview']);
    assert.deepEqual(app.handlers.captureMessageHandlerCheckpoint().preloadingSessionIds, ['preview']);
    emitWsEvent('connection_disconnected', {});
    assert.deepEqual(app.handlers.captureMessageHandlerCheckpoint().preloadingSessionIds, []);
    app.inbound(list); await flush();
    assert.deepEqual(fallbacks, ['preview', 'preview']);
  } finally { await app.dispose(); }
});
