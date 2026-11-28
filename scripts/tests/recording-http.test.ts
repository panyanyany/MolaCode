import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordedFetch } from '../../src/diagnostics/recording-http';
import { requestHttpSessionSnapshot, resetHttpSessionSnapshotCache } from '../../src/session/http-session-loader';
import { sanitizeTrafficData } from '../../src/shared/traffic-recording';
import 'fake-indexeddb/auto';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder, installSessionRecorder, type RecordingCapture } from '../../src/diagnostics/session-recorder';

/** 测试从 Fetch 公开入口消费真实响应，记录器只观察已消费的同一份字节流。 */
function fixture(response: Response | (() => Promise<Response>)) {
  const events: { kind: string; data: any; context: any }[] = [];
  const record: RecordingCapture = Object.assign((kind, data, context) => { events.push({ kind, data: sanitizeTrafficData(data).value, context }); }, {
    reserve(kind, context) {
      const event = { kind, data: null, context }; events.push(event);
      return { commit(data) { event.data = sanitizeTrafficData(data).value; }, discard() { event.data = null; } };
    }, onInvalidate: () => () => {},
  });
  const fetcher = createRecordedFetch(async () => typeof response === 'function' ? response() : response,
    { sessionId: 'session', record, requestId: () => 'trace-id' });
  return { fetcher, events };
}

test('流式 UTF8 跨块解码一次，凭据剔除而消息原文保留', async () => {
  const bytes = new TextEncoder().encode('{"text":"中文"}');
  let index = 0, pulls = 0;
  const original = new Response(new ReadableStream({ pull(controller) {
    pulls++; if (index < bytes.length) controller.enqueue(bytes.slice(index, ++index)); else controller.close();
  } }), { headers: { 'content-type': 'application/json', 'set-cookie': 'hidden' } });
  original.clone = () => { throw new Error('must not clone'); };
  const { fetcher, events } = fixture(original);
  const response = await fetcher('/api/sessions/session/snapshot?token=secret', { headers: { Authorization: 'Bearer secret', 'If-None-Match': 'v1' } });
  assert.deepEqual(await response.json(), { text: '中文' });
  assert.equal(pulls, bytes.length + 1);
  assert.equal(events.filter(event => event.kind === 'http-chunk').map(event => event.data.text).join(''), '{"text":"中文"}');
  assert.deepEqual(events[0].data, { url: '/api/sessions/session/snapshot', method: 'GET', headers: { 'if-none-match': 'v1' } });
  assert.equal(JSON.stringify(events).includes('secret'), false);
  assert.equal(JSON.stringify(events).includes('hidden'), false);
  assert.equal(events.at(-1)?.kind, 'http-end');
  assert.ok(events.every(event => event.context.requestId === 'trace-id' && event.context.sessionId === 'session'));
});

test('304 无正文立即终止，诊断上传不录制', async () => {
  const original = new Response(null, { status: 304, headers: { etag: 'v1' } });
  const { fetcher, events } = fixture(original);
  assert.equal((await fetcher('/api/sessions/session/snapshot')).status, 304);
  assert.deepEqual(events.map(event => event.kind), ['http-request', 'http-headers', 'http-end']);
  events.length = 0;
  assert.equal(await fetcher('/api/diagnostics/uploads/record'), original);
  assert.equal(events.length, 0);
});

test('部分正文失败和读取中取消只记录一次终止，并保留失败前文本', async () => {
  let count = 0;
  const broken = fixture(new Response(new ReadableStream({ pull(controller) {
    if (count++ === 0) controller.enqueue(new TextEncoder().encode('{"ok":'));
    else controller.error(new TypeError('network gone'));
  } })));
  await assert.rejects((await broken.fetcher('/api/sessions/session/snapshot')).text(), /network gone/);
  assert.deepEqual(broken.events.map(event => event.kind), ['http-request', 'http-headers', 'http-chunk', 'http-error']);
  assert.equal(broken.events[2].data.text, '{"ok":');
  const cancelled = fixture(new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('first')); } })));
  const controller = new AbortController();
  const response = await cancelled.fetcher('/api/sessions/session/snapshot', { signal: controller.signal });
  const reader = response.body!.getReader();
  await reader.read(); controller.abort(new Error('timeout'));
  await assert.rejects(reader.read(), /aborted/);
  assert.equal(cancelled.events.filter(event => event.kind === 'http-error').length, 1);
  assert.equal(cancelled.events.at(-1)?.data.name, 'AbortError');
});

test('真实快照加载入口使用自定义 Fetch，录制不会再次读取或改变快照应用', async () => {
  resetHttpSessionSnapshotCache();
  const { fetcher, events } = fixture(new Response(JSON.stringify({ ok: true, snapshot: {
    sessionId: 'session', loadRequestId: 'load-new', authoritative: true, messages: [{ role: 'assistant', content: '原文' }] } })));
  try {
    const applied = await new Promise<Record<string, unknown>>((resolve, reject) => {
      requestHttpSessionSnapshot({ sessionId: 'session', loadRequestId: 'load-new', authToken: 'private',
        fetchJson: fetcher, hasAuthoritativeContent: () => false, sendFocus: () => {}, waitForFocusAck: async () => ({}),
        apply: resolve, fallback: () => reject(new Error('unexpected fallback')), timeoutMs: 1000 });
    });
    assert.deepEqual(applied.messages, [{ role: 'assistant', content: '原文' }]);
    assert.equal(events.filter(event => event.kind === 'http-request').length, 1);
    assert.equal(events.filter(event => event.kind === 'http-end').length, 1);
  } finally { resetHttpSessionSnapshotCache(); }
});

test('生产录制接收器过滤凭据，旧HTTP在认证切换后不得写入新身份', async () => {
  const storage = createRecordingStorage({ name: `http-recording-${crypto.randomUUID()}` });
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', getInitialState: () => ({ sessions: [] }) });
  installSessionRecorder(recorder);
  try {
    await recorder.setOwnerToken('first-secret');
    const recorded = createRecordedFetch(async () => new Response('原文', { headers: { 'set-cookie': 'first-secret' } }));
    await (await recorded('/api/sessions/s/snapshot', { headers: { authorization: 'Bearer first-secret' } })).text();
    assert.ok(!JSON.stringify(await recorder.exportSample()).includes('first-secret'));
    let source: ReadableStreamDefaultController<Uint8Array>;
    const pending = createRecordedFetch(async () => new Response(new ReadableStream({ start(controller) { source = controller; } })));
    const response = await pending('/api/sessions/old/snapshot');
    const consuming = response.text();
    await recorder.setOwnerToken('second-secret');
    recorder.record('action', { type: 'new-owner' });
    source!.enqueue(new TextEncoder().encode('old-text')); source!.close();
    assert.equal(await consuming, 'old-text');
    const sample = await recorder.exportSample();
    assert.deepEqual(sample.events.map(event => event.kind), ['action']);
  } finally { installSessionRecorder(null); await recorder.dispose(); await storage.close(); }
});
