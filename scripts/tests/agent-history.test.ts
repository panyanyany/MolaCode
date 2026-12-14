import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, access, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAgentHistoryDeleter, getNativeHistoryPolicyKind } from '../../srv/agent-history';
import { SERVER_AGENT_IDS } from '../../srv/agent-registry';
import { deleteCodexThreadRecords } from '../../srv/codex-history-delete';

/** 原生文件隔离到临时 HOME，子进程调用记录参数，不执行用户的实际删除。 */
async function fixture(run: (f: any) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'webcoding-native-delete-'));
  const calls: any[] = [];
  const deps: any = { env: { HOME: home, CODEX_HOME: join(home, 'custom-codex'), CLAUDE_CONFIG_DIR: join(home, 'custom-claude'),
    OPENCODE_PATH: '/custom/opencode', HERMES_AGENT_ROOT: '/custom/hermes', HERMES_PYTHON: '/custom/python' },
    deleteCodexThreads: async (_s: any, ids: string[]) => { calls.push({ agent: 'codex', ids }); },
    run: async (command: string, args: string[], options: any) => { calls.push({ command, args, options }); return { stdout: '', stderr: '' }; },
  };
  const write = async (path: string, content = 'history') => { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, content); };
  try { await run({ home, deps, calls, write, remove: createAgentHistoryDeleter(deps) }); }
  finally { await rm(home, { recursive: true, force: true }); }
}

test('Claude 精确 ID 清理记录及子代理目录，不删除其他会话或跟随项目符号链接', async () => fixture(async f => {
  const root = join(f.home, 'custom-claude', 'projects');
  const target = join(root, 'project', 'thread-1.jsonl');
  await f.write(target); await f.write(join(root, 'project', 'thread-1', 'subagents', 'child.jsonl'));
  const other = join(root, 'project', 'thread-10.jsonl'); await f.write(other);
  const outside = join(f.home, 'outside', 'thread-1.jsonl'); await f.write(outside);
  await symlink(join(f.home, 'outside'), join(root, 'linked-project'));
  await f.remove({ id: 'web-1' }, [{ agent: 'claude', id: 'thread-1' }]);
  await assert.rejects(access(target)); await access(other); await access(outside);
  await assert.rejects(access(join(root, 'project', 'thread-1')));
  await f.remove({ id: 'web-1' }, [{ agent: 'claude', id: 'thread-1' }]);
}));

test('Codex 原生 API 成功后清理图片，遵循 CODEX_HOME；OpenCode/Hermes 走原生入口', async () => fixture(async f => {
  const image = join(f.home, 'custom-codex', 'generated_images', 'thread-1', 'tool.png'); await f.write(image);
  await f.remove({ id: 'web-1' }, [{ agent: 'codex', id: 'thread-1' }, { agent: 'opencode', id: 'ses_one' }, { agent: 'hermes', id: 'hermes-one' }]);
  await assert.rejects(access(image));
  assert.deepEqual(f.calls[0], { agent: 'codex', ids: ['thread-1'] });
  assert.equal(f.calls[1].command, '/custom/opencode'); assert.deepEqual(f.calls[1].args, ['session', 'delete', 'ses_one']);
  assert.equal(f.calls[2].command, '/custom/python'); assert.match(f.calls[2].args[0], /hermes-delete-history.py$/);
  assert.deepEqual(JSON.parse(f.calls[2].args[1]), ['hermes-one']);
}));

test('OpenCode 仅明确不存在可幂等成功，权限/退出异常和不支持的 Agent 必须失败', async () => fixture(async f => {
  f.deps.run = async () => { throw Object.assign(new Error('missing'), { code: 1, stderr: '\u001b[91mError: \u001b[0mSession not found: ses_one\n' }); };
  await createAgentHistoryDeleter(f.deps)({ id: 'web-1' }, [{ agent: 'opencode', id: 'ses_one' }]);
  const failure = Object.assign(new Error('permission denied'), { code: 1, stderr: 'permission denied' });
  f.deps.run = async () => { throw failure; };
  await assert.rejects(createAgentHistoryDeleter(f.deps)({ id: 'web-1' }, [{ agent: 'opencode', id: 'ses_one' }]), error => error === failure);
  await assert.rejects(f.remove({ id: 'web-1' }, [{ agent: 'codex', id: 'thread-1' }, { agent: 'unknown', id: 'one' }]), /尚不支持/);
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.remove({ id: 'web-1' }, [{ agent: 'claude', id: '../thread-1' }]), /无效/);
}));

