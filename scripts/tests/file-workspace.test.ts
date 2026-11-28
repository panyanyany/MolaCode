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
