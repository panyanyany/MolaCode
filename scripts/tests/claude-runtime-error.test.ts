import assert from 'node:assert/strict';
import test from 'node:test';

import { formatClaudeRuntimeError } from '../../srv/claude-runtime-error';

// 回归：2026-10-01 会话 cfff219b 把「--settings 文件不存在」误报成「找不到 Claude CLI」。
test('settings 文件缺失要如实报成启动参数错误，而不是「找不到 Claude CLI」', () => {
  const text = formatClaudeRuntimeError(
    'Error: Settings file not found: sessions-ts/cfff219b-run/claude-provider-settings.json',
    '（退出码 1）',
  );

  assert.match(text, /启动参数错误/);
  assert.match(text, /Settings file not found/);
  assert.equal(text.includes('找不到 Claude CLI'), false);
});

test('真正的 CLI 缺失仍然报「找不到 Claude CLI」', () => {
  const text = formatClaudeRuntimeError('spawn claude ENOENT');
  assert.equal(text, '找不到 Claude CLI。请检查当前环境是否能直接运行 `claude`。');
});

test('未登录与其它失败各有对应文案', () => {
  const auth = formatClaudeRuntimeError('Not logged in · Please run /login', '（退出码 1）');
  assert.match(auth, /本地认证不可用/);

  const other = formatClaudeRuntimeError('something else broke', '（退出码 2）');
  assert.equal(other, 'Claude 任务失败（退出码 2）：something else broke');
});
