import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionSnapshotBuilder } from '../../srv/session-snapshot-builder';
import { createSessionHttpRoutes } from '../../srv/session-http-routes';

/** 纯合成工具轨迹，保留工具数量/双表示结构，不使用生产正文和身份。 */
function fixture(count = 6741) {
  const tools = Array.from({ length: count }, (_, index) => ({ type: 'tool_call', id: `synthetic-tool-${index}`,
    name: 'McpToolCall', done: true, input: { query: 'synthetic-input-'.repeat(30) }, result: 'synthetic-output-'.repeat(125) }));
  const session = { id: 'synthetic-session', agent: 'codex', updated: 'synthetic-v1', messages: [
    { role: 'user', clientMessageId: 'synthetic-user', content: '合成问题' },
    { role: 'assistant', messageId: 'synthetic-assistant', content: '合成答案', toolCalls: tools,
      segments: [{ type: 'text', text: '合成答案' }, ...tools] },
  ] };
  const builder = createSessionSnapshotBuilder({ normalizeSession: value => value, getAgent: () => 'codex',
    activeProcesses: new Map(), refreshAttachments: value => value, resolveDisplayModel: () => '' });
  const routes = createSessionHttpRoutes({ ...builder, initialHistoryCount: 12,
    hasActiveToken: token => token === 'synthetic-token', loadSession: id => id === session.id ? session : null,
    buildSessionSnapshot: builder.buildSessionInfoPayload, buildSessionPreview: () => null,
    writeHeadWithSecurity: (res, status, headers) => { res.status = status; res.headers = headers; } });
  function get(path: string, token = 'synthetic-token', headers: Record<string, string> = {}) {
    const response = { status: 0, headers: {} as Record<string, string>, body: '', end(body = '') { this.body = body; } };
    assert.equal(routes.handleSessionHttpRequest({ method: 'GET', headers: { authorization: `Bearer ${token}`, ...headers } },
      response, new URL(path, 'http://synthetic.invalid')), true);
    return { ...response, json: () => JSON.parse(response.body) };
  }
  return { session, tools, builder, get };
}

test('集成：6741 条工具记录首屏只传摘要，完整正文/身份/工具顺序不变且原始历史不裁剪', () => {
  const { session, tools, builder, get } = fixture();
  const response = get('/api/sessions/synthetic-session/snapshot');
  assert.equal(response.status, 200);
  assert.ok(Buffer.byteLength(response.body) < 5_000_000, `首屏载荷过大：${Buffer.byteLength(response.body)}`);
  const messages = response.json().snapshot.messages;
  assert.equal(messages[0].content, '合成问题');
  assert.equal(messages[1].messageId, 'synthetic-assistant');
  assert.equal(messages[1].content, '合成答案');
  assert.deepEqual(messages[1].toolCalls.map((tool: any) => tool.id), tools.map(tool => tool.id));
  assert.equal(session.messages[1].toolCalls?.[0].result, tools[0].result);
  assert.equal((builder.buildSessionMessagesForClient(session).messages[1] as any).toolCalls[0].result, tools[0].result);
});

/** 从实际快照引用构造请求，不能让测试绕过摘要与详情之间的协议。 */
function detailPath(tool: any) {
  return `/api/sessions/${tool.detailRef.sessionId}/tool-details?${new URLSearchParams({
    messageId: tool.detailRef.messageId, toolId: tool.id, revision: tool.detailRef.revision })}`;
}

test('集成：旧大工具回复不挤占最新首屏，按真实窗口锚点可完整补回历史', async () => {
  const { session, builder, get } = fixture();
  const latest = Array.from({ length: 6 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user',
    clientMessageId: `synthetic-latest-${index}`, messageId: `synthetic-answer-${index}`, content: `最新合成消息 ${index}` }));
  session.messages.push(...latest as any);
  const response = get('/api/sessions/synthetic-session/snapshot');
  const snapshot = response.json().snapshot;
  assert.ok(Buffer.byteLength(response.body) < 50_000, `旧工具轨迹仍进入首屏：${Buffer.byteLength(response.body)}`);
  assert.deepEqual(snapshot.messages.map((message: any) => message.content), latest.map(message => message.content));
  assert.equal(snapshot.historyTotal, 8);
  assert.equal(snapshot.historyBuffered, 6);
  assert.equal(snapshot.historyPending, true);
  const { resolveHistoryChunkRange } = await import('../../srv/session-message-window');
  const range = resolveHistoryChunkRange({ messages: session.messages, loadedCount: snapshot.historyBuffered,
    loadedAnchor: snapshot.messages[0].clientMessageId, chunkSize: 24 });
  assert.deepEqual(range, { start: 0, end: 2, anchorIndex: 2 });
  const all = builder.buildSessionMessagesForClient(session).messages;
  assert.equal((all[1] as any).toolCalls.length, 6741);
  assert.deepEqual([...all.slice(range.start, range.end), ...snapshot.messages].map((message: any) => message.content),
    session.messages.map(message => message.content));
});

