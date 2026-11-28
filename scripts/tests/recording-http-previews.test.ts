import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder, installSessionRecorder } from '../../src/diagnostics/session-recorder';
import { requestSessionPreviewsOverHttp } from '../../src/session/http-session-previews';

test('批量预览真实入口捕获HTTP正文及错误响应收尾，不保留认证字段', async () => {
  const storage = createRecordingStorage({ name: `preview-capture-${crypto.randomUUID()}` });
  const recorder = createSessionRecorder({ storage, sourceId: 'preview-page', getInitialState: () => ({ sessions: [] }) });
  installSessionRecorder(recorder);
  try {
    await recorder.setOwnerToken('private-token');
    const applied: unknown[] = [];
    await requestSessionPreviewsOverHttp({ ids: ['session-a'], authToken: 'private-token',
      fetchJson: async () => new Response(JSON.stringify({ ok: true, previews: [{ sessionId: 'session-a', messages: [{ content: '预览原文' }] }], missing: [], failures: [] })),
      apply: message => { applied.push(message); }, fallback: () => assert.fail('unexpected fallback') });
    await requestSessionPreviewsOverHttp({ ids: ['session-b'], authToken: 'private-token',
      fetchJson: async () => new Response('bad request', { status: 400 }),
      apply: () => assert.fail('unexpected apply'), fallback: () => assert.fail('unexpected fallback') });
    const sample = await recorder.exportSample();
    assert.equal(applied.length, 1);
    assert.equal(sample.events.filter(event => event.kind === 'http-request').length, 2);
    assert.equal(sample.events.filter(event => ['http-end', 'http-error'].includes(event.kind)).length, 2);
    assert.equal(JSON.stringify(sample).includes('private-token'), false);
    assert.equal(sample.incomplete.includes('pending-http-request'), false);
    assert.ok(sample.events.some(event => event.kind === 'http-chunk' && JSON.stringify(event.data).includes('预览原文')));
  } finally { installSessionRecorder(null); await recorder.dispose(); await storage.close(); }
});
