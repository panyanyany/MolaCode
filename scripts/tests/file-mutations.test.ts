import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, symlink, link, lstat, rm, chmod, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileDocument } from '../../srv/file-read';
import { FileError } from '../../srv/file-paths';
import { saveFile, createFileEntry, renameFileEntry, deleteFileEntry } from '../../srv/file-mutations';

/** 修改测试全部使用真实临时盘，避免对现有项目产生副作用。 */
async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'webcoding-mutation-'));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}
const conflict = (e: FileError) => e.status === 409;

test('手动保存真实写盘，保持权限和链接身份；并发同版本只允许一次成功', () => fixture(async (root) => {
  const file = join(root, 'a.txt'); await writeFile(file, 'original'); await chmod(file, 0o640);
  const alias = join(root, 'alias'); await symlink(file, alias);
  const hard = join(root, 'hard'); await link(file, hard);
  const original = await readFileDocument(alias);
  const results = await Promise.allSettled([saveFile(alias, 'new', original.version!), saveFile(file, 'other', original.version!)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = results.find((r) => r.status === 'rejected');
  assert.equal(rejected?.status === 'rejected' && rejected.reason.status, 409);
  assert.equal(await readFile(file, 'utf8'), 'new'); assert.equal(await readFile(hard, 'utf8'), 'new');
  assert.equal((await lstat(alias)).isSymbolicLink(), true);
  assert.equal((await stat(file)).mode & 0o777, 0o640);
}));

test('外部修改、删除重建、二进制和超限保存均拒绝，不伪造保存成功', () => fixture(async (root) => {
  const file = join(root, 'a'); await writeFile(file, 'first');
  const first = await readFileDocument(file); await writeFile(file, 'external');
  await assert.rejects(saveFile(file, 'draft', first.version!), conflict);
  assert.equal(await readFile(file, 'utf8'), 'external');
  const second = await readFileDocument(file); await rm(file); await writeFile(file, 'external');
  await assert.rejects(saveFile(file, 'draft', second.version!), conflict);
  await rm(file); await assert.rejects(saveFile(file, 'draft', second.version!), conflict);
  await assert.rejects(stat(file));
  await writeFile(file, Buffer.from([0, 1])); await assert.rejects(saveFile(file, 'draft', 'version'), conflict);
  await assert.rejects(saveFile(file, 'x'.repeat(2 * 1024 * 1024 + 1), 'version'), (e: FileError) => e.status === 413);
}));

test('新建文件和目录拒绝重名与路径型名称，重命名不覆盖目标且不能移入自身', () => fixture(async (root) => {
  assert.equal((await createFileEntry(root, 'a', 'file')).kind, 'file');
  assert.equal((await createFileEntry(root, 'dir', 'directory')).isDirectory, true);
  await assert.rejects(createFileEntry(root, 'a', 'file'), conflict);
  await assert.rejects(createFileEntry(root, '../outside', 'file'), (e: FileError) => e.status === 400);
  const source = join(root, 'a'); const target = join(root, 'b'); await writeFile(source, 'keep');
  await writeFile(target, 'target'); await assert.rejects(renameFileEntry(source, target), conflict);
  assert.equal(await readFile(target, 'utf8'), 'target');
  await rm(target); await renameFileEntry(source, target);
  assert.equal(await readFile(target, 'utf8'), 'keep'); await assert.rejects(stat(source));
  const dir = join(root, 'dir'); await assert.rejects(renameFileEntry(dir, join(dir, 'nested')), (e: FileError) => e.status === 400);
}));

test('删除符号链接只删自身，允许非空目录；禁止根目录和所选项目根', () => fixture(async (root) => {
  const dir = join(root, 'dir'); await mkdir(dir); await writeFile(join(dir, 'keep'), 'yes');
  const alias = join(root, 'alias'); await symlink(dir, alias);
  await deleteFileEntry(alias, root); assert.equal(await readFile(join(dir, 'keep'), 'utf8'), 'yes');
  await assert.rejects(deleteFileEntry(root, root), (e: FileError) => e.status === 400);
  await assert.rejects(deleteFileEntry('/', root), (e: FileError) => e.status === 400);
  await deleteFileEntry(dir, root); await assert.rejects(stat(dir));
}));
