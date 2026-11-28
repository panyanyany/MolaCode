import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorState } from '@codemirror/state';
import { SearchQuery, getSearchQuery, setSearchQuery } from '@codemirror/search';
import { createFileEditorState } from '../../src/ui/files/editor-entry';
import { createFileEditorLoader } from '../../src/ui/files/editor';

test('官方编辑器状态保留文本、只读约束，文件内替换只改变文档草稿', () => {
  const options = { value: 'hello hello', readonly: true, path: '/a/file.ts', onChange() {}, onSave() {} };
  const readonly = createFileEditorState(options);
  assert.equal(readonly.doc.toString(), options.value); assert.equal(readonly.facet(EditorState.readOnly), true);
  const editable = createFileEditorState({ ...options, readonly: false });
  const searched = editable.update({ effects: setSearchQuery.of(new SearchQuery({ search: 'hello', replace: 'world' })) }).state;
  assert.equal(getSearchQuery(searched).replace, 'world'); assert.equal(searched.facet(EditorState.readOnly), false);
  assert.equal(searched.update({ changes: { from: 0, to: 5, insert: 'world' } }).state.doc.toString(), 'world hello');
});

test('本地编辑器按需加载，同批合并，失败后允许重试', async () => {
  const scripts: any[] = []; const win: any = {};
  const doc: any = { createElement: () => ({ remove() {} }), querySelector: () => ({ src: 'https://host/app.next.js?v=abc' }), head: { appendChild: (script) => scripts.push(script) } };
  const load = createFileEditorLoader({ document: doc, window: win });
  assert.equal(scripts.length, 0);
  const failed = load(); const same = load(); assert.equal(failed, same); assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, '/vendor/file-editor.js?v=abc'); scripts[0].onerror(); await assert.rejects(failed, /加载失败/);
  const retry = load(); assert.equal(scripts.length, 2);
  const createEditor = () => undefined; win.WebcodingFileEditor = { createEditor }; scripts[1].onload();
  assert.equal((await retry).createEditor, createEditor); assert.equal((await load()).createEditor, createEditor);
});

test('CRLF文本编辑后仍按原始换行序列化，不产生整文件LF改写', () => {
  const state = createFileEditorState({ value: 'first\r\nsecond\r\n', readonly: false, path: '/a/file.ts', onChange() {}, onSave() {} });
  assert.equal(state.sliceDoc(), 'first\r\nsecond\r\n');
  const edited = state.update({ changes: { from: 0, to: 5, insert: 'changed' } }).state;
  assert.equal(edited.sliceDoc(), 'changed\r\nsecond\r\n');
});
