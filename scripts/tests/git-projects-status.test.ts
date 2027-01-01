import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setupGitHandlers } from '../../srv/git-handlers';

/** 在受允许目录内初始化临时 Git 仓库并做一次初始提交。 */
function createTempGitRepo(rootDir: string, name: string): string {
  const repoDir = path.join(rootDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

test('handleGetProjectsGitStatus: 批量区分干净/脏仓库/非仓库，并在提交后失效缓存', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-git-projects-'));
  try {
    const cleanRepo = createTempGitRepo(sandbox, 'clean-repo');
    const dirtyRepo = createTempGitRepo(sandbox, 'dirty-repo');
    const plainDir = path.join(sandbox, 'plain-dir');
    fs.mkdirSync(plainDir, { recursive: true });

    fs.writeFileSync(path.join(dirtyRepo, 'README.md'), 'updated\n', 'utf8');
    fs.writeFileSync(path.join(dirtyRepo, 'draft.txt'), 'untracked\n', 'utf8');

    const sent: any[] = [];
    const { handleGetProjectsGitStatus, handleGitCommand } = setupGitHandlers({
      rootDir: sandbox,
      loadSession: () => null,
      loadProjectsConfig: () => ({
        projects: [
          { id: 'p-clean', name: 'clean-repo', path: cleanRepo },
          { id: 'p-dirty', name: 'dirty-repo', path: dirtyRepo },
          { id: 'p-plain', name: 'plain-dir', path: plainDir },
          { id: 'p-missing', name: 'missing', path: path.join(sandbox, 'does-not-exist') },
        ],
      }),
      wsSend: (_ws: any, payload: any) => sent.push(payload),
    });

    await handleGetProjectsGitStatus({}, { type: 'get_projects_git_status', requestId: 'r1' });
    assert.equal(sent.length, 1);
    const first = sent[0];
    assert.equal(first.type, 'projects_git_status');
    assert.equal(first.requestId, 'r1');
    assert.equal(first.statuses['p-clean'].isRepo, true);
    assert.equal(first.statuses['p-clean'].clean, true);
    assert.equal(first.statuses['p-clean'].total, 0);
    assert.equal(first.statuses['p-clean'].branch, 'main');

    assert.equal(first.statuses['p-dirty'].isRepo, true);
    assert.equal(first.statuses['p-dirty'].clean, false);
    assert.equal(first.statuses['p-dirty'].total, 2);
    assert.equal(first.statuses['p-dirty'].modified, 1);
    assert.equal(first.statuses['p-dirty'].untracked, 1);

    assert.equal(first.statuses['p-plain'].isRepo, false);
    assert.equal(first.statuses['p-missing'].isRepo, false);

    // 通过 handleGitCommand 暂存并提交 dirtyRepo 后，短时缓存必须立即失效
    await handleGitCommand({}, { action: 'add', cwd: dirtyRepo, file: '.' });
    await handleGitCommand({}, { action: 'commit', cwd: dirtyRepo, message: 'commit changes' });

    sent.length = 0;
    await handleGetProjectsGitStatus({}, { type: 'get_projects_git_status', requestId: 'r2' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].statuses['p-dirty'].clean, true);
    assert.equal(sent[0].statuses['p-dirty'].total, 0);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('handleGetProjectsGitStatus: 符号链接真实路径去重、TTL 与 force 刷新及 requestedCwd 回传', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-git-symlink-'));
  try {
    const repo = createTempGitRepo(sandbox, 'real-repo');
    const symlinkPath = path.join(sandbox, 'link-repo');
    fs.symlinkSync(repo, symlinkPath, 'dir');

    const sent: any[] = [];
    const { handleGetProjectsGitStatus, handleGitCommand } = setupGitHandlers({
      rootDir: sandbox,
      loadSession: () => null,
      loadProjectsConfig: () => ({
        projects: [
          { id: 'p-real', name: 'real', path: repo },
          { id: 'p-link', name: 'link', path: symlinkPath },
        ],
      }),
      wsSend: (_ws: any, payload: any) => sent.push(payload),
    });

    await handleGetProjectsGitStatus({}, { type: 'get_projects_git_status', requestId: 's1' });
    assert.equal(sent[0].statuses['p-real'].clean, true);
    assert.equal(sent[0].statuses['p-link'].clean, true);

    // 外部直接改动文件：TTL 内非 force 命中缓存，force: true 立即刷新
    fs.writeFileSync(path.join(repo, 'extra.txt'), 'new\n', 'utf8');
    sent.length = 0;
    await handleGetProjectsGitStatus({}, { type: 'get_projects_git_status', requestId: 's2', force: false });
    assert.equal(sent[0].statuses['p-real'].total, 0);

    sent.length = 0;
    await handleGetProjectsGitStatus({}, { type: 'get_projects_git_status', requestId: 's3', force: true });
    assert.equal(sent[0].statuses['p-real'].total, 1);
    assert.equal(sent[0].statuses['p-link'].total, 1);

    // 单项目 status 经符号链接请求时，回执同时保留 requestedCwd 供前端匹配项目
    sent.length = 0;
    await handleGitCommand({}, { action: 'status', cwd: symlinkPath });
    assert.equal(sent[0].success, true);
    assert.equal(sent[0].requestedCwd, symlinkPath);
    assert.equal(sent[0].data.requestedCwd, symlinkPath);
    assert.equal(sent[0].projectPaths['p-link'], symlinkPath);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('handleGetProjectsGitStatus: 配置读取异常被捕获不外泄，断连 socket 不再回发', async () => {
  const sent: any[] = [];
  const logs: any[] = [];
  const { handleGetProjectsGitStatus } = setupGitHandlers({
    rootDir: os.tmpdir(),
    loadSession: () => null,
    loadProjectsConfig: () => { throw new Error('broken config'); },
    plog: (level: string, event: string, payload: any) => logs.push({ level, event, payload }),
    wsSend: (_ws: any, payload: any) => sent.push(payload),
  });

  await handleGetProjectsGitStatus({ readyState: 1 }, { type: 'get_projects_git_status', requestId: 'e1' });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, 'projects_git_status_failed');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].statuses, {});

  sent.length = 0;
  await handleGetProjectsGitStatus({ readyState: 3 }, { type: 'get_projects_git_status', requestId: 'e2' });
  assert.equal(sent.length, 0);
});

test('第 65 个项目优先返回，定向刷新覆盖同工作树子目录且隔离嵌套仓库', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'git-coverage-'));
  try {
    const repo = createTempGitRepo(sandbox, 'repo');
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(sub);
    const nested = createTempGitRepo(repo, 'nested');
    const projects = Array.from({ length: 64 }, (_, i) => ({ id: String(i + 1), path: nested }));
    for (let i = 0; i < 5; i++) projects[i].path = createTempGitRepo(sandbox, 'other' + i);
    projects.push({ id: '65', path: sub }, { id: '66', path: repo });
    const sent: any[] = [];
    const { handleGetProjectsGitStatus: read } = setupGitHandlers({
      rootDir: sandbox, loadProjectsConfig: () => ({ projects }),
      wsSend: (_ws: any, msg: any) => sent.push(msg),
    });
    await read({}, { incremental: true, priorityId: '65' });
    const priority = sent.find(m => m.statuses['65']);
    assert.equal(priority.versions['65'], 1);
    assert.equal(priority.versions['65'], priority.versions['66']);
    assert.equal(Object.keys(Object.assign({}, ...sent.map(m => m.statuses))).length, 66);
    fs.writeFileSync(path.join(sub, 'draft'), 'test');
    await read({}, { projectIds: ['65'], force: true });
    assert.deepEqual(Object.keys(sent.at(-1).statuses), ['65', '66']);
    assert.ok(sent.at(-1).statuses['66'].total > priority.statuses['65'].total);
    assert.equal(sent.at(-1).paths['65'], sub);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
