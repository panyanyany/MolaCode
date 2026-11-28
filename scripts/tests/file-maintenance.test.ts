import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, stat, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFileEntry, deleteFileEntry, renameFileEntry } from '../../srv/file-mutations';
import { readFileDocument, listFiles, readFileMetadata, searchFiles } from '../../srv/file-read';
import { FileError, fileOperation } from '../../srv/file-paths';
import { FileWorkspaceModel } from '../../src/ui/files/model';
import { FilesApi } from '../../src/ui/files/api';
import { renderPlaintextFilePaths } from '../../src/ui/files/path-markup';

/** 所有破坏性边界仅在临时盘验证，失败也清理。 */
async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'webcoding-file-maintenance-'));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('根保护拒绝祖先目录和别名祖先，但删除链接自身不删除项目', () => fixture(async (root) => {
  const parent = join(root, 'parent', 'container'); const project = join(parent, 'project');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'keep'), 'keep');
  const alias = join(root, 'alias'); await symlink(join(root, 'parent'), alias);
  for (const path of [parent, join(alias, 'container')]) {
    await assert.rejects(deleteFileEntry(path, project), (error: FileError) => error.status === 400);
    await assert.rejects(renameFileEntry(path, join(root, 'moved'), project), (error: FileError) => error.status === 400);
  }
  await deleteFileEntry(alias, project);
  assert.equal(await readFile(join(project, 'keep'), 'utf8'), 'keep');
}));

test('文件树身份跟随父目录链接，管理操作同步规范标签；链接自身不匹配目标标签', () => fixture(async (root) => {
  const real = join(root, 'real'); await mkdir(real);
  const alias = join(root, 'alias'); await symlink(real, alias);
  await writeFile(join(real, 'a.ts'), 'disk');
  const context = { projectId: 'one', root };
  const model = new FileWorkspaceModel({ read: (_, path) => readFileDocument(path), save: async () => { throw new Error('不应保存'); } });
  model.selectProject(context); await model.open(join(alias, 'a.ts'), 'edit');
  model.edit(join(real, 'a.ts'), 'draft');
  const entry = (await listFiles(alias)).entries[0];
  assert.equal(model.affected(entry.identityPath).length, 1);
  const renamed = await renameFileEntry(entry.path, join(alias, 'b.ts'), root);
  await model.renamed(renamed.identityPath, renamed.newIdentityPath, context);
  assert.equal(model.current.tabs[0].path, join(real, 'b.ts'));
  assert.equal(model.current.tabs[0].draft, 'draft');
  assert.ok(model.current.tabs[0].file.version);
  const linkEntry = (await listFiles(root)).entries.find((item) => item.name === 'alias');
  assert.equal(model.affected(linkEntry.identityPath).length, 0);
  const deleted = await deleteFileEntry(join(alias, 'b.ts'), root);
  model.deleted(deleted.identityPath, context);
  assert.equal(model.current.tabs.length, 0);
}));

test('Windows 后代匹配不吞相邻目录，重命名与删除正确同步草稿', async () => {
  const model = new FileWorkspaceModel({
    read: async (_, path) => ({ path, kind: 'text', size: 4, content: 'disk', version: path }),
    save: async () => { throw new Error('不应保存'); },
  });
  model.selectProject({ projectId: 'win', root: 'C:\\project' });
  await model.open('C:\\project\\dir\\a.ts', 'edit'); await model.open('C:\\project\\directory\\b.ts');
  model.edit('C:\\project\\dir\\a.ts', 'draft');
  assert.equal(model.affected('C:/project/dir/').length, 1);
  await model.renamed('C:\\project\\dir', 'C:\\project\\new');
  assert.equal(model.current.tabs[0].path, 'C:\\project\\new\\a.ts');
  assert.equal(model.current.tabs[0].draft, 'draft');
  model.deleted('C:/project/new'); assert.equal(model.current.tabs.length, 1);
});

test('系统错误映射保留原始 cause、错误码和堆栈', async () => {
  const original = Object.assign(new Error('disk failure detail'), { code: 'ENOSPC' });
  await assert.rejects(fileOperation(async () => { throw original; }), (error: FileError) => {
    assert.equal(error.cause, original); assert.equal(error.code, 'ENOSPC');
    assert.match((error.cause as Error).stack, /disk failure detail/); return error.status === 500;
  });
});

test('服务端拒绝界面也不接受的控制字符名称', () => fixture(async (root) => {
  await writeFile(join(root, 'source'), 'keep');
  for (const name of ['line\nbreak', 'line\rbreak', 'tab\tname', 'escape\u001bname', 'delete\u007fname']) {
    await assert.rejects(createFileEntry(root, name, 'file'), (error: FileError) => error.status === 400);
    await assert.rejects(renameFileEntry(join(root, 'source'), join(root, name), root), (error: FileError) => error.status === 400);
  }
  assert.equal(await readFile(join(root, 'source'), 'utf8'), 'keep');
}));

