import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClientDiagnosticsRuntime } from '../../srv/client-diagnostics-runtime';
import { setupWsDispatch } from '../../srv/ws-dispatch';

test('运行装配经真实分发器与 HTTP 隔离诊断消息、版本错误、断线及身份失效', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'diagnostic-runtime-'));
  const active = new Set(['caller', 'target']);
  const frames: Record<string, unknown>[] = [];
  const socket = { wsId: 'phone', isAuthenticated: true, authToken: 'target' };
  let domainCalls = 0;
  const runtime = createClientDiagnosticsRuntime({ directory, hasActiveToken: token => active.has(token),
    wsSend: (_, frame) => { frames.push(frame); }, writeHeadWithSecurity: (res, status, headers) => res.writeHead(status, headers) });
  const dispatch = setupWsDispatch({ ...runtime, wsSend: () => {}, handleMessage: () => { domainCalls++; } });
  const server = createServer((req, res) => { if (!runtime.handleHttpRequest(req, res, new URL(req.url!, 'http://local'))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { authorization: 'Bearer caller', 'content-type': 'application/json' };
  const targets = async () => (await (await fetch(`${base}/api/diagnostics/targets`, { headers })).json()).targets;
  try {
    dispatch(socket, { type: 'diagnostic_register', version: 2, target: { pageId: 'page' } });
    assert.equal(frames.at(-1)?.type, 'diagnostic_error'); assert.deepEqual(await targets(), []);
    dispatch(socket, { type: 'diagnostic_register', version: 1, target: { pageId: 'page', token: 'not-allowed' } });
    assert.equal(frames.at(-1)?.code, 'invalid_registration');
    dispatch(socket, { type: 'diagnostic_register', version: 1, target: { pageId: 'page' } });
    assert.deepEqual(frames.at(-1), { type: 'diagnostic_registered', version: 1, targetId: 'phone' });
    assert.equal((await targets())[0].targetId, 'phone');
    const pending = fetch(`${base}/api/diagnostics/call`, { method: 'POST', headers,
      body: JSON.stringify({ method: 'recording.getStatus', requestId: 'status' }) });
    for (let index = 0; index < 100 && !frames.some(frame => frame.type === 'diagnostic_call'); index++) await new Promise(resolve => setTimeout(resolve, 5));
    dispatch(socket, { type: 'diagnostic_result', version: 1, requestId: 'status', ok: true, result: { bytes: 5 } });
    assert.deepEqual((await (await pending).json()).result, { bytes: 5 });
    dispatch.dispose(socket);
    assert.deepEqual(await targets(), []);
    const reconnected = { ...socket, wsId: 'phone-reconnected' };
    dispatch(reconnected, { type: 'diagnostic_register', version: 1, target: { pageId: 'page' } });
    assert.equal((await targets())[0].targetId, 'phone-reconnected');
    active.delete('target'); runtime.refreshAuthorization();
    assert.deepEqual(await targets(), []);
    assert.equal(domainCalls, 0);
    runtime.dispose();
    dispatch(reconnected, { type: 'diagnostic_register', version: 1, target: { pageId: 'page' } });
    assert.equal(frames.at(-1)?.type, 'diagnostic_error');
    const serverSource = await readFile('server.ts', 'utf8');
    assert.ok(serverSource.includes("path.join(CONFIG_DIR, 'diagnostic-artifacts')"));
    assert.ok(serverSource.indexOf('diagnosticsRuntime.handleHttpRequest(req, res, url)') < serverSource.indexOf('handleHttpRequest(req, res);'));
    assert.match(serverSource, /diagnosticsRuntime\.handleDiagnosticDisconnect\(ws\);\s*const authStartedAt/);
  } finally { runtime.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});
