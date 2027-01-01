import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatProjectGitBadge,
  projectGitSummaryFromStatusData,
} from '../../src/ui/sidebar-project-git';

test('formatProjectGitBadge: 非 Git 仓库和干净仓库默认隐藏徽标', () => {
  assert.deepEqual(formatProjectGitBadge(null), {
    visible: false,
    state: 'none',
    text: '',
    title: '',
  });
  assert.deepEqual(formatProjectGitBadge({ isRepo: false }), {
    visible: false,
    state: 'none',
    text: '',
    title: '',
  });

  const clean = formatProjectGitBadge({
    isRepo: true,
    branch: 'main',
    clean: true,
    total: 0,
    ahead: 0,
    behind: 0,
  });
  assert.equal(clean.visible, false);
  assert.equal(clean.state, 'clean');
  assert.match(clean.title, /分支 main/);
  assert.match(clean.title, /工作区干净/);
});

test('formatProjectGitBadge: 冲突 > 待提交变更 > 待推送提交 的显示优先级', () => {
  const dirty = formatProjectGitBadge({
    isRepo: true,
    branch: 'dev',
    total: 5,
    staged: 2,
    modified: 2,
    untracked: 1,
    conflicted: 0,
    ahead: 1,
  });
  assert.equal(dirty.visible, true);
  assert.equal(dirty.state, 'dirty');
  assert.equal(dirty.text, '5');
  assert.match(dirty.title, /待提交 5 项/);
  assert.match(dirty.title, /已暂存 2/);
  assert.match(dirty.title, /修改 2/);
  assert.match(dirty.title, /未跟踪 1/);
  assert.match(dirty.title, /待推送 ↑1/);

  const conflicted = formatProjectGitBadge({
    isRepo: true,
    branch: 'dev',
    total: 3,
    conflicted: 1,
  });
  assert.equal(conflicted.visible, true);
  assert.equal(conflicted.state, 'conflicted');
  assert.equal(conflicted.text, '!3');
  assert.match(conflicted.title, /存在 1 项冲突/);

  const aheadOnly = formatProjectGitBadge({
    isRepo: true,
    branch: 'main',
    clean: true,
    total: 0,
    ahead: 2,
  });
  assert.equal(aheadOnly.visible, true);
  assert.equal(aheadOnly.state, 'ahead');
  assert.equal(aheadOnly.text, '↑2');
  assert.match(aheadOnly.title, /待推送 ↑2/);
});

test('projectGitSummaryFromStatusData: 将单项目 git status 回执投影为侧栏摘要', () => {
  const summary = projectGitSummaryFromStatusData({
    branch: 'feat/ui',
    ahead: 1,
    behind: 0,
    clean: false,
    summary: {
      total: 4,
      staged: 1,
      modified: 2,
      untracked: 1,
      conflicted: 0,
    },
  });
  assert.deepEqual(summary, {
    isRepo: true,
    branch: 'feat/ui',
    ahead: 1,
    behind: 0,
    clean: false,
    total: 4,
    staged: 1,
    modified: 2,
    untracked: 1,
    conflicted: 0,
  });
});
