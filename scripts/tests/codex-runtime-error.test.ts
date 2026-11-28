import assert from 'node:assert/strict';
import test from 'node:test';
import { formatCodexRuntimeError } from '../../srv/codex-runtime-error';

// 真实故障：恢复大线程的本地 JSON-RPC 超时曾被笼统提示为网络失败。
test('thread/resume 超时明确指出恢复失败，不误导用户调整网络', () => {
  const message = formatCodexRuntimeError('Codex app-server request timed out: thread/resume');
  assert.match(message, /恢复会话超时/);
  assert.match(message, /thread\/resume/);
  assert.doesNotMatch(message, /网络|代理|证书/);
});

test('其它本地协议超时保留方法名，不误报为网络请求', () => {
  const message = formatCodexRuntimeError('Codex app-server request timed out: turn/start');
  assert.match(message, /turn\/start/);
  assert.doesNotMatch(message, /网络请求失败/);
});

test('等待旧进程退出超时不归为网络故障，也不暗示新任务已执行', () => {
  const message = formatCodexRuntimeError('Codex process close timed out: session-existing');
  assert.match(message, /旧进程退出超时/);
  assert.match(message, /本轮任务尚未启动/);
  assert.doesNotMatch(message, /网络|代理|证书/);
});

test('真正的网络、鉴权、参数和权限错误保持原分类', () => {
  assert.match(formatCodexRuntimeError('fetch failed: ECONNRESET'), /网络请求失败/);
  assert.match(formatCodexRuntimeError('authentication failed'), /鉴权失败/);
  assert.match(formatCodexRuntimeError('unexpected argument --test'), /参数不兼容/);
  assert.match(formatCodexRuntimeError('permission denied'), /没有足够权限/);
  assert.match(formatCodexRuntimeError('rate limit exceeded'), /额度或速率限制/);
  assert.match(formatCodexRuntimeError('sandbox denied'), /沙箱设置/);
  assert.match(formatCodexRuntimeError('spawn codex ENOENT'), /找不到 Codex CLI/);
  assert.equal(formatCodexRuntimeError('unexpected failure', '（退出码 2）'), 'Codex 任务失败（退出码 2）：unexpected failure');
});
