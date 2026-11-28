import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  attachmentMetaPath,
  loadAttachmentMeta,
  isAttachmentAvailable,
  resolveAttachmentStoragePath,
} from '../../srv/attachment-store';

// 构造临时附件：meta.path 支持相对/绝对两种格式，data 文件可选存在。
function makeFixture(metaPathValue: string, options: { dataExists?: boolean; expiresAt?: string | null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-store-'));
  const attachmentsDir = path.join(root, 'sessions-ts', '_attachments');
  fs.mkdirSync(attachmentsDir, { recursive: true });
  const id = 'abc-123';
  const filePath = path.isAbsolute(metaPathValue) ? metaPathValue : path.join(root, metaPathValue);
  if (options.dataExists !== false) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'x');
  }
  const meta = {
    id,
    filename: 'a.jpg',
    mime: 'image/jpeg',
    path: metaPathValue,
    expiresAt: options.expiresAt === undefined ? null : options.expiresAt,
  };
  fs.mkdirSync(attachmentsDir, { recursive: true });
  fs.writeFileSync(attachmentMetaPath(attachmentsDir, id), JSON.stringify(meta));
  return { root, attachmentsDir, id };
}

test('相对 meta.path 按 rootDir 归一为绝对路径，绝对路径原样保留', () => {
  const relative = makeFixture('sessions-ts/_attachments/a.jpg');
  assert.equal(
    resolveAttachmentStoragePath(relative.root, loadAttachmentMeta(relative.attachmentsDir, relative.id)),
    path.join(relative.root, 'sessions-ts/_attachments/a.jpg'),
  );

  const absolute = makeFixture(path.join(os.tmpdir(), 'abs-attach.jpg'));
  assert.equal(
    resolveAttachmentStoragePath(absolute.root, loadAttachmentMeta(absolute.attachmentsDir, absolute.id)),
    path.join(os.tmpdir(), 'abs-attach.jpg'),
  );
});

test('可用性：文件存在且在有效期内为可用', () => {
  const { root, attachmentsDir, id } = makeFixture('sessions-ts/_attachments/a.jpg', {
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal(isAttachmentAvailable(root, loadAttachmentMeta(attachmentsDir, id)), true);
});

test('可用性：文件缺失或已过期为不可用', () => {
  const missing = makeFixture('sessions-ts/_attachments/missing.jpg', { dataExists: false });
  assert.equal(isAttachmentAvailable(missing.root, loadAttachmentMeta(missing.attachmentsDir, missing.id)), false);

  const expired = makeFixture('sessions-ts/_attachments/a.jpg', {
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  assert.equal(isAttachmentAvailable(expired.root, loadAttachmentMeta(expired.attachmentsDir, expired.id)), false);
});

test('无 meta.path 时归一结果为 null 且判定不可用', () => {
  assert.equal(resolveAttachmentStoragePath('/tmp', {}), null);
  assert.equal(resolveAttachmentStoragePath('/tmp', null), null);
  assert.equal(isAttachmentAvailable('/tmp', null), false);
});
