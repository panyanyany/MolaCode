import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeTrafficData, sanitizeTrafficUrl, validateTrafficSample } from '../../src/shared/traffic-recording';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder, installSessionRecorder } from '../../src/diagnostics/session-recorder';
import { recordWsFrame } from '../../src/diagnostics/recording-ws';
import { createRecordedFetch } from '../../src/diagnostics/recording-http';

/** 专用URL字段解析失败必须安全替换；大小写、嵌套及数组不能成为绕过路径。 */
test('共享URL清理在坏字段留下缺口，普通正文与合法URL保持既有语义', () => {
  const content = '{"href":"https://user:普通正文@"} https://user:普通正文@';
  for (const key of ['url', 'href', 'requesturl', 'URL', 'HREF', 'RequestURL']) {
    const raw = { nested: [{ [key]: 'https://user:TOKEN_SENTINEL@' }],
      [key]: ['https://user:ARRAY_SENTINEL@', ['/sessions/a?token=secret&id=3']], content };
    const clean = sanitizeTrafficData(raw), encoded = JSON.stringify(clean.value);
    assert.ok(!encoded.includes('SENTINEL'));
    assert.ok(clean.incomplete.includes('unsafe-url'));
    assert.equal((clean.value as { content: string }).content, content);
    assert.ok(encoded.includes('/sessions/a?id=3'));
  }
  assert.deepEqual(sanitizeTrafficData({ url: '/sessions/a?mode=full#tail', href: '../sessions/a',
    requestUrl: 'https://name:secret@example.test/a?access_token=secret&id=3', content }), {
    value: { url: '/sessions/a?mode=full#tail', href: 'https://recording.invalid/sessions/a',
      requestUrl: 'https://example.test/a?id=3', content }, incomplete: [],
  });
  const safe = sanitizeTrafficUrl('https://user:TOKEN_SENTINEL@');
  assert.ok(!safe.includes('TOKEN_SENTINEL')); assert.equal(sanitizeTrafficUrl(safe), safe);
});

/** 外部未清理的样本不能靠自行宣称完整绕过同一格式校验。 */
test('初态或WS中含无法安全解析的专用URL时，外部样本校验拒绝', () => {
  for (const part of ['initial', 'ws']) {
    const sample = { version: 1, sourceId: 'external', startedAt: 1000, incomplete: [],
      initialState: part === 'initial' ? { href: 'https://user:TOKEN_SENTINEL@' } : { ready: true },
      events: [{ seq: 1, at: 0, kind: 'ws-receive', data: { type: 'text_delta', text: '原文',
        ...(part === 'ws' ? { url: 'https://user:WS_SENTINEL@' } : {}) } }],
    };
    assert.throws(() => validateTrafficSample(sample), /unsanitized|unsupported/);
    assert.throws(() => validateTrafficSample(sample, { requireComplete: false }), /unsanitized|unsupported/);
  }
});

/** 真正初态、WS接收边界和HTTP请求/响应共用清理器，再经IDB导出验证。 */
test('真实录制初态与WS坏URL不泄漏，HTTP请求及JSON响应也遵守同一缺口语义', async () => {
  const content = '{"url":"https://user:用户消息原文@"}';
  const storage = createRecordingStorage({ name: crypto.randomUUID() });
  const recorder = createSessionRecorder({ storage, sourceId: 'url-privacy',
    getInitialState: () => ({ href: 'https://user:TOKEN_SENTINEL@', content }) });
  installSessionRecorder(recorder);
  try {
    await recorder.setOwnerToken('owner');
    assert.equal(recordWsFrame('receive', { type: 'text_delta', sessionId: 's', text: content,
      url: 'https://user:WS_SENTINEL@' }), true);
    const initialAndWs = await recorder.exportSample();
    assert.ok(!JSON.stringify(initialAndWs).includes('SENTINEL'), `初态与WS仍泄漏，incomplete=${JSON.stringify(initialAndWs.incomplete)}`);
    assert.ok(initialAndWs.incomplete.includes('unsafe-url'));
    const fetcher = createRecordedFetch(async () => new Response(JSON.stringify({
      nested: [{ RequestURL: 'https://user:HTTP_RESPONSE_SENTINEL@' }], content,
    }), { headers: { 'content-type': 'application/json' } }));
    const body = JSON.stringify({ nested: [{ HREF: 'https://user:HTTP_REQUEST_SENTINEL@' }], content });
    const response = await fetcher('/api/sessions/s/snapshot?access_token=QUERY_SENTINEL', { method: 'POST', body });
    assert.ok((await response.text()).includes('HTTP_RESPONSE_SENTINEL'), '业务响应仍为原文');
    const sample = await recorder.exportSample(), encoded = JSON.stringify(sample);
    assert.ok(!encoded.includes('SENTINEL'));
    assert.ok(sample.incomplete.includes('unsafe-url'));
    assert.equal((sample.initialState as { content: string }).content, content);
    assert.equal((sample.events.find(event => event.kind === 'ws-receive')?.data as { text: string }).text, content);
    const http = JSON.parse(sample.events.filter(event => event.kind === 'http-chunk').map(event => (event.data as { text: string }).text).join(''));
    assert.equal(http.content, content);
    assert.throws(() => validateTrafficSample(sample), /incomplete/);
    assert.equal(validateTrafficSample(sample, { requireComplete: false }).sourceId, 'url-privacy');
    const owner = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('owner'))).toString('hex');
    const rows = await storage.list(owner), persisted = await storage.readMany(owner, rows.map(row => row.id));
    assert.ok(!JSON.stringify(persisted).includes('SENTINEL'));
    assert.ok(persisted.some(part => part.incomplete.includes('unsafe-url')));
  } finally { installSessionRecorder(null); await recorder.dispose(); await storage.close(); }
});
