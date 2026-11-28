import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { runSessionDiagnostics } from '../session-diagnostics';

test('诊断 CLI 真实入口从环境认证并私有保存样本，拒绝参数/URL/重定向泄漏', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'diagnostic-cli-'));
  const token = 'never-print-this-token';
  const observed: string[] = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    observed.push(req.url!);
    if (req.url === '/api/diagnostics/targets?sessionId=redirect') { res.writeHead(302, { location: '/stolen' }); res.end(); return; }
    if (req.url?.includes('/artifacts/')) { res.end('{"version":1}'); return; }
    let body = ''; for await (const chunk of req) body += chunk;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.method === 'POST' ? { ok: true, result: JSON.parse(body) } : { ok: true, targets: [] }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const env = { ...process.env, WEBCODING_DIAGNOSTICS_TOKEN: token, WEBCODING_DIAGNOSTICS_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  try {
    assert.deepEqual(JSON.parse(await runSessionDiagnostics(['targets', '--session', 'session'], env)), { ok: true, targets: [] });
    const called = JSON.parse(await runSessionDiagnostics(['call', 'recording.getStatus', '--target', 'phone', '--params', '{}'], env));
    assert.deepEqual(called.result, { method: 'recording.getStatus', targetId: 'phone', params: {} });
    const output = join(directory, 'sample.json');
    await runSessionDiagnostics(['get', 'a'.repeat(32), '--output', output], env);
    assert.equal(await readFile(output, 'utf8'), '{"version":1}');
    assert.equal((await stat(output)).mode & 0o777, 0o600);
    await assert.rejects(runSessionDiagnostics(['targets', '--token', token], env), /invalid arguments/);
    await assert.rejects(runSessionDiagnostics(['targets'], { ...env, WEBCODING_DIAGNOSTICS_URL: 'http://remote.example' }), /invalid origin/);
    await assert.rejects(runSessionDiagnostics(['targets'], { ...env, WEBCODING_DIAGNOSTICS_URL: 'https://user:password@example.com' }), /invalid origin/);
    await assert.rejects(runSessionDiagnostics(['targets', '--session', 'redirect'], env), /network_failed/);
    assert.equal(observed.includes('/stolen'), false);
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/session-diagnostics.ts', 'targets'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0); assert.deepEqual(JSON.parse(stdout), { ok: true, targets: [] });
    assert.equal(stdout.includes(token) || stderr.includes(token), false);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});

test('诊断CLI真实进程透传明确失败码并失败退出，不输出API内部文本', async t => {
  const token = 'terminal-token-never-print', internal = 'private-stack-token-and-request';
  let terminal = { status: 503, code: 'target_disconnected' };
  let observed: { url?: string; authorization?: string; body: string } | undefined;
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    observed = { url: req.url, authorization: req.headers.authorization, body };
    res.writeHead(terminal.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: { code: terminal.code, message: internal, stack: token } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const env = { ...process.env, WEBCODING_DIAGNOSTICS_TOKEN: token,
    WEBCODING_DIAGNOSTICS_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  try {
    for (const [status, code] of [[503, 'target_disconnected'], [404, 'target_unavailable'], [502, 'transport_failed'],
      [503, 'diagnostic_unavailable'], [500, 'diagnostic_failed'], [500, 'unsafe: private detail']] as const) {
      await t.test(`${status} ${code}`, async () => {
        terminal = { status, code };
        // 使用正式可执行入口，不能只调用函数后自行格式化错误。
        const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/session-diagnostics.ts',
          'call', 'recording.getStatus', '--target', 'phone'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
        const [exit] = await once(child, 'close');
        assert.equal(observed?.url, '/api/diagnostics/call'); assert.equal(observed?.authorization, `Bearer ${token}`);
        assert.deepEqual(JSON.parse(observed!.body), { method: 'recording.getStatus', targetId: 'phone', params: {} });
        assert.equal(exit, 1); assert.equal(stdout, '');
        assert.equal(stderr, `HTTP ${status}: ${code.startsWith('unsafe:') ? 'diagnostic_failed' : code}\n`);
        assert.equal(stderr.includes(token) || stderr.includes(internal), false);
      });
    }
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
