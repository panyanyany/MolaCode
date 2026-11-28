import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClientDiagnosticsRuntime } from '../../srv/client-diagnostics-runtime';

/** 使用生产默认发送适配，不用会直接 throw 的 broker 替身代替真正装配。 */
test('默认诊断发送的关闭/同步/异步失败均立即返回 transport_failed', async t => {
  for (const mode of ['closed', 'sync', 'async'] as const) await t.test(mode, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'diagnostic-transport-'));
    let failing = false, wireRequestId: unknown;
    const cause = new Error('synthetic-private-transport');
    const socket = { wsId: 'page', isAuthenticated: true, authToken: 'target', readyState: 1,
      send(text: string, callback: (error?: Error) => void) {
        const frame = JSON.parse(text);
        if (frame.type === 'diagnostic_call') wireRequestId = frame.requestId;
        if (failing && mode === 'sync') throw cause;
        queueMicrotask(() => callback(failing && mode === 'async' ? cause : undefined));
      } };
    const reports: { code: string; error: unknown; requestId?: string }[] = [];
    const runtime = createClientDiagnosticsRuntime({ directory, hasActiveToken: () => true,
      writeHeadWithSecurity: (res, status, headers) => res.writeHead(status, headers),
      report: (context, error) => reports.push({ code: context.code, error, requestId: context.requestId }) });
    const server = createServer((req, res) => runtime.handleHttpRequest(req, res, new URL(req.url!, 'http://local')));
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      runtime.handleDiagnosticMessage(socket, { type: 'diagnostic_register', version: 1, target: { pageId: 'page' } });
      await new Promise<void>(resolve => setImmediate(resolve));
      failing = true; if (mode === 'closed') socket.readyState = 3;
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/diagnostics/call`, {
        method: 'POST', headers: { authorization: 'Bearer caller', 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'recording.getStatus' }), signal: AbortSignal.timeout(1000) });
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), { ok: false, error: { code: 'transport_failed' } });
      assert.equal(reports.length, 1);
      assert.equal(reports[0].code, 'transport_failed');
      assert.match(reports[0].requestId ?? '', /^[a-f0-9-]{36}$/);
      if (mode !== 'closed') assert.equal(reports[0].requestId, wireRequestId);
      if (mode !== 'closed') assert.equal((reports[0].error as Error).cause, cause);
    } finally {
      runtime.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });
});
