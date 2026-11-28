import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createGeneratedImageStore } from '../../srv/generated-images';
import { setupGeneratedImageHttpRoutes } from '../../srv/http-generated-image-routes';
import { MAX_FILE_IMAGE_BYTES } from '../../src/shared/files';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

/** 真实文件与 HTTP 贯通，不依赖生产会话、密钥或外部生图请求。 */
async function fixture(run: (store: ReturnType<typeof createGeneratedImageStore>, root: string, session: any) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'generated-image-test-'));
  const session: any = { codexThreadId: 'thread', messages: [{ toolCalls: [{ id: 'image', kind: 'imageGeneration' }] }] };
  const store = createGeneratedImageStore({ sessionsDir: root, codexHome: join(root, 'codex'),
    loadSession: id => id === 'session' ? session : null });
  try { await run(store, root, session); } finally { await rm(root, { recursive: true, force: true }); }
}

test('图片原字节持久保存，短引用可读取，临时文件不残留', () => fixture(async (store, root) => {
  assert.equal(store.save('session', 'image', png.toString('base64')), '/api/generated-images/session/image');
  const image = await store.read('session', 'image');
  assert.equal(image.mime, 'image/png'); assert.deepEqual(image.data, png);
  assert.deepEqual(await readdir(join(root, '_generated-images/session')), ['image']);
}));

test('旧会话的截断结果按原生身份读取 PNG，不改写记录、不扫描 rollout', () => fixture(async (store, root, session) => {
  session.messages[0].toolCalls[0].result = '{"__truncated":true,"preview":"lost base64"}';
  const before = JSON.stringify(session);
  const directory = join(root, 'codex/generated_images/thread'); await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'image.png'), png);
  assert.deepEqual((await store.read('session', 'image')).data, png);
  assert.equal(JSON.stringify(session), before);
  await assert.rejects(store.read('session', 'other-tool'), /不存在/);
  await assert.rejects(store.read('other-session', 'image'), /不存在/);
}));

test('拒绝路径穿越、超限、无效编码及可执行内容', () => fixture(async store => {
  assert.throws(() => store.save('../session', 'image', png.toString('base64')), /身份/);
  await assert.rejects(store.read('session', '../image'), /身份/);
  assert.throws(() => store.save('session', 'image', '!broken!'), /编码/);
  assert.throws(() => store.save('session', 'image', Buffer.from('<svg onload="alert(1)"></svg>').toString('base64')), /栅格/);
  assert.throws(() => store.save('session', 'image', Buffer.alloc(MAX_FILE_IMAGE_BYTES + 1).toString('base64')), /上限/);
}));

test('已有图片读取故障不能被旧 PNG 静默覆盖', () => fixture(async (store, root) => {
  const directory = join(root, '_generated-images/session'); await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'image'), '<html>invalid</html>');
  await assert.rejects(store.read('session', 'image'), /栅格/);
}));

test('图片 HTTP 强制鉴权、校验方法和归属、保留安全响应头', () => fixture(async (store, root) => {
  store.save('session', 'image', png.toString('base64'));
  const routes = setupGeneratedImageHttpRoutes({ hasActiveToken: token => token === 'test', read: store.read,
    writeHeadWithSecurity: (res, code, headers) => res.writeHead(code, { 'X-Test-Security': 'yes', ...headers }), plog() {} });
  const server = createServer((req, res) => {
    if (!routes.handle(req, res, new URL(req.url!, 'http://test'))) res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const call = (path = 'session/image', auth = true, method = 'GET') => fetch(`http://127.0.0.1:${port}/api/generated-images/${path}`, {
    method, headers: auth ? { Authorization: 'Bearer test' } : {},
  });
  try {
    assert.equal((await call(undefined, false)).status, 401);
    assert.equal((await call('other/image')).status, 404);
    assert.equal((await call('session/missing')).status, 404);
    assert.equal((await call('session/%2Fimage')).status, 400);
    assert.equal((await call(undefined, true, 'POST')).status, 405);
    const response = await call(); assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('x-test-security'), 'yes');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(join(root, '_generated-images/session/image')));
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}));
