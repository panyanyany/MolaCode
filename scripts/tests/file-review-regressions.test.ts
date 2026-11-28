import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FileDocument } from '../../src/shared/files';
import { FileWorkspaceModel } from '../../src/ui/files/model';
import { FileTreeOperations, fileSiblingPath } from '../../src/ui/files/tree-operations';
import { listFiles } from '../../srv/file-read';
import { fileDirectoryPaths, filePathParent, filePathName, replaceFilePathPrefix } from '../../src/shared/file-path-identity';

const one = { projectId: 'one', root: '/one' };
const two = { projectId: 'two', root: '/two' };
const document = (path: string): FileDocument => ({ path, kind: 'text', content: 'disk', version: path, size: 4 });
/** 显式控制网络返回顺序，覆盖请求失效而非依赖计时碰运气。 */
function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const noSave = async (): Promise<FileDocument> => { throw new Error('不应保存'); };

test('REV-001 定位目录从列表响应取得身份，末级链接仍是链接自身', async () => {
  const root = await mkdtemp(join(tmpdir(), 'file-review-'));
  try {
    await mkdir(join(root, 'real/sub'), { recursive: true });
    await writeFile(join(root, 'real/sub/child.ts'), 'disk');
    await symlink(join(root, 'real'), join(root, 'alias'));
    const directory = (await listFiles(join(root, 'alias/sub'))).directory;
    assert.equal(directory.identityPath, join(root, 'real/sub'));
    assert.equal(directory.kind, 'directory');
    const link = (await listFiles(join(root, 'alias'))).directory;
    assert.equal(link.identityPath, join(root, 'alias'));
    assert.equal(link.kind, 'symlink');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('REV-002 等待目录检查时切项目仍查询原项目草稿，取消后不删除', async () => {
  const model = new FileWorkspaceModel({ read: async (_, path) => document(path), save: noSave });
  model.selectProject(one); await model.open('/one/dir/file.ts', 'edit'); model.edit('/one/dir/file.ts', 'draft');
  const listing = deferred<Awaited<ReturnType<typeof listFiles>>>(); let deletes = 0; let guarded = false;
  const operations = new FileTreeOperations({ list: () => listing.promise, delete: async () => {
    deletes++; return { path: '/one/dir', identityPath: '/one/dir' };
  } }, () => true);
  const entry = { path: '/one/dir', identityPath: '/one/dir', name: 'dir', kind: 'directory' as const, isDirectory: true, size: 0 };
  const removing = operations.remove(one, entry, (path, context) => {
    guarded = model.affected(path, context).some(tab => tab.dirty); return !guarded;
  });
  model.selectProject(two);
  listing.resolve({ path: entry.path, directory: entry, entries: [entry], truncated: false });
  assert.equal(await removing, undefined); assert.equal(guarded, true); assert.equal(deletes, 0);
  // 相同项目 ID 的另一根目录不共享草稿。
  assert.equal(model.affected('/one', { projectId: 'one', root: '/different' }).length, 0);
});

test('REV-003 无关删除不丢掉正在打开的文件', async () => {
  const read = deferred<FileDocument>();
  const model = new FileWorkspaceModel({ read: () => read.promise, save: noSave }); model.selectProject(one);
  const opening = model.open('/one/a.ts'); model.deleted('/one/unrelated.ts');
  read.resolve(document('/one/a.ts')); await opening;
  assert.equal(model.current?.activePath, '/one/a.ts');
});

test('REV-003 失效后重新打开发起新请求，旧清理不移除新请求', async () => {
  const first = deferred<FileDocument>(); const next = deferred<FileDocument>(); let reads = 0;
  const model = new FileWorkspaceModel({ read: () => ++reads === 1 ? first.promise : next.promise, save: noSave }); model.selectProject(one);
  const old = model.open('/one/a.ts'); model.deleted('/one/a.ts'); const fresh = model.open('/one/a.ts');
  first.resolve(document('/one/a.ts')); await old;
  const duplicate = model.open('/one/a.ts');
  next.resolve(document('/one/a.ts')); await Promise.all([fresh, duplicate]);
  assert.equal(reads, 2); assert.equal(model.current?.tabs.length, 1); assert.equal(model.current?.activePath, '/one/a.ts');
});

test('REV-003 入口别名的迟到读取不能复活已删除的规范目标', async () => {
  const read = deferred<FileDocument>();
  const model = new FileWorkspaceModel({ read: () => read.promise, save: noSave }); model.selectProject(one);
  const opening = model.open('/one/alias/a.ts'); model.deleted('/one/real/a.ts');
  read.resolve(document('/one/real/a.ts')); await opening;
  assert.equal(model.current?.tabs.length, 0);
});

test('REV-004 连续重命名的旧失败不能覆盖新成功或新错误', async () => {
  for (const latestFails of [false, true]) {
    const middle = deferred<FileDocument>(); const latest = deferred<FileDocument>();
    const model = new FileWorkspaceModel({ read: async (_, path) => path.endsWith('a.ts') ? document(path) : path.endsWith('b.ts') ? middle.promise : latest.promise, save: noSave });
    model.selectProject(one); await model.open('/one/a.ts', 'edit'); model.edit('/one/a.ts', 'draft');
    const first = model.renamed('/one/a.ts', '/one/b.ts'); const second = model.renamed('/one/b.ts', '/one/c.ts');
    if (latestFails) latest.reject(new Error('当前 C 错误')); else latest.resolve(document('/one/c.ts'));
    await second; middle.reject(new Error('旧 B 错误')); await first;
    assert.equal(model.current?.tabs[0].error, latestFails ? '当前 C 错误' : '');
    assert.equal(model.current?.tabs[0].draft, 'draft');
  }
});

test('REV-005 POSIX 名称中的反斜杠不作为重命名分隔符', () => {
  assert.equal(fileSiblingPath('/project/a\\b.ts', 'renamed.ts'), '/project/renamed.ts');
  assert.equal(fileSiblingPath('/project/a\\dir/b.ts', 'renamed.ts'), '/project/a\\dir/renamed.ts');
  assert.equal(fileSiblingPath('C:\\project\\a.ts', 'renamed.ts'), 'C:\\project\\renamed.ts');
  assert.deepEqual(fileDirectoryPaths('/project', '/project/a\\dir/sub'), ['/project', '/project/a\\dir', '/project/a\\dir/sub']);
  assert.deepEqual(fileDirectoryPaths('C:\\project', 'c:/project/dir/sub'), ['C:\\project', 'C:\\project\\dir', 'C:\\project\\dir\\sub']);
  assert.equal(filePathParent('/a\\/b.ts'), '/a\\');
  assert.equal(filePathName('/project/a\\b.ts'), 'a\\b.ts');
  assert.equal(replaceFilePathPrefix('/old/file.ts', '/old', '/new\\'), '/new\\/file.ts');
});
