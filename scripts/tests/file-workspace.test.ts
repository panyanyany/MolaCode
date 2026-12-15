import assert from 'node:assert/strict';
import test from 'node:test';
import { FileWorkspaceModel } from '../../src/ui/files/model';
import { FilesApi } from '../../src/ui/files/api';
import type { FileDocument } from '../../src/shared/files';

const context = { projectId: 'a', root: '/a' };
const document = (content = 'disk', path = '/a/a.ts'): FileDocument => ({ path, kind: 'text', size: 4, content, version: content });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; }
function fixture() {
  let disk = document(); let fail = false;
  const api = { read: async () => disk, save: async (_context, _path, content, version) => {
    if (fail || version !== disk.version) throw new Error('外部版本已变化');
    disk = document(content); return disk;
  } };
  const model = new FileWorkspaceModel(api); model.selectProject(context);
  return { api, model, setDisk: (value: FileDocument) => { disk = value; }, fail: () => { fail = true; } };
}

test('项目标签去重、只读编辑、隐藏保草稿、关闭三选项和失败保草稿', async () => {
  const { model, fail } = fixture();
  await model.open('a.ts'); model.edit('/a/a.ts', 'ignored');
  assert.equal(model.current.tabs[0].draft, 'disk');
  await model.open('./a.ts', 'edit'); assert.equal(model.current.tabs.length, 1);
  model.edit('/a/a.ts', 'draft'); model.hide(); model.show();
  model.selectProject({ projectId: 'b', root: '/b' }); assert.equal(model.current.tabs.length, 0);
  model.selectProject(context); assert.equal(model.current.tabs[0].draft, 'draft');
  assert.equal(await model.close('/a/a.ts', 'cancel'), false);
  fail(); assert.equal(await model.close('/a/a.ts', 'save'), false);
  assert.equal(model.current.tabs[0].draft, 'draft'); assert.equal(model.current.tabs[0].dirty, true);
  assert.match(model.current.tabs[0].error, /外部版本/);
  assert.equal(await model.close('/a/a.ts', 'discard'), true);
});

test('保存旧内容成功不能清掉其后编辑，异步读不污染其他项目', async () => {
  const { model, api } = fixture(); await model.open('a.ts', 'edit'); model.edit('/a/a.ts', 'sent');
  const saved = deferred<FileDocument>(); api.save = () => saved.promise;
  const saving = model.save('/a/a.ts'); model.edit('/a/a.ts', 'later'); saved.resolve(document('sent')); await saving;
  assert.equal(model.current.tabs[0].draft, 'later'); assert.equal(model.current.tabs[0].dirty, true);
  assert.equal(model.current.tabs[0].file.version, 'sent');
  const read = deferred<FileDocument>(); api.read = () => read.promise;
  const opening = model.open('b.ts'); model.selectProject({ projectId: 'b', root: '/b' });
  read.resolve(document('other', '/a/b.ts')); await opening; assert.equal(model.current.tabs.length, 0);
  model.selectProject(context); assert.equal(model.current.tabs.length, 2);
});

test('重命名同步子标签；删除淘汰标签和迟到读写，不复活文件', async () => {
  const { model, api } = fixture(); await model.open('a.ts', 'edit'); model.edit('/a/a.ts', 'draft');
  model.renamed('/a', '/renamed'); assert.equal(model.current.tabs[0].path, '/renamed/a.ts');
  assert.equal(model.current.tabs[0].draft, 'draft');
  const read = deferred<FileDocument>(); api.read = () => read.promise; const opening = model.open('/renamed/b.ts');
  model.deleted('/renamed'); read.resolve(document('late', '/renamed/b.ts')); await opening;
  assert.equal(model.current.tabs.length, 0); assert.equal(await model.save('/renamed/a.ts'), false);
});

test('认证 API 明确传项目、版本，错误不伪报成功，取消信号透传', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const api = new FilesApi(async (url, init) => { calls.push({ url: String(url), init }); return new Response(JSON.stringify({ ok: true, file: document() })); }, () => 'token');
  await api.save(context, '/outside/a.ts', 'draft', 'version');
  assert.equal(calls[0].init.headers['Authorization'], 'Bearer token');
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { projectId: 'a', path: '/outside/a.ts', content: 'draft', version: 'version' });
  const controller = new AbortController(); await api.read(context, 'a.ts', controller.signal);
  assert.equal(calls[1].init.signal, controller.signal); assert.match(calls[1].url, /projectId=a/);
  const failed = new FilesApi(async () => new Response(JSON.stringify({ ok: false, message: '无权限' }), { status: 403 }), () => 'token');
  await assert.rejects(failed.read(context, 'a.ts'), /无权限/);
});

