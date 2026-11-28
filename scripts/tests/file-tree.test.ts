import assert from 'node:assert/strict';
import test from 'node:test';
import { FileTreeOperations, fileSiblingPath } from '../../src/ui/files/tree-operations';

const context = { projectId: 'one', root: '/project' };
test('file management rejects invalid names and constructs a sibling name on both platforms', () => {
  assert.equal(fileSiblingPath('/project/a.ts', 'b.ts'), '/project/b.ts');
  assert.equal(fileSiblingPath('C:\\project\\a.ts', 'b.ts'), 'C:\\project\\b.ts');
  for (const name of ['', '..', '../escape', 'dir/file', 'a\0b']) assert.throws(() => fileSiblingPath('/project/a.ts', name), /名称/);
});

test('deletion waits for full-path and nonempty confirmation, and never recursively inspects links', async () => {
  const calls: string[] = [];
  const api = {
    list: async () => { calls.push('list'); return { path: '/project/docs', directory: { name: 'docs', path: '/project/docs', identityPath: '/project/docs', kind: 'directory' as const, isDirectory: true, size: 0 }, entries: [{ name: 'child', path: '/project/docs/child', identityPath: '/project/docs/child', kind: 'file' as const, isDirectory: false, size: 0 }], truncated: false }; },
    delete: async () => { calls.push('delete'); return { path: '/project/link', identityPath: '/project/link' }; },
  };
  const prompts: string[] = [];
  const operations = new FileTreeOperations(api, (message) => { prompts.push(message); return prompts.length === 1; });
  assert.equal(await operations.remove(context, { path: '/project/docs', identityPath: '/project/docs', kind: 'directory', isDirectory: true, name: 'docs', size: 0 }), undefined);
  assert.deepEqual(calls, ['list']);
  assert.match(prompts[0], /\/project\/docs/);
  assert.match(prompts[1], /子项/);
  const links = new FileTreeOperations(api, () => true);
  assert.deepEqual(await links.remove(context, { path: '/project/link', identityPath: '/project/link', kind: 'symlink', isDirectory: true, name: 'link', size: 0 }), { path: '/project/link', identityPath: '/project/link' });
  assert.deepEqual(calls, ['list', 'delete']);
  await assert.rejects(() => links.remove(context, { path: '/project', kind: 'directory', isDirectory: true, name: 'project', size: 0 }), /根目录/);
});

test('cancelled draft protection makes no disk call; failures are not reported as deletion', async () => {
  let deletes = 0;
  const api = { list: async () => ({ path: '/project', directory: { name: 'project', path: '/project', identityPath: '/project', kind: 'directory' as const, isDirectory: true, size: 0 }, entries: [], truncated: false }), delete: async () => { deletes++; throw new Error('permission denied'); } };
  const target = { path: '/project/a.ts', identityPath: '/project/a.ts', kind: 'file' as const, isDirectory: false, name: 'a.ts', size: 0 };
  const operations = new FileTreeOperations(api, () => true);
  assert.equal(await operations.remove(context, target, async () => false), undefined);
  assert.equal(deletes, 0);
  await assert.rejects(() => operations.remove(context, target), /permission denied/);
  assert.equal(deletes, 1);
});
