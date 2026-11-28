import { build } from 'esbuild';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { ROOT_DIR } from '../dev-process';
import { createGeneratedImageStore } from '../../srv/generated-images';
import { setupGeneratedImageHttpRoutes } from '../../srv/http-generated-image-routes';

/** 隔离图片验收；可选会话身份只读原图，默认使用临时目录中的一像素 PNG。 */
async function main(): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), 'generated-images-browser-'));
  try {
    const sessionId = process.env.GENERATED_IMAGE_SMOKE_SESSION || 'session';
    if (!/^[\w-]{1,128}$/.test(sessionId)) throw new Error('Invalid fixture session');
    const actual = process.env.GENERATED_IMAGE_SMOKE_SESSION
      ? JSON.parse(await readFile(path.join(ROOT_DIR, 'sessions-ts', `${sessionId}.json`), 'utf8')) : undefined;
    const toolId = actual?.messages.flatMap(message => message.toolCalls || []).findLast(tool => tool.kind === 'imageGeneration')?.id || 'image';
    const session = actual || { messages: [{ toolCalls: [{ id: toolId, kind: 'imageGeneration' }] }] };
    const store = createGeneratedImageStore({ sessionsDir: directory, codexHome: process.env.CODEX_HOME || path.join(homedir(), '.codex'),
      loadSession: id => id === sessionId ? session : null });
    if (!actual) store.save(sessionId, toolId, 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=');
    await build({ entryPoints: [path.join(ROOT_DIR, 'scripts/browser/generated-images-entry.ts')], bundle: true,
      globalName: 'GeneratedImageSmoke', outfile: path.join(directory, 'app.js') });
    execFileSync('curl', ['--fail', '--silent', '--show-error', '--location', '--max-time', '30',
      'https://cdnjs.cloudflare.com/ajax/libs/marked/12.0.1/marked.min.js', '-o', path.join(directory, 'marked.js')]);
    const api = setupGeneratedImageHttpRoutes({ hasActiveToken: token => token === 'fixture-token', read: store.read,
      writeHeadWithSecurity: (res, code, headers) => res.writeHead(code, headers), plog: console.error });
    const server = createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost');
      if (api.handle(req, res, url)) return;
      try {
        if (url.pathname === '/') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><script src="/marked.js"></script>
<div id="messages" style="width:100%;height:95vh;overflow:auto"><div id="streaming-msg" class="msg assistant"><div class="msg-bubble"></div></div></div>
<script src="/app.js"></script><script>window.imageFixture=${JSON.stringify({ sessionId, toolId })};GeneratedImageSmoke.history(imageFixture.sessionId,imageFixture.toolId);</script>`);
          return;
        }
        const temporary = /^\/(app|marked)\.js$/.test(url.pathname);
        if (!temporary && !/^\/(style\.css|styles\/[\w-]+\.css)$/.test(url.pathname)) { res.writeHead(404).end(); return; }
        res.setHeader('Content-Type', url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript');
        res.end(await readFile(path.join(temporary ? directory : path.join(ROOT_DIR, 'public'), url.pathname)));
      } catch (error) { console.error(error); res.writeHead(500).end('Fixture failed'); }
    });
    server.listen(8125, '127.0.0.1', () => console.log('Generated image fixture: http://127.0.0.1:8125'));
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
      server.close(() => { void rm(directory, { recursive: true, force: true }).then(() => process.exit()); });
      server.closeAllConnections();
    });
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
