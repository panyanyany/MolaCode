import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { resolveRuntimeDirs, resolveStoredPath } from '../../srv/runtime-paths';

// 回归：外部注入的 CC_WEB_*_DIR 是相对路径（ecosystem 里写 './sessions-ts'），
// 一旦被跨 cwd 的子进程消费（如 opencode --file）就会按错误目录解析。
test('相对目录配置以 rootDir 归一为绝对路径', () => {
  const dirs = resolveRuntimeDirs('/srv/app', {
    CC_WEB_CONFIG_DIR: './config-ts',
    CC_WEB_SESSIONS_DIR: './sessions-ts',
    CC_WEB_LOGS_DIR: './logs-ts',
    CC_WEB_PUBLIC_DIR: './public',
  });

  assert.equal(dirs.configDir, path.resolve('/srv/app', 'config-ts'));
  assert.equal(dirs.sessionsDir, path.resolve('/srv/app', 'sessions-ts'));
  assert.equal(dirs.logsDir, path.resolve('/srv/app', 'logs-ts'));
  assert.equal(dirs.publicDir, path.resolve('/srv/app', 'public'));
});

test('已配置的绝对路径保持不变', () => {
  const dirs = resolveRuntimeDirs('/srv/app', { CC_WEB_SESSIONS_DIR: '/data/sessions' });
  assert.equal(dirs.sessionsDir, '/data/sessions');
});

test('缺失配置回退到 rootDir 下的默认目录', () => {
  const dirs = resolveRuntimeDirs('/srv/app', {});
  assert.equal(dirs.configDir, path.resolve('/srv/app', 'config-ts'));
  assert.equal(dirs.sessionsDir, path.resolve('/srv/app', 'sessions-ts'));
});

test('存量相对附件路径按 rootDir 归一，绝对路径原样保留', () => {
  assert.equal(
    resolveStoredPath('/srv/app', 'sessions-ts/_attachments/a.jpg'),
    '/srv/app/sessions-ts/_attachments/a.jpg',
  );
  assert.equal(resolveStoredPath('/srv/app', '/data/_attachments/a.jpg'), '/data/_attachments/a.jpg');
});
