import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, copyFile, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ROOT_DIR } from '../dev-process';
import { setupFileHttpRoutes } from '../../srv/http-file-routes';

/** 真实文件 API 与生产 DOM/样式的隔离验收站；所有可写数据都在唯一临时目录。 */
async function main() {
  const directory = await mkdtemp(path.join(tmpdir(), 'files-maintenance-browser-'));
  try {
    const one = path.join(directory, 'one'); const two = path.join(directory, 'two');
    await mkdir(path.join(one, 'real'), { recursive: true }); await mkdir(two);
    await writeFile(path.join(one, 'real/note.ts'), 'const value = 1;\n');
    await symlink(path.join(one, 'real'), path.join(one, 'alias'));
    await copyFile(path.join(ROOT_DIR, 'scripts/browser/fixtures/files-preview.mp4'), path.join(one, 'clip.mp4'));
    await copyFile(path.join(one, 'clip.mp4'), path.join(one, 'large-video.mp4'));
    const largeVideo = await open(path.join(one, 'large-video.mp4'), 'r+');
    await largeVideo.truncate(16 * 1024 * 1024); await largeVideo.close();
    await writeFile(path.join(one, 'large.txt'), 'x'.repeat(2 * 1024 * 1024 + 1));
    // 评审增量覆盖定位目录、切项目和已有 POSIX 特殊名称，数据仍只在临时目录。
    await mkdir(path.join(one, 'review-target/sub'), { recursive: true });
    await writeFile(path.join(one, 'review-target/sub/child.ts'), 'const child = 1;\n');
    await symlink(path.join(one, 'review-target'), path.join(one, 'review-link'));
    await mkdir(path.join(one, 'odd\\folder'));
    await writeFile(path.join(one, 'odd\\folder/old\\name.ts'), 'const odd = 1;\n');
    const projects = [{ id: 'one', path: one }, { id: 'two', path: two }];
    await build({ entryPoints: [path.join(ROOT_DIR, 'scripts/browser/files-maintenance-entry.ts')], bundle: true, outfile: path.join(directory, 'fixture.js') });
    await build({ entryPoints: [path.join(ROOT_DIR, 'src/ui/files/editor-entry.ts')], bundle: true, format: 'iife', globalName: 'WebcodingFileEditor', outfile: path.join(directory, 'file-editor.js') });
    const index = (await readFile(path.join(ROOT_DIR, 'public/index.html'), 'utf8')).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    const files = setupFileHttpRoutes({ hasActiveToken: token => token === 'files-maintenance-test', getProjects: () => projects,
      writeHeadWithSecurity: (res, status, headers) => res.writeHead(status, headers), plog: (level, event, data) => console.error(level, event, data) });
    let mediaOpened = 0, mediaClosed = 0;
    const server = createServer((request, response) => {
      const url = new URL(request.url || '/', 'http://local');
      // 慢媒体传输只用于验证浏览器真实断开；正常媒体仍走生产 Range 实现。
      if (url.pathname === '/fixture-media-evidence') {
        response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ opened: mediaOpened, closed: mediaClosed })); return;
      }
      if (url.pathname === '/api/files/content/video' && url.searchParams.get('slow') === '1') {
        mediaOpened++;
        response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 16777216 });
        response.write(Buffer.from('000000186674797069736f6d00000000', 'hex'));
        response.once('close', () => { mediaClosed++; }); return;
      }
      if (files.handleFileHttpRequest(request, response, url)) return;
      void (async () => {
        if (url.pathname === '/') {
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end(index.replace('</body>', '<script src="/fixture.js"></script></body>')); return;
        }
        if (url.pathname === '/fixture-config') {
          response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ projects })); return;
        }
        const temporary = url.pathname === '/fixture.js' || url.pathname === '/vendor/file-editor.js';
        const asset = /^\/((?:style|msg-meta-bar|tw)\.css|styles\/[\w-]+\.css)$/.test(url.pathname);
        if (!temporary && !asset) { response.writeHead(404).end(); return; }
        response.setHeader('Content-Type', url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript');
        response.end(await readFile(temporary ? path.join(directory, path.basename(url.pathname)) : path.join(ROOT_DIR, 'public', url.pathname)));
      })().catch(error => { console.error(error); response.writeHead(500).end('fixture failed'); });
    });
    server.listen(8135, '127.0.0.1', () => console.log('Files maintenance fixture: http://127.0.0.1:8135'));
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
      server.closeAllConnections();
      server.close(() => { void rm(directory, { recursive: true, force: true }).then(() => process.exit()); });
    });
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
