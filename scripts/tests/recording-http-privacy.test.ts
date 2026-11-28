import 'fake-indexeddb/auto';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder, installSessionRecorder } from '../../src/diagnostics/session-recorder';
import { createRecordedFetch } from '../../src/diagnostics/recording-http';

/** 真实录制器与 IDB 验证持久化屏障，不以伪 capture 绕过安全边界。 */
async function fixture(run: (recorder: ReturnType<typeof createSessionRecorder>, storage: ReturnType<typeof createRecordingStorage>, tick: (at: number) => void) => Promise<void>, limits: { maxEventBytes?: number } = {}) {
  let now = 0; const storage = createRecordingStorage({ name: `http-privacy-${crypto.randomUUID()}`, now: () => now });
  const recorder = createSessionRecorder({ storage, sourceId: 'privacy-page', getInitialState: () => ({ ready: true }), now: () => now, ...limits });
  installSessionRecorder(recorder);
  try { await recorder.setOwnerToken('owner-token'); await run(recorder, storage, at => { now = at; }); }
  finally { installSessionRecorder(null); await recorder.dispose(); await storage.close(); }
}

test('未过滤 HTTP 不落盘，安全提交后保持原 chunk 时序及中间 WS 事件', async () => fixture(async (recorder, storage, tick) => {
  let source: ReadableStreamDefaultController<Uint8Array>;
  const fetcher = createRecordedFetch(async () => new Response(new ReadableStream({ start(controller) { source = controller; } })));
  const response = await fetcher('/api/sessions/s/snapshot'), reader = response.body.getReader();
  tick(10); source.enqueue(new TextEncoder().encode('{"token":"TOKEN_SENTINEL","snapshot":{"messages":[{"content":"原文",'));
  const first = await reader.read(); assert.ok(new TextDecoder().decode(first.value).includes('TOKEN_SENTINEL'));
  tick(20); recorder.record('ws-receive', { type: 'text_delta', text: '中间事件' });
  tick(30); source.enqueue(new TextEncoder().encode('"attachments":[{"data":"BASE64_SENTINEL","mimeType":"image/png"}]}]}}'));
  await reader.read(); await recorder.flush();
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('owner-token'))).toString('hex');
  assert.deepEqual(await storage.list(digest), []);
  let exported = false; const pending = recorder.exportSample().then(sample => { exported = true; return sample; });
  await new Promise(resolve => setTimeout(resolve, 5)); assert.equal(exported, false);
  tick(40); source.close(); await reader.read();
  const sample = await pending, encoded = JSON.stringify(sample);
  assert.ok(!encoded.includes('TOKEN_SENTINEL') && !encoded.includes('BASE64_SENTINEL'));
  const chunks = sample.events.filter(event => event.kind === 'http-chunk');
  assert.deepEqual(chunks.map(event => event.at), [10, 30]);
  assert.deepEqual(sample.events.map(event => event.kind), ['http-request', 'http-headers', 'http-chunk', 'ws-receive', 'http-chunk', 'http-end']);
  assert.ok(sample.incomplete.includes('binary-excluded'));
}));

test('正常部分超时可完整回放，未闭合秘密值取消后不保留原文', async () => {
  for (const prefix of ['{"ok":', '{"to\\u006ben":"TOKEN_SENTINEL']) await fixture(async recorder => {
    let source: ReadableStreamDefaultController<Uint8Array>;
    const controller = new AbortController();
    const fetcher = createRecordedFetch(async () => new Response(new ReadableStream({ start(value) { source = value; } })));
    const response = await fetcher('/api/sessions/s/snapshot', { signal: controller.signal }), reader = response.body.getReader();
    source.enqueue(new TextEncoder().encode(prefix)); await reader.read(); controller.abort();
    await assert.rejects(reader.read(), /aborted/);
    const sample = await recorder.exportSample(); assert.ok(!JSON.stringify(sample).includes('TOKEN_SENTINEL'));
    if (prefix === '{"ok":') { assert.deepEqual(sample.incomplete, []); assert.equal((sample.events.find(event => event.kind === 'http-chunk').data as { text: string }).text, prefix); }
    else assert.ok(sample.incomplete.length);
  });
});

