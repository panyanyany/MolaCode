import assert from 'node:assert/strict';
import test from 'node:test';

import { formatOpencodeRuntimeError } from '../../srv/opencode-runtime-error';

// 回归：2026-10-04 会话 08783ddc 把「--file 附件不存在」误报成「找不到 OpenCode CLI」。
// 真实 stderr 是 `Error: File not found: sessions-ts/_attachments/xxx.jpg`。
test('附件文件缺失要如实报成启动参数错误，而不是「找不到 OpenCode CLI」', () => {
  const text = formatOpencodeRuntimeError(
    'Error: File not found: sessions-ts/_attachments/b35067b2-7a0d-4bd8-b36f-987480206d3f.jpg',
    '（退出码 1）',
  );

  assert.match(text, /启动参数错误/);
  assert.match(text, /File not found/);
  assert.equal(text.includes('找不到 OpenCode CLI'), false);
});

// 生产 stderr 带 ANSI 转义（\u001b[91m\u001b[1mError: \u001b[0m...）；锁死真实输入形状，防止未来改正则时悄悄失效。
test('带 ANSI 转义的真实 stderr 仍能识别为启动参数错误', () => {
  const raw = '\u001b[91m\u001b[1mError: \u001b[0mFile not found: sessions-ts/_attachments/xxx.jpg';
  const text = formatOpencodeRuntimeError(raw, '（退出码 1）');

  assert.match(text, /启动参数错误/);
  assert.equal(text.includes('找不到 OpenCode CLI'), false);
});

test('真正的 CLI 缺失仍然报「找不到 OpenCode CLI」', () => {
  assert.equal(
    formatOpencodeRuntimeError('spawn opencode ENOENT'),
    '找不到 OpenCode CLI。请检查当前环境是否能直接运行 `opencode`。',
  );
});

test('鉴权、权限、限流各有对应文案', () => {
  assert.match(formatOpencodeRuntimeError('authentication failed', '（退出码 1）'), /鉴权失败/);
  assert.match(formatOpencodeRuntimeError('permission denied', '（退出码 1）'), /没有足够权限/);
  assert.match(formatOpencodeRuntimeError('rate limit exceeded', '（退出码 1）'), /额度或速率限制/);
});

test('其它失败保留原文', () => {
  assert.equal(
    formatOpencodeRuntimeError('something else broke', '（退出码 2）'),
    'OpenCode 任务失败（退出码 2）：something else broke',
  );
});
