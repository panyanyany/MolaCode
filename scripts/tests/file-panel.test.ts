import assert from 'node:assert/strict';
import test from 'node:test';
import { createFileDocumentView } from '../../src/ui/files/panel-editor';
import { FileWorkspaceModel } from '../../src/ui/files/model';
import type { FileEditorModule } from '../../src/ui/files/editor';

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; }
function hostFixture() {
  const host: any = { textContent: '', children: [], replaceChildren(...children) { this.children = children; this.textContent = ''; }, append(child) { this.children.push(child); } };
  host.ownerDocument = { createElement: (tag) => ({ tagName: tag, textContent: '', alt: '', src: '' }) }; return host;
}
const context = { projectId: 'a', root: '/a' };
function modelFixture() {
  const api = { read: async (_ctx, path) => ({ path, content: path, kind: 'text' as const, size: 4, version: 'v1' }), save: async () => { throw new Error('不应隐式保存'); } };
  const model = new FileWorkspaceModel(api); model.selectProject(context); return model;
}

test('切换文件时迟到编辑器不挂载；模型变化复用编辑器，隐藏保留草稿', async () => {
  const model = modelFixture(); await model.open('/a/one.ts', 'edit');
  const load = deferred<FileEditorModule>(); const host = hostFixture(); let created = 0; let destroyed = 0; let options;
  const view = createFileDocumentView(host, { model, api: {} as any, loadEditor: () => load.promise });
  view.update(model.current); await model.open('/a/two.ts', 'edit'); view.update(model.current);
  let value = '';
  load.resolve({ createEditor(_host, given) { created++; options = given; value = given.value; return { getValue: () => value, setValue: (next) => { value = next; }, setReadonly() {}, focusLocation() {}, search() {}, destroy() { destroyed++; } }; } });
  await new Promise((resolve) => setImmediate(resolve)); assert.equal(created, 1); assert.equal(value, '/a/two.ts');
  options.onChange('draft'); view.update(model.current); assert.equal(created, 1); assert.equal(model.current.tabs[1].draft, 'draft');
  model.hide(); view.update(model.current); assert.equal(destroyed, 0);
  model.selectProject({ projectId: 'b', root: '/b' }); view.update(model.current); assert.equal(destroyed, 1);
  view.destroy();
});

test('图片迟到结果不覆盖当前文件，离开图片时释放对象URL', async () => {
  const model = modelFixture(); const host = hostFixture(); const image = deferred<Blob>(); let revoked = '';
  const view = createFileDocumentView(host, { model, api: { image: () => image.promise } as any,
    objectUrls: { createObjectURL: () => 'blob:test', revokeObjectURL: (url) => { revoked = url; } } });
  const state: any = { ...model.current, tabs: [{ path: '/a/image.png', file: { kind: 'image' }, draft: '' }], activePath: '/a/image.png' };
  view.update(state); image.resolve(new Blob(['png'])); await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.children[0].src, 'blob:test'); view.update(model.current); assert.equal(revoked, 'blob:test');
  view.destroy();
});
