import assert from 'node:assert/strict';
import test from 'node:test';
import { fileActionPolicy, clampFileToolbar, prepareFilePathAction, filePathKeyIntent } from '../../src/ui/files/path-actions';

test('toolbar policy permits copying missing paths and never editing directories or images', () => {
  assert.deepEqual(fileActionPolicy(), { copy: true, view: true, edit: true, download: true });
  assert.deepEqual(fileActionPolicy({ kind: 'directory', path: '/p', size: 0 }), { copy: true, view: true, edit: false, download: false });
  assert.deepEqual(fileActionPolicy({ kind: 'image', path: '/p/x.png', size: 1 }), { copy: true, view: true, edit: false, download: true });
  assert.deepEqual(fileActionPolicy({ kind: 'unsupported', path: '/p/x.bin', size: 1 }), { copy: true, view: true, edit: false, download: true });
  assert.deepEqual(fileActionPolicy({ kind: 'text', path: '/p/a.ts', size: 1, readonly: true }), { copy: true, view: true, edit: false, download: true });
  // 文件树节点（含指向目录的 symlink）共用同一策略：目录不可下载，普通文件可下载。
  assert.deepEqual(fileActionPolicy({ kind: 'symlink', isDirectory: true, name: 'link', path: '/p/link', identityPath: '/p/link', size: 0 }), { copy: true, view: true, edit: false, download: false });
  assert.deepEqual(fileActionPolicy({ kind: 'file', isDirectory: false, name: 'a.xlsx', path: '/p/a.xlsx', identityPath: '/p/a.xlsx', size: 10 }), { copy: true, view: true, edit: true, download: true });
});

test('toolbar captures context and strips locators before copy or opening', () => {
  const source = { projectId: 'one', root: '/project/one' };
  const action = prepareFilePathAction('src/app.ts:9:2', source);
  source.root = '/project/two';
  assert.deepEqual(action, { location: { path: '/project/one/src/app.ts', line: 9, column: 2 }, context: { projectId: 'one', root: '/project/one' } });
  assert.throws(() => prepareFilePathAction('src/app.ts', null), /项目/);
  assert.deepEqual(prepareFilePathAction('/etc/hosts#L3', null), { location: { path: '/etc/hosts', line: 3 }, context: { projectId: '', root: '' } });
});

test('toolbar fits narrow and short viewports', () => {
  assert.deepEqual(clampFileToolbar({ left: 700, bottom: 590, top: 570 }, 220, 48, 800, 600), { left: 572, top: 514 });
  assert.deepEqual(clampFileToolbar({ left: -10, bottom: 20, top: 0 }, 220, 48, 320, 600), { left: 8, top: 28 });
});


test('keyboard activation reaches buttons and Tab remains untrapped', () => {
  for (const key of ['Enter', ' ', 'ArrowDown']) assert.equal(filePathKeyIntent(key, 'path'), 'activate');
  assert.equal(filePathKeyIntent('Escape', 'toolbar'), 'restore');
  assert.equal(filePathKeyIntent('Escape', 'path'), 'hide');
  assert.equal(filePathKeyIntent('ArrowRight', 'toolbar'), 'next');
  assert.equal(filePathKeyIntent('ArrowLeft', 'toolbar'), 'previous');
  for (const origin of ['path', 'toolbar', 'other'] as const) assert.equal(filePathKeyIntent('Tab', origin), null);
  assert.equal(filePathKeyIntent('Enter', 'toolbar'), null);
  assert.equal(filePathKeyIntent('ArrowDown', 'other'), null);
});