test('集成：两种工具表示的引用都能认证取回原详情，并拒绝过期/错误会话/未认证请求', () => {
  const { tools, get } = fixture();
  const snapshot = get('/api/sessions/synthetic-session/snapshot').json().snapshot;
  for (const tool of [snapshot.messages[1].toolCalls[0], snapshot.messages[1].segments[1]]) {
    const path = detailPath(tool);
    assert.equal(get(path, 'invalid-token').status, 401);
    const details = get(path);
    assert.equal(details.status, 200);
    assert.deepEqual(details.json().tool, tools[0]);
    assert.equal(details.headers['Cache-Control'], 'private, no-store');
    assert.equal(get(path.replace('synthetic-session', 'other-session')).status, 404);
    assert.equal(get(path.replace('synthetic-tool-0', 'missing-tool')).status, 404);
  }
  const oldPath = detailPath(snapshot.messages[1].toolCalls[0]);
  const oldEtag = get('/api/sessions/synthetic-session/snapshot').json().etag;
  tools[0].result = '合成变更后的工具输出';
  assert.equal(get(oldPath).status, 409);
  assert.equal(get('/api/sessions/synthetic-session/snapshot', 'synthetic-token', { 'if-none-match': oldEtag }).status, 200);
  const next = get('/api/sessions/synthetic-session/snapshot').json();
  assert.equal(get('/api/sessions/synthetic-session/snapshot', 'synthetic-token', { 'if-none-match': next.etag }).status, 304);
});

test('集成：预取、导航和重连只改变请求上下文时复用同一正文 ETag，真实正文变化仍返回200', () => {
  const { session, get } = fixture(128);
  const previous = get('/api/sessions/synthetic-session/snapshot?reason=background_prefetch&loadRequestId=synthetic-prefetch').json();
  for (const reason of ['session_navigation', 'reconnect_resync', 'foreground_resync']) {
    assert.equal(get(`/api/sessions/synthetic-session/snapshot?reason=${reason}&loadRequestId=synthetic-next`,
      'synthetic-token', { 'if-none-match': previous.etag }).status, 304);
  }
  session.messages.at(-1)!.content = '真实合成正文变化';
  const changed = get('/api/sessions/synthetic-session/snapshot?reason=session_navigation',
    'synthetic-token', { 'if-none-match': previous.etag });
  assert.equal(changed.status, 200);
  assert.equal(changed.json().snapshot.loadSource, 'session_navigation');
});

test('集成：弱缓存先发起权威请求再绘制；缓存不能提前完成加载或把旧工具正文填回', async () => {
  const { createFrontendTrafficHarness } = await import('../replay/session-traffic-frontend');
  let requested = false;
  const renderRequests: boolean[] = [];
  const harness = await createFrontendTrafficHarness({ onRender: () => renderRequests.push(requested) });
  try {
    const { get } = fixture();
    const payload = get('/api/sessions/synthetic-session/snapshot').json().snapshot;
    payload.historyTotal = 14; payload.historyPending = true;
    const { cacheSessionSnapshot } = await import('../../src/session/cache');
    harness.sessionState.sessions = [{ id: payload.sessionId, agent: 'codex', updated: 'synthetic-v1' }] as any;
    // 旧历史 pending 已不再单独意味着弱缓存；这里明确制造版本落后，继续锁住真实弱缓存路径。
    cacheSessionSnapshot({ ...payload, updated: 'synthetic-old' });
    let finish!: (response: Response) => void;
    globalThis.fetch = async () => { requested = true; return new Promise<Response>(resolve => { finish = resolve; }); };
    harness.setPeer(frame => {
      if (frame.type === 'focus_session') queueMicrotask(() => harness.inbound({ type: 'session_focused',
        sessionId: frame.sessionId, loadRequestId: frame.loadRequestId, updated: 'synthetic-v1', eventSequence: 0 }));
    });
    harness.manager.openSession(payload.sessionId, { focusComposer: true });
    assert.deepEqual(renderRequests, [true], '缓存渲染不应挡住 fetch 启动');
    assert.ok(harness.sessionState.activeSessionLoad, '缓存显示不能冒充权威下载完成');
    finish(Response.json({ ok: true, snapshot: { ...payload,
      loadRequestId: harness.sessionState.activeSessionLoad!.loadRequestId } }));
    await harness.waitForIdle(payload.sessionId);
    assert.equal(harness.rendered[1].messageId, 'synthetic-assistant');
    assert.equal(harness.rendered[1].toolCalls[0].result, undefined);
    assert.equal(harness.rendered[1].toolCalls.length, 6741);
    assert.deepEqual(harness.errors, []);
  } finally { await harness.dispose(); }
});

