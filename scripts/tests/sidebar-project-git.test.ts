import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createProjectGitStatusStore,
  formatProjectGitBadge,
  matchProjectsForGitStatus,
  normalizeGitPathKey,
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

test('matchProjectsForGitStatus: 兼容符号链接 requestedCwd、同仓子目录与 Windows 盘符大小写', () => {
  assert.equal(normalizeGitPathKey('C:\\Work\\Repo\\'), 'c:/work/repo');
  const projects = [
    { id: 'p-link', name: 'link', path: '/home/u/link-repo' },
    { id: 'p-sub', name: 'sub', path: '/srv/monorepo/packages/web' },
    { id: 'p-win', name: 'win', path: 'D:\\Projects\\App' },
    { id: 'p-other', name: 'other', path: '/srv/monorepo-other' },
  ];

  const symlinkMatched = matchProjectsForGitStatus(projects, {
    cwd: '/real/repo',
    requestedCwd: '/home/u/link-repo',
    repoRoot: '/real/repo',
  });
  assert.deepEqual(symlinkMatched.map((p) => p.id), ['p-link']);

  const monorepoMatched = matchProjectsForGitStatus(projects, {
    cwd: '/srv/monorepo',
    repoRoot: '/srv/monorepo',
  });
  assert.deepEqual(monorepoMatched.map((p) => p.id), ['p-sub']);

  const windowsMatched = matchProjectsForGitStatus(projects, {
    cwd: 'd:/projects/app/',
  });
  assert.deepEqual(windowsMatched.map((p) => p.id), ['p-win']);
});

test('createProjectGitStatusStore: 单项目 status 报非仓库失败时清除旧脏状态', () => {
  const store = createProjectGitStatusStore();
  const projects = [{ id: 'p1', name: 'demo', path: '/repo/demo' }];
  store.setAll({ p1: { isRepo: true, total: 3, modified: 3 } }, null, projects);
  assert.equal(store.get('p1')?.total, 3);

  store.updateByStatusResult(projects, null, {
    cwd: '/repo/demo',
    success: false,
    error: '当前目录不是 Git 仓库。',
  });
  assert.equal(store.get('p1')?.isRepo, false);
});
