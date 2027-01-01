import test from 'node:test';
import assert from 'node:assert/strict';
import { createProjectGitSync } from '../../src/ui/project-git-sync';

test('局部状态保留其他项目，旧批次和慢详情不回滚，换路径与重连隔离版本', () => {
  const projects = [{ id: 'a', path: '/a' }, { id: 'b', path: '/b' }];
  let latest: any;
  const sync = createProjectGitSync(() => projects, all => { latest = all; });
  sync.merge({ a: { total: 4 }, b: { total: 1 } }, { a: 2, b: 3 });
  sync.merge({ a: { total: 6 } }, { a: 5 });
  sync.merge({ a: { total: 0 } }, { a: 1 });
  assert.equal(sync.detail({ version: 4, cwd: '/a', success: true, data: { files: [] } }), false);
  sync.merge({}, {});
  assert.equal(latest.a.total, 6);
  assert.equal(latest.b.total, 1);
  projects.pop();
  projects[0].path = '/new';
  sync.merge({ a: { total: 7 } }, { a: 6 }, { a: '/a' });
  assert.deepEqual(latest, {});
  sync.detail({ version: 10, cwd: '/new', success: true, data: { files: [{}] } });
  assert.equal(latest.a.total, 1);
  sync.reset();
  sync.merge({ a: { total: 2 } }, { a: 1 });
  assert.equal(latest.a.total, 2);
});

test('详情按服务端归属更新别名，过期错误不生效，非仓库清除旧值', () => {
  let latest: any;
  const sync = createProjectGitSync(() => [{ id: 'win', path: 'D:/Work/App' }, { id: 'alias', path: '/link' }],
    (all, _, detail) => { assert.ok(detail); latest = all; });
  sync.detail({ version: 5, cwd: 'd:/work/app/', projectPaths: { alias: '/link' }, success: true, data: { files: [{}] } });
  assert.equal(latest.win.total, 1);
  assert.equal(latest.alias.total, 1);
  assert.equal(sync.detail({ version: 2, requestedCwd: '/link', error: 'timeout' }), false);
  sync.detail({ version: 6, requestedCwd: '/link', error: '当前目录不是 Git 仓库。' });
  assert.equal(latest.alias.isRepo, false);
});