test('冲突草稿只在明确放弃后重载；保存完成只更新所属项目，关闭可保存', async () => {
  const { model, api, setDisk } = fixture(); await model.open('a.ts', 'edit'); model.edit('/a/a.ts', 'draft');
  setDisk(document('external')); assert.equal(await model.save('/a/a.ts'), false);
  assert.equal(await model.reload('/a/a.ts'), false); assert.equal(model.current.tabs[0].draft, 'draft');
  assert.equal(await model.reload('/a/a.ts', true), true); assert.equal(model.current.tabs[0].draft, 'external');
  model.edit('/a/a.ts', 'sent'); const saved = deferred<FileDocument>(); api.save = () => saved.promise;
  const saving = model.save('/a/a.ts'); model.selectProject({ projectId: 'b', root: '/b' });
  saved.resolve(document('sent')); await saving; assert.equal(model.current.tabs.length, 0);
  model.selectProject(context); assert.equal(model.current.tabs[0].dirty, false);
  model.edit('/a/a.ts', 'next'); api.save = async () => document('next');
  assert.equal(await model.close('/a/a.ts', 'save'), true); assert.equal(model.current.tabs.length, 0);
});

test('删除时正在保存的旧标签不能在响应后恢复；图片不进入编辑模式', async () => {
  const { model, api, setDisk } = fixture(); await model.open('a.ts', 'edit'); model.edit('/a/a.ts', 'draft');
  const saved = deferred<FileDocument>(); api.save = () => saved.promise; const saving = model.save('/a/a.ts');
  model.deleted('/a/a.ts'); saved.resolve(document('draft')); assert.equal(await saving, false);
  assert.equal(model.current.tabs.length, 0);
  setDisk({ path: '/a/image.png', kind: 'image', size: 20 }); await model.open('image.png', 'edit');
  assert.equal(model.current.tabs[0].mode, 'view'); assert.equal(await model.save('/a/image.png'), false);
});

test('重命名刷新含路径的版本，保留草稿；不能把外部新内容当作可覆盖基线', async () => {
  const { model, api } = fixture(); await model.open('a.ts', 'edit'); model.edit('/a/a.ts', 'draft');
  api.read = async () => ({ ...document(), path: '/a/new.ts', version: 'renamed-version' });
  await model.renamed('/a/a.ts', '/a/new.ts');
  assert.equal(model.current.tabs[0].draft, 'draft'); assert.equal(model.current.tabs[0].file.version, 'renamed-version');
  api.read = async () => document('external', '/a/newer.ts');
  await model.renamed('/a/new.ts', '/a/newer.ts');
  assert.equal(model.current.tabs[0].draft, 'draft'); assert.equal(await model.save('/a/newer.ts'), false);
  assert.match(model.current.tabs[0].error, /外部版本/);
});

test('迟到打开只补标签，不抢走较新打开或主动切换的当前标签', async () => {
  const { model, api } = fixture(); const slow = deferred<FileDocument>();
  api.read = async (_ctx, path) => path === 'slow.ts' ? slow.promise : document('fast', '/a/fast.ts');
  const opening = model.open('slow.ts'); await model.open('fast.ts'); slow.resolve(document('slow', '/a/slow.ts')); await opening;
  assert.equal(model.current.activePath, '/a/fast.ts'); assert.equal(model.current.tabs.length, 2);
});

