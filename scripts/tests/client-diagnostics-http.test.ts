import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import { createClientDiagnosticsHttp } from '../../srv/client-diagnostics-http';
import { createClientDiagnosticsBroker } from '../../srv/client-diagnostics-broker';
import { createDiagnosticArtifactStore } from '../../srv/diagnostic-artifact-store';

test('真实诊断 HTTP 认证、单目标调用、绑定上传、受控取回及私有错误', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'diagnostic-http-'));
  const socket = { wsId: 'phone', isAuthenticated: true, authToken: 'target-secret' };
  let received: Record<string, unknown> | undefined;
  const active = (token: string) => ['caller-secret', 'target-secret'].includes(token);
  const broker = createClientDiagnosticsBroker({ hasActiveToken: active, send: (_, message) => { received = message; } });
  const store = createDiagnosticArtifactStore({ directory });
  broker.register(socket, { pageId: 'phone-page', sessionId: 'session' });
  const api = createClientDiagnosticsHttp({ broker, store, hasActiveToken: active,
    writeHeadWithSecurity: (res, code, headers) => res.writeHead(code, { ...headers, 'X-Test-Security': 'yes' }) });
  const server = createServer((req, res) => { if (!api.handle(req, res, new URL(req.url!, 'http://local'))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { authorization: 'Bearer caller-secret', 'content-type': 'application/json' };
  try {
    assert.equal((await fetch(`${base}/api/diagnostics/targets`)).status, 401);
    const listed = await fetch(`${base}/api/diagnostics/targets?sessionId=session`, { headers });
    assert.equal(listed.headers.get('cache-control'), 'no-store');
    assert.equal(listed.headers.get('x-test-security'), 'yes');
    assert.equal((await listed.json()).targets[0].targetId, 'phone');
    const pending = fetch(`${base}/api/diagnostics/call`, { method: 'POST', headers,
      body: JSON.stringify({ method: 'recording.export', requestId: 'export-1' }) });
    for (let i = 0; i < 100 && !received; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(received?.type, 'diagnostic_call');
    const sample = JSON.stringify({ version: 1, sourceId: 'phone-page', startedAt: 1,
      initialState: { sessionId: 'session' }, events: [], incomplete: ['partial'] });
    assert.equal((await fetch(`${base}/api/diagnostics/uploads/export-1`, { method: 'PUT', headers, body: sample })).status, 401);
    const uploaded = await fetch(`${base}/api/diagnostics/uploads/export-1`, { method: 'PUT',
      headers: { ...headers, authorization: 'Bearer target-secret' }, body: sample });
    assert.equal(uploaded.status, 200);
    const artifact = (await uploaded.json()).artifact;
    assert.deepEqual((await (await pending).json()).result, artifact);
    const read = await fetch(`${base}/api/diagnostics/artifacts/${artifact.id}`, { headers });
    assert.equal(await read.text(), sample);
    assert.equal((await fetch(`${base}/api/diagnostics/artifacts/${artifact.id}`, { headers: { authorization: 'Bearer target-secret' } })).status, 404);
    for (const body of ['{"method":"eval"}', '{"method":"recording.getStatus","token":"never-echo"}', 'x'.repeat(65537)]) {
      const rejected = await fetch(`${base}/api/diagnostics/call`, { method: 'POST', headers, body });
      assert.equal(rejected.status, body.length > 65536 ? 413 : 400);
      assert.equal((await rejected.text()).includes('never-echo'), false);
    }
    assert.equal((await fetch(`${base}/api/diagnostics/unknown`, { headers })).status, 404);
    assert.equal((await fetch(`${base}/api/diagnostics/targets`, { method: 'PUT', headers })).status, 405);
  } finally { broker.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});

test('真实HTTP调用保留目标断线/不可用/传输失败/服务关闭终态，未知内部错误仍为500', async t => {
  for (const [mode, status, code] of [
    ['disconnect', 503, 'target_disconnected'], ['unavailable', 404, 'target_unavailable'],
    ['send', 502, 'transport_failed'], ['dispose', 503, 'diagnostic_unavailable'], ['internal', 500, 'diagnostic_failed'],
    ['misleading', 500, 'diagnostic_failed'],
  ] as const) await t.test(mode, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'diagnostic-terminal-'));
    let wire: WebSocket;
    const target = { wsId: 'page', isAuthenticated: true, authToken: 'target-private' };
    const active = (token: string) => ['caller-private', 'target-private'].includes(token);
    const broker = createClientDiagnosticsBroker({ hasActiveToken: active, send: (_, message) => {
      if (message.type === 'diagnostic_call' && mode === 'send') throw new Error('never-echo-send-private');
      if (message.type === 'diagnostic_call' && mode === 'dispose') { broker.dispose(); return; }
      wire.send(JSON.stringify(message));
    } });
    const reports: { error: unknown; stage: string }[] = [];
    const api = createClientDiagnosticsHttp({ broker, store: createDiagnosticArtifactStore({ directory }),
      report: (context, error) => reports.push({ error, stage: context.stage }),
      hasActiveToken: token => { if (mode === 'internal' || mode === 'misleading') throw new Error(mode === 'internal' ? 'never-echo-internal-private' : 'unexpected invalid timeout internal'); return active(token); },
      writeHeadWithSecurity: (res, value, headers) => res.writeHead(value, headers) });
    const server = createServer((req, res) => { api.handle(req, res, new URL(req.url!, 'http://local')); });
    const sockets = new WebSocketServer({ server });
    sockets.on('connection', socket => { wire = socket;
      if (mode !== 'unavailable') broker.register(target, { pageId: 'page' });
      socket.once('close', () => broker.disconnect(target));
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const base = `127.0.0.1:${(server.address() as { port: number }).port}`;
    const client = new WebSocket(`ws://${base}`); await once(client, 'open');
    // 目标确实收到了调用后关闭真实WS，由关闭事件取消正在等待的HTTP调用。
    if (mode === 'disconnect') client.once('message', () => client.close());
    try {
      const response = await fetch(`http://${base}/api/diagnostics/call`, { method: 'POST',
        headers: { authorization: 'Bearer caller-private', 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'recording.getStatus' }) });
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), { ok: false, error: { code } });
      if (mode === 'internal' || mode === 'misleading') {
        assert.equal(reports.length, 1);
        assert.equal(reports[0].stage, 'authorization');
        assert.ok(reports[0].error instanceof Error);
      }
    } finally { broker.dispose(); client.terminate(); for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>(resolve => sockets.close(() => resolve()));
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true }); }
  });
});
