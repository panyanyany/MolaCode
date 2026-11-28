import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ROOT_DIR } from '../dev-process';

/** 启动隔离验收服务；项目使用 CJS，异步初始化放在具名入口内。 */
async function main(): Promise<void> {
  // 测试资源只在临时目录及独立端口提供，不向生产 public 写入验收页面。
  const directory = await mkdtemp(path.join(tmpdir(), 'interaction-browser-'));
  try {
    await Promise.all(['steering', 'sidebar'].map(name => build({
      entryPoints: [path.join(ROOT_DIR, `scripts/browser/${name}-entry.ts`)], bundle: true,
      outfile: path.join(directory, `${name}.js`),
    })));
    const index = await readFile(path.join(ROOT_DIR, 'public/index.html'), 'utf8');
    // 保留生产 DOM 与样式，只替换应用入口，避免连接真实服务或启动 Agent。
    const markup = index.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    // 与生产 index.html 使用相同版本的 marked；下载失败直接终止，不替换解析器。
    execFileSync('curl', ['--fail', '--silent', '--show-error', '--location', '--max-time', '30',
      'https://cdnjs.cloudflare.com/ajax/libs/marked/12.0.1/marked.min.js', '-o', path.join(directory, 'marked.js')]);
    execFileSync('curl', ['--fail', '--silent', '--show-error', '--location', '--max-time', '30',
      'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js', '-o', path.join(directory, 'highlight.js')]);
    const server = createServer(async (request, response) => {
      try {
        const url = (request.url || '/').split('?')[0];
        if (url === '/sidebar' || url === '/steering') {
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          const entry = url.slice(1);
          response.end(markup.replace('</body>', `<script src="/marked.js"></script><script src="/highlight.js"></script><script src="/${entry}.js"></script></body>`));
          return;
        }
        const temporary = /^\/(steering|sidebar|marked|highlight)\.js$/.test(url);
        const asset = /^\/((?:style|msg-meta-bar|tw)\.css|styles\/[\w-]+\.css|vendor\/mermaid-[\d.]+\.min\.js)$/.test(url);
        if (!temporary && !asset) { response.writeHead(404).end(); return; }
        response.setHeader('Content-Type', url.endsWith('.css') ? 'text/css' : 'text/javascript');
        response.end(await readFile(path.join(temporary ? directory : path.join(ROOT_DIR, 'public'), url)));
      } catch (error) {
        console.error('[interaction-fixture]', error);
        response.writeHead(500).end('Fixture resource failed');
      }
    });
    // 仅允许本机验收；关闭后清理临时 bundle。
    server.listen(8124, '127.0.0.1', () => console.log('Interaction fixture: http://127.0.0.1:8124'));
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
      server.close(() => { void rm(directory, { recursive: true, force: true }).then(() => process.exit()); });
    });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
