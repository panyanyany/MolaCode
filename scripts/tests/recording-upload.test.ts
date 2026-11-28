import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { uploadRecording } from '../../src/diagnostics/recording-upload';
import type { TrafficSample } from '../../src/shared/traffic-recording';

test('样本上传真实 HTTP 确认字节与身份，坏确认、失败、重定向及凭据样本均拒绝', async () => {
  const sample: TrafficSample = { version: 1, sourceId: 'page', startedAt: 1,
    initialState: { sessions: [] }, events: [], incomplete: ['partial'] };
  let mode = 'ok', received = 0, leaked = false;
  const server = createServer(async (req, res) => {
    if (req.url === '/redirect-target') { leaked = true; res.end(); return; }
    assert.equal(req.url, '/api/diagnostics/uploads/request');
    assert.equal(req.headers.authorization, 'Bearer fixture-token');
    let body = ''; for await (const chunk of req) body += chunk;
    received++;
    assert.equal(JSON.parse(body).sourceId, 'page');
    if (mode === 'failure') { res.writeHead(500); res.end('private stack'); return; }
    if (mode === 'redirect') { res.writeHead(302, { location: '/redirect-target' }); res.end(); return; }
    if (mode === 'oversize') { res.end('x'.repeat(4097)); return; }
    res.end(JSON.stringify({ ok: true, artifact: { id: 'a'.repeat(32), bytes: Buffer.byteLength(body) + (mode === 'bad' ? 1 : 0), createdAt: 1 } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const options = { requestId: 'request', sample, token: 'fixture-token', signal: new AbortController().signal,
    fetch: (url: RequestInfo | URL, init?: RequestInit) => fetch(`${base}${String(url)}`, init) };
  try {
    assert.equal((await uploadRecording(options)).id, 'a'.repeat(32));
    for (mode of ['failure', 'redirect', 'oversize', 'bad']) await assert.rejects(uploadRecording(options));
    assert.equal(leaked, false);
    const controller = new AbortController(); controller.abort();
    const before = received;
    await assert.rejects(uploadRecording({ ...options, signal: controller.signal }), /cancelled/);
    await assert.rejects(uploadRecording({ ...options, sample: { ...sample, initialState: { token: 'secret' } } }), /unsanitized/);
    assert.equal(received, before);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