/** 已暂存的正文也必须在本地清空/身份切换时释放，业务读取继续原样完成。 */
for (const change of ['clear', 'owner']) test(`${change}撤销进行中的私有正文，后续 Response 保持原文`, async () => fixture(async recorder => {
  let source: ReadableStreamDefaultController<Uint8Array>;
  const fetcher = createRecordedFetch(async () => new Response(new ReadableStream({ start(value) { source = value; } })));
  const response = await fetcher('/api/sessions/s/snapshot'), reader = response.body.getReader();
  const prefix = '{"token":"TOKEN_SENTINEL'; source.enqueue(new TextEncoder().encode(prefix));
  assert.equal(new TextDecoder().decode((await reader.read()).value), prefix);
  await (change === 'clear' ? recorder.clear() : recorder.setOwnerToken('next-owner'));
  recorder.record('action', { name: 'fresh' });
  const tail = '","text":"业务尾部"}'; source.enqueue(new TextEncoder().encode(tail)); source.close();
  assert.equal(new TextDecoder().decode((await reader.read()).value), tail); await reader.read();
  const sample = await recorder.exportSample(); assert.deepEqual(sample.events.map(event => event.kind), ['action']);
  assert.ok(!JSON.stringify(sample).includes('TOKEN_SENTINEL'));
}));

test('预留失败结算此前全部槽位，停止保存后续正文并保留明确缺口', async () => fixture(async recorder => {
  let source: ReadableStreamDefaultController<Uint8Array>;
  const fetcher = createRecordedFetch(async () => new Response(new ReadableStream({ start(value) { source = value; } })));
  const response = await fetcher('/api/sessions/s/snapshot'), reader = response.body.getReader();
  source.enqueue(new TextEncoder().encode('{"token":"TOKEN_SENTINEL')); await reader.read();
  const tail = 'x'.repeat(2000) + '"}'; source.enqueue(new TextEncoder().encode(tail));
  assert.equal(new TextDecoder().decode((await reader.read()).value), tail);
  source.close(); await reader.read(); const sample = await recorder.exportSample();
  assert.ok(sample.incomplete.includes('event-too-large') && sample.incomplete.includes('http-body-unavailable'));
  assert.ok(!JSON.stringify(sample).includes('TOKEN_SENTINEL')); assert.equal(recorder.getStatus().queuedBytes, 0);
}, { maxEventBytes: 1024 }));

test('预先取消、读取异常、消费者取消与 fetch 拒绝均只终结一次并可导出', async () => {
  for (const mode of ['aborted', 'read-error', 'cancel', 'fetch-error']) await fixture(async recorder => {
    const signal = new AbortController(); if (mode === 'aborted') signal.abort();
    let source: ReadableStreamDefaultController<Uint8Array>;
    const fetcher = createRecordedFetch(async () => {
      if (mode === 'fetch-error') throw new TypeError('offline');
      return new Response(new ReadableStream({ start(value) { source = value; } }));
    });
    if (mode === 'fetch-error') await assert.rejects(fetcher('/api/sessions/s/snapshot'), /offline/);
    else {
      const response = await fetcher('/api/sessions/s/snapshot', { signal: signal.signal }), reader = response.body.getReader();
      if (mode === 'aborted') await assert.rejects(reader.read(), /aborted/);
      else {
        source.enqueue(new TextEncoder().encode('{"token":"TOKEN_SENTINEL')); await reader.read();
        if (mode === 'cancel') await reader.cancel();
        else { source.error(new TypeError('broken')); await assert.rejects(reader.read(), /broken/); }
      }
    }
    const sample = await recorder.exportSample(); assert.equal(sample.events.filter(event => event.kind === 'http-error').length, 1);
    assert.ok(!JSON.stringify(sample).includes('TOKEN_SENTINEL'));
  });
});