test('GenericAgent 校验 session.json 的原生 ID 与项目归属；不删除其他项目或符号链接目标', async () => fixture(async f => {
  const cwd = join(f.home, 'project'); const target = join(cwd, '.ga-temp', 'sessions', 'ga-one');
  await f.write(join(target, 'session.json'), JSON.stringify({ sessionId: 'ga-one', projectRoot: '/another-project' }));
  await assert.rejects(f.remove({ id: 'web-1', cwd }, [{ agent: 'genericagent', id: 'ga-one' }]), /不匹配/);
  await access(target);
  await f.write(join(target, 'session.json'), JSON.stringify({ sessionId: 'ga-one', projectRoot: cwd }));
  await f.remove({ id: 'web-1', cwd }, [{ agent: 'genericagent', id: 'ga-one' }]);
  await assert.rejects(access(target));
  await f.write(join(f.home, 'outside', 'session.json'), JSON.stringify({ sessionId: 'ga-one', projectRoot: cwd }));
  await symlink(join(f.home, 'outside'), target);
  await assert.rejects(f.remove({ id: 'web-1', cwd }, [{ agent: 'genericagent', id: 'ga-one' }]), /身份无效/);
  await access(join(f.home, 'outside', 'session.json'));
}));

test('Codex 只发送 thread/delete；仅明确不存在响应可忽略，旧版本不支持必须暴露', async () => {
  const calls: string[] = [];
  await deleteCodexThreadRecords(async (method, { threadId }) => {
    calls.push(method); throw Object.assign(new Error(`no rollout found for thread id ${threadId}`), { code: -32600 });
  }, ['thread-1']);
  assert.deepEqual(calls, ['thread/delete']);
  const failure = Object.assign(new Error('Method not found'), { code: -32601 });
  await assert.rejects(deleteCodexThreadRecords(async () => { throw failure; }, ['thread-1']), error => error === failure);
});

test('显式 Codex/Claude 根目录无需 HOME；仅默认根缺失时拒绝', async () => fixture(async f => {
  const env = { CODEX_HOME: f.deps.env.CODEX_HOME, CLAUDE_CONFIG_DIR: f.deps.env.CLAUDE_CONFIG_DIR };
  const remove = createAgentHistoryDeleter({ ...f.deps, env });
  await remove({ id: 'web-1' }, [{ agent: 'codex', id: 'thread-1' }, { agent: 'claude', id: 'thread-2' }]);
  assert.deepEqual(f.calls[0].ids, ['thread-1']);
  const missing = createAgentHistoryDeleter({ ...f.deps, env: {} });
  await assert.rejects(missing({ id: 'web-1' }, [{ agent: 'codex', id: 'thread-1' }]), /codex.*HOME/);
}));

test('Antigravity 调用 agy conversations clean 精确删除并支持 not found 幂等，Relay 显式只解绑', async () => fixture(async f => {
  for (const agent of SERVER_AGENT_IDS) {
    assert.notEqual(getNativeHistoryPolicyKind(agent), 'unknown');
  }
  assert.equal(getNativeHistoryPolicyKind('relay'), 'detach');
  assert.equal(getNativeHistoryPolicyKind('agy'), 'delete');

  const remove = createAgentHistoryDeleter({ ...f.deps, env: { ...f.deps.env, WEBCODING_AGY_COMMAND: '/custom/agy' } });
  await remove({ id: 'web-1' }, [{ agent: 'agy', id: 'conv-123' }, { agent: 'relay', id: 'relay-1' }]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].command, '/custom/agy');
  assert.deepEqual(f.calls[0].args, ['conversations', 'clean', '--yes', 'conv-123']);

  // 精确 not found 视为幂等成功。
  const missingOk = createAgentHistoryDeleter({
    ...f.deps,
    run: async () => { throw Object.assign(new Error('not found'), { code: 1, stderr: 'Error: conversation "conv-123" not found\n' }); },
  });
  await missingOk({ id: 'web-1' }, [{ agent: 'agy', id: 'conv-123' }]);

  // 非 not found 错误必须原样暴露。
  const boom = Object.assign(new Error('io error'), { code: 1, stderr: 'permission denied' });
  const failing = createAgentHistoryDeleter({ ...f.deps, run: async () => { throw boom; } });
  await assert.rejects(failing({ id: 'web-1' }, [{ agent: 'agy', id: 'conv-123' }]), error => error === boom);
}));
