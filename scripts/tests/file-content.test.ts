import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { Readable, Writable } from 'node:stream';
import { appendFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { streamFileContent } from '../../srv/file-content';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, open, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupFileHttpRoutes } from '../../srv/http-file-routes';
import { fileByteRange } from '../../srv/file-content';
import { videoMime } from '../../srv/file-signatures';
import { readFileDocument, readFileMetadata } from '../../srv/file-read';
import { MAX_FILE_TEXT_BYTES } from '../../src/shared/files';

const mp4Header = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');

/** 使用稀疏大文件验证元数据与流式 Range，不分配整份视频到测试或产品内存。 */
async function fixture(run: (base: string, root: string, revoke: () => void) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'file-content-test-'));
  await writeFile(join(root, '视频.mp4'), mp4Header);
  const handle = await open(join(root, '视频.mp4'), 'r+');
  await handle.truncate(128 * 1024 * 1024); await handle.close();
  await writeFile(join(root, 'large.txt'), 'a'.repeat(MAX_FILE_TEXT_BYTES + 1));
  await writeFile(join(root, 'fake.mp4'), '<html>not video</html>');
  await writeFile(join(root, 'empty'), ''); await mkdir(join(root, 'directory'));
  let active = true;
  const errors: unknown[] = [];
  const routes = setupFileHttpRoutes({ hasActiveToken: token => active && token === 'test-token',
    getProjects: () => [{ id: 'p', path: root }], writeHeadWithSecurity: (res, status, headers) => res.writeHead(status, headers),
    plog: (...args) => errors.push(args) });
  const server = createServer((req, res) => {
    if (!routes.handleFileHttpRequest(req, res, new URL(req.url!, 'http://local'))) res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as { port: number }).port}`, root, () => { active = false; });
    assert.equal(errors.length, 0, '正常请求、取消和4xx不应记录服务器ERROR');
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}
const location = (path: string) => `?${new URLSearchParams({ projectId: 'p', path })}`;

test('大视频识别不受文本/图片限额影响，大文本仍禁止编辑', () => fixture(async (_base, root) => {
  const metadata = await readFileMetadata(join(root, '视频.mp4'));
  const file = await readFileDocument(join(root, '视频.mp4'));
  assert.equal(metadata.kind, 'video'); assert.equal(file.kind, 'video'); assert.equal(file.readonly, true);
  assert.equal(file.size, 128 * 1024 * 1024); assert.equal(file.content, undefined);
  assert.equal((await readFileDocument(join(root, 'large.txt'))).kind, 'unsupported');
  assert.equal((await readFileDocument(join(root, 'fake.mp4'))).kind, 'text');
}));

test('视频Range支持单段、后缀和开放范围，拒绝非法/多段/越界范围', () => {
  assert.deepEqual(fileByteRange('bytes=2-5', 10), { start: 2, end: 5 });
  assert.deepEqual(fileByteRange('bytes=5-', 10), { start: 5, end: 9 });
  assert.deepEqual(fileByteRange('bytes=-3', 10), { start: 7, end: 9 });
  for (const range of ['bytes=10-', 'bytes=6-2', 'bytes=-0', 'bytes=0-1,4-5', 'x', 'bytes=-']) {
    assert.throws(() => fileByteRange(range, 10), /范围/);
  }
  assert.equal(videoMime(Buffer.from('<html>video.mp4')), undefined);
  assert.equal(videoMime(Buffer.from('000000186674797061766966', 'hex')), undefined, 'AVIF不是视频');
});

test('真实HTTP按Range流式读取大视频，HEAD不读正文，错误范围返回416', () => fixture(async (base) => {
  const url = `${base}/api/files/content/video${location('视频.mp4')}`;
  const headers = { Authorization: 'Bearer test-token', Range: 'bytes=0-23' };
  const response = await fetch(url, { headers });
  assert.equal(response.status, 206); assert.equal(response.headers.get('content-type'), 'video/mp4');
  assert.equal(response.headers.get('content-range'), 'bytes 0-23/134217728');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), mp4Header);
  const head = await fetch(url, { method: 'HEAD', headers: { Authorization: 'Bearer test-token' } });
  assert.equal(head.headers.get('content-length'), '134217728'); assert.equal((await head.text()).length, 0);
  const invalid = await fetch(url, { headers: { ...headers, Range: 'bytes=134217728-' } });
  assert.equal(invalid.status, 416); assert.equal(invalid.headers.get('content-range'), 'bytes */134217728');
  assert.equal((await fetch(`${base}/api/files/content/video${location('fake.mp4')}`, { headers })).status, 415);
}));

test('内容Cookie限定只读路由，不接受URL token；登录失效后Range也被拒绝', () => fixture(async (base, _root, revoke) => {
  const url = `${base}/api/files/content/download${location('视频.mp4')}`;
  assert.equal((await fetch(`${url}&token=test-token`)).status, 401);
  const prepared = await fetch(`${base}/api/files/access${location('视频.mp4')}`, {
    method: 'POST', headers: { Authorization: 'Bearer test-token' }, body: JSON.stringify({ projectId: 'p', path: '视频.mp4' }) });
  assert.equal(prepared.status, 200);
  const setCookie = prepared.headers.get('set-cookie')!;
  assert.match(setCookie, /HttpOnly/); assert.match(setCookie, /SameSite=Strict/); assert.match(setCookie, /Path=\/api\/files\/content\//);
  const cookie = setCookie.split(';')[0];
  const headers = { Cookie: cookie, Range: 'bytes=0-23' };
  const download = await fetch(url, { headers });
  assert.equal(download.status, 206); await download.arrayBuffer();
  assert.match(download.headers.get('content-disposition')!, /attachment;.*filename\*=UTF-8''%E8%A7%86%E9%A2%91.mp4/);
  assert.equal(download.headers.get('cache-control'), 'no-store');
  assert.equal((await fetch(`${base}/api/files/read${location('视频.mp4')}`, { headers })).status, 401);
  assert.equal((await fetch(url, { headers: { ...headers, Authorization: 'Bearer wrong' } })).status, 401);
  const cleared = await fetch(`${base}/api/files/access`, { method: 'DELETE' });
  assert.equal(cleared.status, 200); assert.match(cleared.headers.get('set-cookie')!, /Max-Age=0/);
  revoke(); assert.equal((await fetch(url, { headers })).status, 401);
}));

test('超限文本及任意二进制可下载，目录和缺失文件明确失败', () => fixture(async (base) => {
  const headers = { Authorization: 'Bearer test-token' };
  const downloaded = await fetch(`${base}/api/files/content/download${location('large.txt')}`, { headers });
  assert.equal(downloaded.status, 200); assert.equal((await downloaded.text()).length, MAX_FILE_TEXT_BYTES + 1);
  assert.equal((await fetch(`${base}/api/files/content/download${location('directory')}`, { headers })).status, 400);
  assert.equal((await fetch(`${base}/api/files/content/download${location('missing')}`, { headers })).status, 404);
  const empty = await fetch(`${base}/api/files/content/download${location('empty')}`, { headers });
  assert.equal(empty.status, 200); assert.equal(await empty.text(), '');
}));

test('取消大文件下载及时关闭读取，不把用户断开记录为ERROR', () => fixture(async base => {
  const response = await fetch(`${base}/api/files/content/download${location('视频.mp4')}`, {
    headers: { Authorization: 'Bearer test-token' } });
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).done, false);
  await reader.cancel();
  await new Promise<void>(resolve => setImmediate(resolve));
}));


test('普通下载固定初始读取终点，追加内容不超过Content-Length', () => fixture(async (_base, root) => {
  const chunks: Buffer[] = [];
  const target = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  await streamFileContent({ method: 'GET', headers: {} } as IncomingMessage, target as unknown as ServerResponse,
    join(root, 'fake.mp4'), 'download', (_res, _status, headers) => {
      assert.equal(headers?.['Content-Length'], Buffer.byteLength('<html>not video</html>'));
      appendFileSync(join(root, 'fake.mp4'), 'newly appended');
    });
  assert.equal(Buffer.concat(chunks).toString(), '<html>not video</html>');
}));

test('真实HTTP读取EIO即使销毁响应也记录原堆栈，仅记录一次', async () => {
  const root = await mkdtemp(join(tmpdir(), 'file-content-eio-'));
  const path = join(root, 'file'); await writeFile(path, 'content');
  const handle = await open(path, 'r'); const prototype = Object.getPrototypeOf(handle); await handle.close();
  const fault = Object.assign(new Error('simulated disk read failure'), { code: 'EIO' });
  let logged!: (data: Record<string, unknown>) => void;
  const received = new Promise<Record<string, unknown>>(resolve => { logged = resolve; });
  let count = 0;
  const routes = setupFileHttpRoutes({ hasActiveToken: () => true, getProjects: () => [],
    writeHeadWithSecurity: (res, status, headers) => res.writeHead(status, headers),
    plog: (_level, _event, data) => { count++; logged(data); } });
  const server = createServer((req, res) => routes.handleFileHttpRequest(req, res, new URL(req.url || '/', 'http://local')));
  const stub = mock.method(prototype, 'createReadStream', () => new Readable({ read() { this.destroy(fault); } }));
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    await assert.rejects(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/files/content/download${location(path)}`, { headers: { Authorization: 'Bearer test' } });
      await response.arrayBuffer();
    });
    const data = await Promise.race([received, new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('未记录EIO')), 1000); timer.unref();
    })]);
    assert.match(JSON.stringify(data), /EIO/); assert.match(JSON.stringify(data), /simulated disk read failure/);
    assert.equal(count, 1);
  } finally {
    stub.mock.restore(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
