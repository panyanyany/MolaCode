import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeProjectSummaryIntoGitStatus,
  resolveGitBadgeCount,
} from '../../src/ui/sidebar-project-git';

test('resolveGitBadgeCount: 优先采用 summary.total，不重复统计 MM 文件且包含冲突', () => {
  // 同一文件既暂存又修改（MM）时 staged=1, modified=1, total=1，顶栏与侧栏必须一致显示 1
  assert.equal(resolveGitBadgeCount({ total: 1, staged: 1, modified: 1, untracked: 0, conflicted: 0 }), 1);
  assert.equal(resolveGitBadgeCount({ total: 0, staged: 0, modified: 0, untracked: 0, conflicted: 0 }), 0);
  // 兼容缺失 total 字段的旧载荷
  assert.equal(resolveGitBadgeCount({ staged: 1, modified: 2, untracked: 1, conflicted: 1 }), 5);
  assert.equal(resolveGitBadgeCount(null), 0);
});

test('mergeProjectSummaryIntoGitStatus: 批量摘要变干净后立即清空顶栏计数与陈旧文件列表', () => {
  const prev = {
    cwd: '/workspace/demo',
    branch: 'dev',
    ahead: 0,
    behind: 0,
    clean: false,
    summary: { total: 46, staged: 0, modified: 25, untracked: 21, conflicted: 0 },
    files: [{ path: 'README.md' }],
  };

  const result = mergeProjectSummaryIntoGitStatus(prev, {
    isRepo: true,
    branch: 'dev',
    ahead: 0,
    behind: 0,
    clean: true,
    total: 0,
    staged: 0,
    modified: 0,
    untracked: 0,
    conflicted: 0,
  }, '/workspace/demo');

  assert.equal(result.changed, true);
  assert.equal(result.shouldRefreshFiles, false);
  assert.equal(result.nextStatus.clean, true);
  assert.equal(resolveGitBadgeCount(result.nextStatus.summary), 0);
  assert.deepEqual(result.nextStatus.files, []);

  // 再次收到相同干净状态时不触发多余重绘
  const repeat = mergeProjectSummaryIntoGitStatus(result.nextStatus, {
    isRepo: true,
    branch: 'dev',
    ahead: 0,
    behind: 0,
    clean: true,
    total: 0,
  }, '/workspace/demo');
  assert.equal(repeat.changed, false);

  // 从干净变为有未提交变更时，标记需要静默拉取文件详情
  const dirty = mergeProjectSummaryIntoGitStatus(result.nextStatus, {
    isRepo: true,
    branch: 'dev',
    clean: false,
    total: 3,
    modified: 2,
    untracked: 1,
  }, '/workspace/demo');
  assert.equal(dirty.changed, true);
  assert.equal(dirty.shouldRefreshFiles, true);
  assert.equal(resolveGitBadgeCount(dirty.nextStatus.summary), 3);

  // 目录不再是 Git 仓库时清空状态
  const nonRepo = mergeProjectSummaryIntoGitStatus(dirty.nextStatus, { isRepo: false }, '/workspace/demo');
  assert.equal(nonRepo.changed, true);
  assert.equal(nonRepo.nextStatus, null);
});
