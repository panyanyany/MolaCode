import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ROOT_DIR } from '../dev-process';

/** 使用生产 HTML 和样式的本机验收页；HTTP 与 socket 都不访问生产数据。 */
async function main(): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), 'session-loading-browser-'));
  try {
    // 可选只读重放用户报告会话；默认合成等量工具正文，任何模式都不连接生产 socket。
    const source = process.env.SESSION_CACHE_REPLAY_PATH
      ? JSON.parse(await readFile(process.env.SESSION_CACHE_REPLAY_PATH, 'utf8')) : null;
    const largeMessages = source ? source.messages.slice(-12) : Array.from({ length: 12 }, (_, index) => ({
      role: 'assistant', content: `fixture-${index}`, toolCalls: [{ id: `tool-${index}`, output: 'x'.repeat(1_700_000) }],
    }));
    let revision = 1;
    await build({ entryPoints: [path.join(ROOT_DIR, 'scripts/browser/session-loading-entry.ts')], bundle: true,
      globalName: 'SessionLoadingSmoke', outfile: path.join(directory, 'app.js') });
    const index = (await readFile(path.join(ROOT_DIR, 'public/index.html'), 'utf8'))
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<link[^>]+href="https:[^>]+>/g, '')
      .replace('</body>', '<script src="/app.js"></script></body>');
    const server = createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost');
      try {
        if (url.pathname === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(index); return; }
        if (url.pathname === '/fixture/update') { revision++; res.end('ok'); return; }
        if (url.pathname.startsWith('/api/sessions/')) {
          if (req.headers.authorization !== 'Bearer fixture-token') { res.writeHead(401).end(); return; }
          const sessionId = url.pathname.split('/')[3];
          if (sessionId === 'large' || sessionId === 'small') {
            const etag = `"${sessionId}-v${revision}"`;
            if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }).end(); return; }
            res.writeHead(200, { 'Content-Type': 'application/json', ETag: etag });
            res.end(JSON.stringify({ ok: true, snapshot: { sessionId, loadRequestId: url.searchParams.get('loadRequestId'),
              agent: 'codex', authoritative: true, updated: `v${revision}`, isRunning: false,
              historyPending: sessionId === 'large', historyBuffered: sessionId === 'large' ? 12 : 1,
              historyTotal: sessionId === 'large' ? (source?.messages.length || 121) : 1,
              messages: sessionId === 'large' ? largeMessages : [{ role: 'assistant', content: `small-v${revision}` }] } }));
            return;
          }
          const status = Number(sessionId);
          if ([304, 400, 404].includes(status)) { res.writeHead(status).end(); return; }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (sessionId === 'invalid') { res.end('{broken'); return; }
          const body = JSON.stringify({ ok: true, snapshot: { sessionId, loadRequestId: url.searchParams.get('loadRequestId'),
            agent: 'codex', authoritative: true, isRunning: false, historyPending: false,
            messages: [{ role: 'assistant', content: 'fixture complete body' }], historyTotal: 1, historyBuffered: 1 } });
          if (sessionId === 'timeout') {
            res.write(body.slice(0, 10));
            const timer = setTimeout(() => res.end(body.slice(10)), 6000);
            res.once('close', () => clearTimeout(timer));
          } else res.end(body);
          return;
        }
        const asset = /^\/((?:style|msg-meta-bar|tw)\.css|styles\/[\w-]+\.css)$/.test(url.pathname);
        if (url.pathname !== '/app.js' && !asset) { res.writeHead(404).end(); return; }
        res.setHeader('Content-Type', asset ? 'text/css' : 'text/javascript');
        res.end(await readFile(path.join(asset ? path.join(ROOT_DIR, 'public') : directory, url.pathname)));
      } catch (error) { console.error('[session-loading-fixture]', error); res.writeHead(500).end(); }
    });
    server.listen(8126, '127.0.0.1', () => console.log('Session loading fixture: http://127.0.0.1:8126'));
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
      server.close(() => { void rm(directory, { recursive: true, force: true }).then(() => process.exit()); });
      server.closeAllConnections();
    });
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
