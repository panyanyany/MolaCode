import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupHttpHandlers } from '../../srv/http-handlers';
import { IMAGE_HTTP_CACHE_CONTROL } from '../../srv/image-thumbnails';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

test('GET /api/attachments/:id 支持鉴权、缩略图、304、7天过期 410 与 DELETE 连带清理缩略图', async () => {
  const root = await mkdtemp(join(tmpdir(), 'attachment-route-test-'));
  const attachmentsDir = join(root, '_attachments');
  await mkdir(attachmentsDir, { recursive: true });
  const publicRoot = join(root, 'public');
  const { handleHttpRequest } = setupHttpHandlers({
    port: 0,
    configDir: root,
    sessionsDir: root,
    logsDir: root,
    attachmentsDir,
    rootDir: root,
    attachmentTtlMs: 7 * 24 * 60 * 60 * 1000,
    maxAttachmentSize: 10 * 1024 * 1024,
    imageMimeTypes: new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    hasActiveToken: (token: string) => token === 'valid-token',
    publicRoot,
    contentTypes: {},
    writeHeadWithSecurity: (res: any, code: number, headers: Record<string, unknown>) => res.writeHead(code, headers),
  });

  const server = createServer((req, res) => handleHttpRequest(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. 上传附件
    const upload = await fetch(`${base}/api/attachments`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-token',
        'Content-Type': 'image/png',
        'X-Filename': 'demo.png',
      },
      body: png,
    });
    assert.equal(upload.status, 200);
    const { attachment } = await upload.json() as { attachment: { id: string } };
    assert.ok(attachment.id);

    // 2. 匿名拒绝且错误响应禁止缓存
    const unauth = await fetch(`${base}/api/attachments/${attachment.id}`);
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get('cache-control'), 'no-store');

    // 3. 原图下载 + ETag + 304 + 到期时间响应头
    const fullRes = await fetch(`${base}/api/attachments/${attachment.id}`, {
      headers: { Authorization: 'Bearer valid-token' },
    });
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.headers.get('content-type'), 'image/png');
    assert.equal(fullRes.headers.get('cache-control'), IMAGE_HTTP_CACHE_CONTROL);
    assert.ok(Number(fullRes.headers.get('x-image-expires-at')) > Date.now());
    const etag = fullRes.headers.get('etag');
    assert.ok(etag);
    assert.deepEqual(Buffer.from(await fullRes.arrayBuffer()), png);

    const cachedRes = await fetch(`${base}/api/attachments/${attachment.id}`, {
      headers: { Authorization: 'Bearer valid-token', 'If-None-Match': etag },
    });
    assert.equal(cachedRes.status, 304);

    // 4. 缩略图返回 WebP 并在磁盘缓存
    const thumbRes = await fetch(`${base}/api/attachments/${attachment.id}?variant=thumb`, {
      headers: { Authorization: 'Bearer valid-token' },
    });
    assert.equal(thumbRes.status, 200);
    assert.equal(thumbRes.headers.get('content-type'), 'image/webp');
    assert.ok((await thumbRes.arrayBuffer()).byteLength > 0);
    assert.ok((await readdir(attachmentsDir)).includes(`${attachment.id}.thumb.webp`));

    // 5. 模拟过期：返回 410 并清理磁盘文件
    const metaPath = join(attachmentsDir, `${attachment.id}.json`);
    const expiredMeta = {
      id: attachment.id,
      kind: 'image',
      filename: 'demo.png',
      mime: 'image/png',
      size: png.length,
      createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      path: join(attachmentsDir, `${attachment.id}.png`),
    };
    await writeFile(metaPath, JSON.stringify(expiredMeta));
    const expiredRes = await fetch(`${base}/api/attachments/${attachment.id}?variant=thumb`, {
      headers: { Authorization: 'Bearer valid-token' },
    });
    assert.equal(expiredRes.status, 410);
    assert.equal(expiredRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await readdir(attachmentsDir), []);

    // 6. 验证 DELETE /api/attachments/:id 连带清理原图、元数据与磁盘缩略图
    const upload2 = await fetch(`${base}/api/attachments`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-token',
        'Content-Type': 'image/png',
        'X-Filename': 'demo2.png',
      },
      body: png,
    });
    assert.equal(upload2.status, 200);
    const { attachment: attachment2 } = await upload2.json() as { attachment: { id: string } };
    assert.equal((await fetch(`${base}/api/attachments/${attachment2.id}?variant=thumb`, {
      headers: { Authorization: 'Bearer valid-token' },
    })).status, 200);
    assert.ok((await readdir(attachmentsDir)).includes(`${attachment2.id}.thumb.webp`));

    const delRes = await fetch(`${base}/api/attachments/${attachment2.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' },
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await readdir(attachmentsDir), []);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