test('引用与列表中的代码块不装饰，原始消息字符保持不变', () => {
  const source = '> 正文 src/visible.ts\n> ```ts\n> src/hidden.ts\n> ```\n\n- 列表\n  ~~~\n  src/list-hidden.ts\n  ~~~\n\n`AGENTS.md` <img src=x>';
  const result = renderPlaintextFilePaths(source);
  assert.ok(result.includes('data-file-path="src/visible.ts"'));
  assert.ok(!result.includes('data-file-path="src/hidden.ts"'));
  assert.ok(!result.includes('data-file-path="src/list-hidden.ts"'));
  assert.ok(result.includes('data-file-path="AGENTS.md"'));
  assert.ok(result.includes('&lt;img src=x&gt;'));
});

test('非 JSON 错误保留 HTTP 状态与解析 cause', async () => {
  const api = new FilesApi(async () => new Response('<html>gateway error</html>', { status: 502 }), () => 'token');
  await assert.rejects(api.read({ projectId: 'one', root: '/one' }, '/one/a.ts'), (error: Error & { status: number }) => {
    assert.equal(error.status, 502); assert.ok(error.cause instanceof Error); return /502/.test(error.message);
  });
});

test('轻量元数据不生成正文或版本，打开目录也只读取一次且不创建标签', () => fixture(async (root) => {
  const path = join(root, 'a.ts'); await writeFile(path, 'hello');
  const metadata = await readFileMetadata(path);
  assert.equal(metadata.kind, 'file'); assert.equal('content' in metadata, false); assert.equal('version' in metadata, false);
  let reads = 0; let opened = '';
  const model = new FileWorkspaceModel({ read: async (_, path) => { reads++; return readFileDocument(path); }, save: async () => { throw new Error('不应保存'); } });
  model.selectProject({ projectId: 'one', root });
  await model.open(root, 'view', undefined, (path) => { opened = path; });
  assert.equal(reads, 1); assert.equal(opened, root); assert.equal(model.current.tabs.length, 0);
}));

test('搜索目标消失时明确失败，不返回伪造的空结果', () => fixture(async (root) => {
  const missing = join(root, 'missing');
  await assert.rejects(searchFiles(missing, 'file'), (error: FileError) => error.status === 404);
  await assert.rejects(stat(missing));
}));

test('不可读子目录使搜索明确失败，断链仍作为目录项列出', () => fixture(async (root) => {
  const locked = join(root, 'locked'); await mkdir(locked);
  await writeFile(join(root, 'match.ts'), 'match');
  await symlink(join(root, 'missing'), join(root, 'broken'));
  const broken = (await listFiles(root)).entries.find((entry) => entry.name === 'broken');
  assert.equal(broken.kind, 'symlink'); assert.equal(broken.isDirectory, false);
  await chmod(locked, 0);
  try {
    await assert.rejects(searchFiles(root, 'match'), (error: FileError) => error.status === 403);
  } finally { await chmod(locked, 0o700); }
}));

test('关闭保存期间切项目不误改当前项目', async () => {
  let finishSave: (value: any) => void;
  const doc = (path: string, content = 'disk') => ({ path, content, kind: 'text' as const, size: 4, version: content });
  const model = new FileWorkspaceModel({ read: async (_, path) => doc(path), save: () => new Promise((resolve) => { finishSave = resolve; }) });
  model.selectProject({ projectId: 'one', root: '/one' });
  await model.open('/one/a.ts', 'edit'); model.edit('/one/a.ts', 'draft');
  const closing = model.close('/one/a.ts', 'save');
  model.selectProject({ projectId: 'two', root: '/two' }); await model.open('/two/b.ts');
  finishSave(doc('/one/a.ts', 'draft')); assert.equal(await closing, true);
  assert.equal(model.current.tabs[0].path, '/two/b.ts');
});

test('重命名基线刷新完成前不得拿旧版本保存', async () => {
  let completeRead: (value: any) => void; let saves = 0;
  const doc = (path: string) => ({ path, content: 'disk', kind: 'text' as const, size: 4, version: path });
  const api = {
    read: async (_, path: string) => doc(path),
    save: async (_, path: string, content: string) => { saves++; return { ...doc(path), content }; },
  };
  const model = new FileWorkspaceModel(api);
  model.selectProject({ projectId: 'one', root: '/one' });
  await model.open('/one/a.ts', 'edit'); model.edit('/one/a.ts', 'draft');
  api.read = () => new Promise((resolve) => { completeRead = resolve; });
  const renaming = model.renamed('/one/a.ts', '/one/b.ts');
  assert.equal(await model.save('/one/b.ts'), false); assert.equal(saves, 0);
  completeRead(doc('/one/b.ts')); await renaming;
  assert.equal(await model.save('/one/b.ts'), true); assert.equal(saves, 1);
});

test('重复打开目录共享读取，只响应最新定位意图', async () => {
  let completeRead: (value: any) => void; let reads = 0;
  const model = new FileWorkspaceModel({
    read: () => { reads++; return new Promise((resolve) => { completeRead = resolve; }); },
    save: async () => { throw new Error('不应保存'); },
  });
  model.selectProject({ projectId: 'one', root: '/one' });
  const callbacks: string[] = [];
  const first = model.open('/one/dir', 'view', undefined, () => callbacks.push('old'));
  const second = model.open('/one/dir', 'view', undefined, () => callbacks.push('new'));
  completeRead({ path: '/one/dir', kind: 'directory', size: 0 }); await Promise.all([first, second]);
  assert.equal(reads, 1); assert.deepEqual(callbacks, ['new']); assert.equal(model.current.tabs.length, 0);
});