test('集成：交互/图片/运行中工具保留即时数据，双表示 type 差异不影响详情引用', () => {
  const { session, tools, get } = fixture();
  // 两种表示分别创建，模拟真实服务端 toolCalls 没有 type 而 segments 有 type。
  session.messages[1].segments![1] = { ...tools[0], type: 'tool_call' } as any;
  delete (tools[0] as any).type;
  (tools[1] as any).name = 'AskUserQuestion';
  (tools[2] as any).kind = 'image_generation';
  tools[3].done = false;
  const response = get('/api/sessions/synthetic-session/snapshot').json().snapshot.messages[1];
  assert.equal(get(detailPath(response.segments[1])).status, 200);
  for (const index of [1, 2, 3]) {
    assert.equal(response.toolCalls[index].detailRef, undefined);
    assert.equal(response.toolCalls[index].result, tools[index].result);
  }
});

test('集成：大工具权威窗口合并较新的本地流式文字时，保留增量但不恢复旧工具正文', async () => {
  const { createFrontendTrafficHarness } = await import('../replay/session-traffic-frontend');
  const app = await createFrontendTrafficHarness();
  try {
    const { session, get } = fixture();
    const stamp = '2026-01-01T00:00:00.000Z';
    const full = session.messages[1];
    (full as any).timestamp = stamp;
    full.segments![1] = { ...full.toolCalls![0], result: '合成独立 segment 结果' } as any;
    const payload = get('/api/sessions/synthetic-session/snapshot').json().snapshot;
    const { cacheSessionSnapshot, normalizeSessionSnapshot } = await import('../../src/session/cache');
    app.sessionState.currentSessionId = session.id;
    cacheSessionSnapshot({ ...payload, messages: [session.messages[0], { ...full, content: '合成答案新增文字',
      segments: [...full.segments!, { type: 'text', text: '新增文字', phase: 'final' }] }], isRunning: true });
    const merged = normalizeSessionSnapshot({ ...payload, isRunning: true });
    assert.equal(merged.messages[1].content, '合成答案新增文字');
    assert.equal((merged.messages[1].segments!.at(-1) as any).text, '新增文字');
    assert.equal(merged.messages[1].toolCalls![0].result, undefined);
    assert.deepEqual(merged.messages[1].toolCalls![0].detailRef, payload.messages[1].toolCalls[0].detailRef);
    assert.deepEqual((merged.messages[1].segments![1] as any).detailRef, payload.messages[1].segments[1].detailRef);
    assert.ok(Buffer.byteLength(JSON.stringify(merged)) < 5_000_000);
  } finally { await app.dispose(); }
});

test('集成：显式导出一次取回消息的全部工具及版本，不改变首屏摘要和原始历史', () => {
  const { tools, get } = fixture();
  const snapshot = get('/api/sessions/synthetic-session/snapshot').json().snapshot;
  const response = get('/api/sessions/synthetic-session/tool-details?scope=message&messageId=synthetic-assistant');
  assert.equal(response.status, 200);
  assert.equal(response.json().entries.length, 6741);
  assert.deepEqual(response.json().entries[0].tool, tools[0]);
  assert.equal(response.json().entries[0].revision, snapshot.messages[1].toolCalls[0].detailRef.revision);
  assert.equal(get('/api/sessions/synthetic-session/snapshot').json().snapshot.messages[1].toolCalls[0].result, undefined);
});

test('集成：前端完整导出校验详情版本并拒绝混合身份，不回写权威缓存', async () => {
  const { createFrontendTrafficHarness } = await import('../replay/session-traffic-frontend');
  const app = await createFrontendTrafficHarness();
  try {
    const { tools, session, get } = fixture(128);
    session.messages[1].segments![1] = { ...tools[0], result: '合成 segment 独立结果' } as any;
    const snapshot = get('/api/sessions/synthetic-session/snapshot').json().snapshot;
    assert.equal(get(detailPath(snapshot.messages[1].segments[1])).json().tool.result, '合成 segment 独立结果');
    const { hydrateExportToolDetails } = await import('../../src/ui/chat/tool-detail-export');
    let requests = 0;
    globalThis.fetch = async (input, init) => {
      requests++;
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer isolated-token');
      const response = get(String(input)); return new Response(response.body, { status: response.status });
    };
    const exported = await hydrateExportToolDetails(snapshot);
    assert.equal(requests, 1);
    assert.equal(exported.messages[1].toolCalls[0].result, tools[0].result);
    assert.equal(exported.messages[1].segments[1].input.query, tools[0].input.query);
    assert.equal(exported.messages[1].segments[1].result, '合成 segment 独立结果');
    assert.equal(exported.messages[1].toolCalls[0].detailRef, undefined);
    assert.equal(snapshot.messages[1].toolCalls[0].result, undefined);
    tools[0].result = '合成版本变化';
    await assert.rejects(hydrateExportToolDetails(snapshot), /version changed/);
    globalThis.fetch = async input => {
      const response = get(String(input)); app.connectionState.authToken = 'new-synthetic-owner';
      return new Response(response.body, { status: response.status });
    };
    await assert.rejects(hydrateExportToolDetails(snapshot), /identity mismatch/);
  } finally { await app.dispose(); }
});
