import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupFileHttpRoutes, MAX_FILE_REQUEST_BYTES, type FileHttpDependencies } from '../../srv/http-file-routes';
import { MAX_FILE_TEXT_BYTES } from '../../src/shared/files';

/** 使用真实 HTTP 与真实目录，验证认证入口而非绕过路由调用文件服务。 */
async function fixture(run: (call: (action: string, options?: Record<string, any>) => Promise<Response>, root: string) => Promise<void>, overrides: Partial<FileHttpDependencies> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'webcoding-http-files-'));
  const project = join(root, 'project'); await mkdir(project); await writeFile(join(project, 'hello.txt'), 'hello');
  const routes = setupFileHttpRoutes({
    hasActiveToken: (token) => token === 'test-token', getProjects: () => [{ id: 'project', path: project }],
    writeHeadWithSecurity: (res, status, headers) => res.writeHead(status, { 'X-Test-Security': 'yes', ...headers }),
    plog: () => {},
    ...overrides,
  });
  const server = createServer((req, res) => {
    if (!routes.handleFileHttpRequest(req, res, new URL(req.url!, 'http://local'))) { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const call = (action: string, options: Record<string, any> = {}) => {
    const { query = {}, body, auth = true, ...init } = options;
    return fetch(`http://127.0.0.1:${port}/api/files/${action}?${new URLSearchParams({ projectId: 'project', path: 'hello.txt', ...query })}`, {
      ...(body !== undefined ? { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
      ...init, headers: { ...(auth ? { Authorization: 'Bearer test-token' } : {}), 'Content-Type': 'application/json' },
    });
  };
  try { await run(call, root); } finally {
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

test('所有文件入口要求认证，明确错误并复用 no-store 和安全响应头', () => fixture(async (call) => {
  for (const action of ['read', 'stat', 'list', 'search', 'image', 'save', 'create', 'rename', 'delete']) {
    assert.equal((await call(action, { auth: false })).status, 401);
  }
  const response = await call('read'); assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-test-security'), 'yes');
  assert.equal((await response.json()).file.content, 'hello');
  assert.equal((await call('unknown')).status, 404);
  assert.equal((await call('read', { method: 'PUT' })).status, 405);
  assert.equal((await call('read', { query: { projectId: '', path: 'hello.txt' } })).status, 400);
  assert.equal((await call('read', { query: { path: 'missing' } })).status, 404);
  assert.equal((await call('save', { body: 'null' })).status, 400);
  assert.equal((await call('save', { body: '{' })).status, 400);
  assert.equal((await call('save', { body: 'x'.repeat(MAX_FILE_REQUEST_BYTES + 1) })).status, 413);
}));

test('列表隐藏开关、跨项目绝对路径、查找和图片真实读取', () => fixture(async (call, root) => {
  const project = join(root, 'project'); await writeFile(join(project, '.hidden'), 'hidden');
  const outside = join(root, 'outside'); await writeFile(outside, 'external');
  assert.equal((await (await call('read', { query: { projectId: '', path: outside } })).json()).file.content, 'external');
  const metadata = (await (await call('stat')).json()).file;
  assert.equal(metadata.kind, 'file'); assert.equal('content' in metadata, false); assert.equal('version' in metadata, false);
  const listing = await (await call('list', { query: { path: '.' } })).json();
  assert.equal(listing.listing.entries.some((e: any) => e.name === '.hidden'), false);
  const visible = await (await call('list', { query: { path: '.', hidden: '1' } })).json();
  assert.equal(visible.listing.entries.some((e: any) => e.name === '.hidden'), true);
  const found = await (await call('search', { query: { path: '.', q: 'hidden', hidden: '1' } })).json();
  assert.equal(found.entries[0].name, '.hidden');
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex'); await writeFile(join(project, 'image.png'), png);
  const image = await call('image', { query: { path: 'image.png' } });
  assert.equal(image.headers.get('content-type'), 'image/png'); assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  assert.equal((await call('image')).status, 415);
}));

test('未知服务故障仅在 HTTP 边界记录一次完整原因，预期错误不记 ERROR', async () => {
  const logs: Array<{ level: string; event: string; data: Record<string, unknown> }> = [];
  const original = Object.assign(new Error('simulated disk failure'), { code: 'EIO' });
  await fixture(async (call) => {
    assert.equal((await call('read', { auth: false })).status, 401);
    assert.equal(logs.length, 0);
    const response = await call('read'); assert.equal(response.status, 500);
    assert.equal((await response.json()).message, '文件操作失败');
    assert.equal(logs.length, 1); assert.equal(logs[0].level, 'ERROR');
    assert.match(JSON.stringify(logs[0].data), /simulated disk failure/);
    assert.match(JSON.stringify(logs[0].data), /EIO/);
    assert.equal(JSON.stringify(logs).includes('test-token'), false);
  }, { getProjects: () => { throw original; }, plog: (level, event, data) => logs.push({ level, event, data }) });
});

test('认证写入、冲突、新建、重命名和删除均通过入口实际作用磁盘', () => fixture(async (call, root) => {
  const version = (await (await call('read')).json()).file.version;
  const identity = { projectId: 'project', path: 'hello.txt' };
  const saved = await call('save', { body: { ...identity, version, content: 'saved' } });
  assert.equal(saved.status, 200); assert.equal(await readFile(join(root, 'project', 'hello.txt'), 'utf8'), 'saved');
  assert.equal((await call('save', { body: { ...identity, version, content: 'old' } })).status, 409);
  assert.equal((await call('create', { body: { ...identity, path: '.', name: 'new', kind: 'file' } })).status, 200);
  assert.equal((await call('rename', { body: { ...identity, path: 'new', targetPath: 'renamed' } })).status, 200);
  assert.equal((await call('delete', { body: { ...identity, path: 'renamed' } })).status, 200);
  await assert.rejects(readFile(join(root, 'project', 'renamed')));
  assert.equal((await call('delete', { body: { ...identity, path: '.' } })).status, 400);
  assert.equal((await call('delete', { body: { ...identity, path: root } })).status, 400);
  assert.equal(await readFile(join(root, 'project', 'hello.txt'), 'utf8'), 'saved');
}));

test('有效 2 MiB UTF-8 正文即使 JSON 转义膨胀六倍仍可保存', () => fixture(async (call, root) => {
  const version = (await (await call('read')).json()).file.version;
  const content = '\u0001'.repeat(MAX_FILE_TEXT_BYTES);
  const response = await call('save', { body: { projectId: 'project', path: 'hello.txt', content, version } });
  assert.equal(response.status, 200);
  assert.equal(await readFile(join(root, 'project', 'hello.txt'), 'utf8'), content);
}));

test('图片接口支持 ?variant=thumb 返回内存缓存 WebP 缩略图、损坏图返回 415 且修改原图自动失效', () => fixture(async (call, root) => {
  const { readdir, stat } = await import('node:fs/promises');
  const sharp = (await import('sharp')).default;
  const { clearMemoryThumbnailCache, getOrCreateMemoryThumbnail } = await import('../../srv/image-thumbnails');
  clearMemoryThumbnailCache();

  const pngBuf = await sharp({
    create: { width: 1200, height: 800, channels: 3, background: { r: 24, g: 120, b: 90 } },
  }).png().toBuffer();
  await writeFile(join(root, 'project', 'demo.png'), pngBuf);

  const thumb = await call('image', { query: { projectId: 'project', path: 'demo.png', variant: 'thumb' } });
  assert.equal(thumb.status, 200);
  assert.equal(thumb.headers.get('content-type'), 'image/webp');
  assert.equal(thumb.headers.get('cache-control'), 'no-store');
  assert.equal(thumb.headers.get('x-content-type-options'), 'nosniff');
  const thumb1Buf = Buffer.from(await thumb.arrayBuffer());
  const thumbMeta = await sharp(thumb1Buf).metadata();
  assert.equal(thumbMeta.format, 'webp');
  assert.equal(thumbMeta.width, 640);
  assert.ok((thumbMeta.height || 0) <= 480);

  const filesAfter = await readdir(join(root, 'project'));
  assert.equal(filesAfter.some((name) => name.includes('.thumb.webp')), false, '工作区不得生成旁路缩略图文件');

  // 覆写原图内容后，文件身份 (size/mtime) 变化，缩略图必须失效重算
  const pngBuf2 = await sharp({
    create: { width: 900, height: 900, channels: 3, background: { r: 220, g: 60, b: 40 } },
  }).png().toBuffer();
  await writeFile(join(root, 'project', 'demo.png'), pngBuf2);
  const thumb2 = await call('image', { query: { projectId: 'project', path: 'demo.png', variant: 'thumb' } });
  assert.equal(thumb2.status, 200);
  const thumb2Meta = await sharp(Buffer.from(await thumb2.arrayBuffer())).metadata();
  assert.equal(thumb2Meta.width, 640);
  assert.equal(thumb2Meta.height, 640);

  // 魔数合法但内容截断损坏的 PNG 必须返回 415 而不是 500
  await writeFile(join(root, 'project', 'corrupt.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
  const corruptLogs: Array<{ level: string }> = [];
  await fixture(async (loggedCall, loggedRoot) => {
    await writeFile(join(loggedRoot, 'project', 'corrupt.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    const corruptRes = await loggedCall('image', { query: { projectId: 'project', path: 'corrupt.png', variant: 'thumb' } });
    assert.equal(corruptRes.status, 415);
    assert.equal(corruptLogs.length, 0, '4xx 不可解码图片不得记录 500 ERROR 日志');
  }, { plog: (level) => corruptLogs.push({ level }) });

  const invalidVariant = await call('image', { query: { projectId: 'project', path: 'demo.png', variant: 'huge' } });
  assert.equal(invalidVariant.status, 400);

  const nonImage = await call('image', { query: { projectId: 'project', path: 'hello.txt', variant: 'thumb' } });
  assert.equal(nonImage.status, 415);

  // 验证内存缩略图缓存的 single-flight 去重、不同 maxEdge 隔离与 LRU 淘汰
  clearMemoryThumbnailCache();
  let loads = 0;
  const slowLoad = async () => {
    loads += 1;
    await new Promise((r) => setTimeout(r, 15));
    return pngBuf;
  };
  const [a, b] = await Promise.all([
    getOrCreateMemoryThumbnail('same-key', slowLoad, 320, { maxEntries: 2 }),
    getOrCreateMemoryThumbnail('same-key', slowLoad, 320, { maxEntries: 2 }),
  ]);
  assert.equal(loads, 1, '同键并发请求应复用 single-flight');
  assert.equal((await sharp(a.data).metadata()).width, 320);
  assert.equal(a.data.length, b.data.length);

  // 同 key 不同 maxEdge 不得串缓存
  const bigger = await getOrCreateMemoryThumbnail('same-key', async () => { loads += 1; return pngBuf; }, 640, { maxEntries: 2 });
  assert.equal((await sharp(bigger.data).metadata()).width, 640);
  assert.equal(loads, 2);

  // 写入第 3 条触发 maxEntries=2 的 LRU 淘汰（最早的 320 被淘汰，再查需重算）
  await getOrCreateMemoryThumbnail('third-key', async () => { loads += 1; return pngBuf; }, 320, { maxEntries: 2 });
  assert.equal(loads, 3);
  await getOrCreateMemoryThumbnail('same-key', async () => { loads += 1; return pngBuf; }, 320, { maxEntries: 2 });
  assert.equal(loads, 4, '被 LRU 淘汰后的条目应重新编码');
  assert.ok((await stat(join(root, 'project', 'demo.png'))).size > 0);
}));
