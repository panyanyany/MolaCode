import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const current = { id: 'current', agent: 'codex', updated: '2026-11-13T00:00:00Z' };
const preview = { id: 'preview', agent: 'codex', updated: '2026-11-13T00:00:00Z' };
const list = (rows = [current, preview]) => ({ type: 'session_list', sessions: rows });
const payload = () => ({ sessionId: 'preview', preloadOnly: true, projection: 'preview', agent: 'codex',
  updated: preview.updated, messages: [{ role: 'user', content: '迟到旧正文', clientMessageId: 'old-user' }],
  historyTotal: 1, historyBuffered: 1 });

/** 真实分发/缓存入口：移除与清空都必须在缓存写入前拒绝旧 HTTP。 */
for (const action of ['removed', 'cleared'] as const) test(`预览 HTTP 在会话${action}后迟到，不恢复旧缓存或成功版本`, async () => {
  const app = await createFrontendTrafficHarness();
  let resolveResponse!: (response: Response) => void;
  const requested = new Promise<void>(resolve => {
    globalThis.fetch = () => { resolve(); return new Promise<Response>(response => { resolveResponse = response; }); };
  });
  try {
    app.sessionState.currentSessionId = 'current'; app.connectionState.pendingInitialSessionLoad = false;
    app.inbound(list()); await requested;
    app.inbound(action === 'removed' ? list([current]) : { type: 'session_cleared', sessionId: 'preview' });
    resolveResponse(new Response(JSON.stringify({ ok: true, previews: [payload()], missing: [], failures: [] })));
    await flush(); await flush();
    assert.equal(app.sessionState.sessionCache.has('preview'), false);
    assert.deepEqual(app.handlers.captureMessageHandlerCheckpoint().previewVersions, []);
  } finally { await app.dispose(); }
});

test('WS 预览超时重试后，旧成功/旧错误及无身份响应均不能应用或结束新任务', async t => {
  const app = await createFrontendTrafficHarness();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const requests: Record<string, unknown>[] = [];
  try {
    app.sessionState.currentSessionId = 'current'; app.connectionState.pendingInitialSessionLoad = false;
    globalThis.fetch = async () => { throw new Error('synthetic offline'); };
    app.setPeer(frame => { if (frame.type === 'preload_session') requests.push(frame); });
    app.inbound(list()); await flush();
    assert.equal(typeof requests[0]?.loadRequestId, 'string');
    t.mock.timers.tick(10001); await flush();
    app.inbound(list()); await flush();
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0].loadRequestId, requests[1].loadRequestId);
    app.inbound({ type: 'session_info', ...payload(), loadRequestId: requests[0].loadRequestId });
    app.inbound({ type: 'error', preloadOnly: true, sessionId: 'preview', loadRequestId: requests[0].loadRequestId });
    app.inbound({ type: 'session_info', ...payload() });
    assert.equal(app.sessionState.sessionCache.has('preview'), false);
    assert.deepEqual(app.handlers.captureMessageHandlerCheckpoint().preloadingSessionIds, ['preview']);
    app.inbound({ type: 'session_info', ...payload(), loadRequestId: requests[1].loadRequestId });
    assert.equal(app.sessionState.sessionCache.get('preview')?.snapshot.messages[0].content, '迟到旧正文');
    assert.deepEqual(app.handlers.captureMessageHandlerCheckpoint().preloadingSessionIds, []);
  } finally { await app.dispose(); t.mock.timers.reset(); }
});

test('在途预览收到新版本后无需另一次列表事件，自动补取最新版本', async () => {
  const app = await createFrontendTrafficHarness();
  const responses: ((response: Response) => void)[] = [];
  globalThis.fetch = () => new Promise<Response>(resolve => { responses.push(resolve); });
  const complete = (index: number, updated: string) => responses[index](new Response(JSON.stringify({ ok: true,
    previews: [{ ...payload(), updated }], missing: [], failures: [] })));
  const v2 = '2026-11-13T00:00:01Z';
  const v3 = '2026-11-13T00:00:02Z';
  try {
    app.sessionState.currentSessionId = 'current'; app.connectionState.pendingInitialSessionLoad = false;
    app.inbound(list()); await flush();
    app.inbound(list([current, { ...preview, updated: v2 }]));
    app.inbound(list([current, { ...preview, updated: v3 }]));
    complete(0, preview.updated); await flush(); await flush();
    assert.equal(responses.length, 2, '不能等下一次 session_list 才发现新版本');
    complete(1, v3); await flush(); await flush();
    assert.equal(app.sessionState.sessionCache.get('preview')?.version, v3);
    assert.deepEqual(app.handlers.captureMessageHandlerCheckpoint().previewVersions, [['preview', `${v3}:false`]]);
    app.inbound(list([current, { ...preview, updated: v3 }])); await flush();
    assert.equal(responses.length, 2, '已成功版本不能重复下载');
  } finally { await app.dispose(); }
});