test('文件树视图态归属 FileWorkspaceModel 并支持按项目持久化、重命名同步与删除剪枝', async () => {
  const { createBrowserFileViewStorage } = await import('../../src/ui/files/view-state-storage');
  const mem = new Map<string, string>();
  const backing = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } };
  const api = { read: async (_ctx, path) => document('body', path), save: async (_ctx, path, content) => document(content, path) };

  const model = new FileWorkspaceModel(api, createBrowserFileViewStorage(backing));
  model.selectProject({ projectId: 'a', root: '/a' });
  model.setTreeExpanded('/a/src', true);
  model.setTreeExpanded('/a/src/ui', true);
  model.setTreeSelected('/a/src/ui/app.ts');
  model.setTreeShowHidden(true);
  model.setTreeScrollTop(120);

  // 切到项目 B 再切回项目 A，展开态与偏好完整保留。
  model.selectProject({ projectId: 'b', root: '/b' });
  assert.deepEqual(model.current?.tree.expandedPaths, ['/b']);
  model.selectProject({ projectId: 'a', root: '/a' });
  assert.deepEqual(model.current?.tree.expandedPaths, ['/a', '/a/src', '/a/src/ui']);
  assert.equal(model.current?.tree.showHidden, true);
  assert.equal(model.current?.tree.scrollTop, 120);

  // 重命名目录与删除目录同步更新展开路径与选中路径。
  await model.renamed('/a/src', '/a/source');
  assert.deepEqual(model.current?.tree.expandedPaths, ['/a', '/a/source', '/a/source/ui']);
  assert.equal(model.current?.tree.selectedPath, '/a/source/ui/app.ts');
  model.deleted('/a/source/ui');
  assert.deepEqual(model.current?.tree.expandedPaths, ['/a', '/a/source']);
  assert.equal(model.current?.tree.selectedPath, '/a');

  // 模拟页面刷新：新建 FileWorkspaceModel 从持久化存储恢复项目 A 的树状态。
  const reloaded = new FileWorkspaceModel(api, createBrowserFileViewStorage(backing));
  reloaded.selectProject({ projectId: 'a', root: '/a' });
  assert.deepEqual(reloaded.current?.tree.expandedPaths, ['/a', '/a/source']);
  assert.equal(reloaded.current?.tree.showHidden, true);
  assert.equal(reloaded.current?.tree.scrollTop, 120);

  // 项目外路径不得持久化，切项目传显式旧 context 保存 scrollTop 不串味到新项目，pruneTreeExpanded 连带清理后代。
  reloaded.setTreeExpanded('/outside/dir', true);
  reloaded.setTreeSelected('/outside/dir');
  assert.deepEqual(reloaded.current?.tree.expandedPaths, ['/a', '/a/source']);
  assert.equal(reloaded.current?.tree.selectedPath, '/a');

  reloaded.selectProject({ projectId: 'b', root: '/b' });
  reloaded.setTreeScrollTop(345, { projectId: 'a', root: '/a' });
  assert.equal(reloaded.current?.tree.scrollTop, 0);
  reloaded.selectProject({ projectId: 'a', root: '/a' });
  assert.equal(reloaded.current?.tree.scrollTop, 345);

  reloaded.addTreeExpanded(['/a/source/sub', '/a/source/sub/deep']);
  reloaded.pruneTreeExpanded('/a/source');
  assert.deepEqual(reloaded.current?.tree.expandedPaths, ['/a']);
});

test('view-state-storage 执行 32 项目 LRU 淘汰、200 路径上限及损坏/受限存储静默降级', async () => {
  const { createBrowserFileViewStorage } = await import('../../src/ui/files/view-state-storage');
  const mem = new Map<string, string>();
  const backing = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } };
  const storage = createBrowserFileViewStorage(backing);

  // 写入超过 200 个展开路径与项目外路径，验证自动裁剪与过滤。
  const manyPaths = Array.from({ length: 220 }, (_, i) => `/p0/d${i}`);
  storage.save({ projectId: 'p0', root: '/p0' }, { expandedPaths: ['/outside', ...manyPaths], selectedPath: '/outside', showHidden: false, scrollTop: 10 });
  const loaded0 = storage.load({ projectId: 'p0', root: '/p0' });
  assert.ok(loaded0);
  assert.ok(loaded0.expandedPaths.length <= 201);
  assert.equal(loaded0.expandedPaths.includes('/outside'), false);
  assert.equal(loaded0.selectedPath, '/p0');

  // 写入 35 个项目后只保留最近 32 个。
  for (let i = 1; i <= 35; i++) {
    storage.save({ projectId: `p${i}`, root: `/p${i}` }, { expandedPaths: [`/p${i}`], selectedPath: `/p${i}`, showHidden: false, scrollTop: i });
  }
  const envelope = JSON.parse(mem.get('webcoding.file-workspace.view.v1') || '{}');
  assert.equal(Object.keys(envelope.projects || {}).length, 32);

  // 损坏 JSON 与写入抛错静默降级，不抛异常。
  mem.set('webcoding.file-workspace.view.v1', '{broken');
  assert.equal(storage.load({ projectId: 'p1', root: '/p1' }), undefined);
  const throwingStorage = createBrowserFileViewStorage({
    getItem: () => { throw new Error('denied'); },
    setItem: () => { throw new Error('quota'); },
  });
  assert.doesNotThrow(() => throwingStorage.save({ projectId: 'p1', root: '/p1' }, { expandedPaths: ['/p1'], selectedPath: '/p1', showHidden: false, scrollTop: 0 }));
  assert.equal(throwingStorage.load({ projectId: 'p1', root: '/p1' }), undefined);
});
