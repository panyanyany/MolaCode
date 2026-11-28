import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveFilePath, FileError } from '../../srv/file-paths';
import { listFiles, readFileDocument, readFileImage, searchFiles } from '../../srv/file-read';
import { saveFile } from '../../srv/file-mutations';
import { MAX_FILE_TEXT_BYTES, MAX_FILE_IMAGE_BYTES, MAX_FILE_SEARCH_RESULTS, MAX_FILE_LIST_ENTRIES } from '../../src/shared/files';

/** 每个场景使用真实临时目录，结束后清理而不触碰项目文件。 */
async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'webcoding-files-'));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('路径解析要求相对路径项目根，允许项目外绝对路径且不使用 cwd', () => {
  assert.equal(resolveFilePath('/outside/a.txt', '/project'), '/outside/a.txt');
  assert.equal(resolveFilePath('src/a.ts', '/project'), '/project/src/a.ts');
  for (const raw of ['', '\0', 'https://example.com/a']) assert.throws(() => resolveFilePath(raw, '/project'), FileError);
  assert.throws(() => resolveFilePath('a.ts'), /项目/);
  assert.throws(() => resolveFilePath('a.ts', 'relative'), /项目/);
});

test('读取 UTF-8、符号链接、真实身份和外部修改版本', () => fixture(async (root) => {
  const file = join(root, '你好.md');
  await writeFile(file, '你好\n');
  const first = await readFileDocument(file);
  assert.equal(first.kind, 'text'); assert.equal(first.content, '你好\n');
  await symlink(file, join(root, 'alias.md'));
  assert.equal((await readFileDocument(join(root, 'alias.md'))).version, first.version);
  assert.equal((await readFileDocument(join(root, 'alias.md'))).path, file);
  assert.equal((await readFileDocument(`${root}/./alias.md`)).path, file);
  const saved = await saveFile(join(root, 'alias.md'), '经链接保存', first.version!);
  assert.equal(saved.path, file); assert.equal(await readFile(file, 'utf8'), '经链接保存');
  await writeFile(file, '修改后\n');
  assert.notEqual((await readFileDocument(file)).version, first.version);
  assert.equal((await readFileDocument(root)).kind, 'directory');
  await assert.rejects(readFileDocument(join(root, 'missing')), (e: FileError) => e.status === 404);
}));

test('二进制、非法 UTF-8、文本超限和 FIFO 不截断为可编辑文本', () => fixture(async (root) => {
  const cases = [Buffer.from([0, 1, 2]), Buffer.from([0xc3, 0x28]), Buffer.alloc(MAX_FILE_TEXT_BYTES + 1, 65)];
  for (const [i, data] of cases.entries()) {
    const path = join(root, String(i)); await writeFile(path, data);
    const doc = await readFileDocument(path);
    assert.equal(doc.kind, 'unsupported'); assert.equal(doc.content, undefined);
  }
  const fifo = join(root, 'pipe'); execFileSync('mkfifo', [fifo]);
  assert.equal((await readFileDocument(fifo)).kind, 'unsupported');
}));

test('栅格图片按内容验证、限制大小，SVG 不提供图片响应', () => fixture(async (root) => {
  const path = join(root, 'picture.png');
  const bytes = Buffer.from('89504e470d0a1a0a00000000', 'hex'); await writeFile(path, bytes);
  assert.equal((await readFileDocument(path)).kind, 'image');
  await symlink(path, join(root, 'alias.png'));
  assert.equal((await readFileDocument(join(root, 'alias.png'))).path, path);
  const image = await readFileImage(path);
  assert.equal(image.mime, 'image/png'); assert.deepEqual(image.data, bytes);
  const svg = join(root, 'x.svg'); await writeFile(svg, '<svg/>');
  assert.equal((await readFileDocument(svg)).kind, 'text');
  await assert.rejects(readFileImage(svg), (e: FileError) => e.status === 415);
  await writeFile(path, Buffer.alloc(MAX_FILE_IMAGE_BYTES + 1));
  assert.equal((await readFileDocument(path)).kind, 'unsupported');
  await assert.rejects(readFileImage(path), (e: FileError) => e.status === 413);
}));

test('目录隐藏开关、链接元数据；文件名搜索深入未展开目录且不跟随链接', () => fixture(async (root) => {
  await mkdir(join(root, 'nested')); await writeFile(join(root, 'nested', 'needle.ts'), '');
  await writeFile(join(root, '.hidden'), ''); await symlink(root, join(root, 'loop'));
  const list = await listFiles(root, false);
  assert.deepEqual(list.entries.map((e) => e.name), ['loop', 'nested']);
  assert.equal(list.entries[0].kind, 'symlink'); assert.equal(list.entries[0].isDirectory, true);
  assert.equal((await listFiles(root, true)).entries.length, 3);
  assert.deepEqual((await searchFiles(root, 'needle', false)).entries.map((e) => e.path), [join(root, 'nested', 'needle.ts')]);
  assert.equal((await searchFiles(root, 'hidden', false)).entries.length, 0);
  assert.equal((await searchFiles(root, 'hidden', true)).entries.length, 1);
  await assert.rejects(searchFiles(root, 'needle', false, AbortSignal.abort()), (e: FileError) => e.status === 499);
}));

test('权限失败可见，目录和搜索在上限后返回截断而不是假完整结果', () => fixture(async (root) => {
  const locked = join(root, 'locked'); await writeFile(locked, 'secret'); await chmod(locked, 0);
  try { await assert.rejects(readFileDocument(locked), (e: FileError) => e.status === 403); }
  finally { await chmod(locked, 0o600); }
  const many = join(root, 'many'); await mkdir(many);
  await Promise.all(Array.from({ length: MAX_FILE_LIST_ENTRIES + 1 }, (_, i) => writeFile(join(many, `match-${i}`), '')));
  const listing = await listFiles(many);
  assert.equal(listing.truncated, true); assert.equal(listing.entries.length, MAX_FILE_LIST_ENTRIES);
  const search = await searchFiles(many, 'match');
  assert.equal(search.truncated, true); assert.equal(search.entries.length, MAX_FILE_SEARCH_RESULTS);
}));
