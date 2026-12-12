import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgySettingsController } from '../../srv/agy-settings-controller';
import { AgyAcpError } from '../../srv/agy-acp';
import { agyCacheErrorChain, projectFallbackAgyOptions } from '../../srv/agy-options-cache';
import type { SessionLike } from '../../srv/process-runner-types';

const defaults = {
  model: { current: 'gemini', choices: [{ value: 'gemini', label: 'Gemini' }] },
  effort: { current: 'high', choices: [{ value: 'high', label: 'High' }] },
};

/** 挂起原生握手，确保首屏有值不依赖 ACP 的响应速度。 */
function fixture(session: SessionLike, defaultCachePath?: string) {
  const gate = Promise.withResolvers<void>();
  const calls: string[] = [];
  const warnings: unknown[] = [];
  const controller = createAgySettingsController({
    warn: (stage, error, id) => warnings.push({ stage, causes: agyCacheErrorChain(error), id }),
    loadSession: () => { throw new Error('读取设置不应加载聊天记录'); },
    saveSession: () => assert.fail('不能重写消息'),
    getSessionMeta: () => session,
    updateSessionMeta: (_, mutate) => { mutate(session); },
    nativeId: meta => meta.nativeId ?? null,
    setNativeId: () => assert.fail('预热不能绑定会话'),
    defaultCachePath,
    defaultCwd: '/project',
    cwd: meta => meta.cwd || '/project',
    isRunning: () => false,
    isResetting: () => false,
    createClient: () => ({
      initialize: async () => { await gate.promise; return { protocolVersion: 1 }; },
      request: async <T>(method: string) => {
        calls.push(method);
        return { sessionId: 'native', configOptions: [
          { id: 'model', currentValue: 'gemini', options: [{ value: 'gemini', name: 'Gemini' }] },
          { id: 'thought_level', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
        ] } as T;
      },
      close: async () => {},
    }),
  });
  return { controller, calls, warnings, release: gate.resolve, reject: gate.reject };
}

test('预热和首次打开共享探测，新会话与服务重启均可同步拿到默认设置', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-defaults-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'defaults.json');
  const session = { id: 'one', agent: 'agy' };
  const { controller, calls, release } = fixture(session, path);
  const warm = controller.warmupDefaults();
  const pending = controller.resolveForView('one');
  release();
  await warm;
  assert.deepEqual(await pending, defaults);
  assert.deepEqual(await controller.resolveForView('one'), defaults);
  assert.deepEqual(calls, ['session/new', 'session/close']);
  const restarted = fixture(session, path);
  assert.deepEqual(restarted.controller.getCached(session)?.options, defaults);
  assert.equal(restarted.controller.getCached({ ...session, agent: 'codex' }), null);
  assert.equal(controller.getCached({ ...session, nativeId: 'old' })?.stale, true);
});

test('旧快照先返回，后台核验有变更才广播，后续命中不再启动进程', async () => {
  const old = { effort: { current: 'low', choices: [] } };
  const session = { id: 'one', agent: 'agy', nativeId: 'native', agyOptionsSnapshot: old };
  const { controller, calls, release } = fixture(session);
  const changes: unknown[] = [];
  assert.deepEqual(await controller.resolveForView('one', options => changes.push(options)), old);
  assert.deepEqual(calls, []);
  release();
  await controller.wait('one');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(changes, [defaults]);
  assert.deepEqual(session.agyOptionsSnapshot, defaults);
  assert.deepEqual(await controller.resolveForView('one'), defaults);
  assert.deepEqual(calls, ['session/resume', 'session/close']);
});

test('旧会话先回显保存的选择，不借用不同模型的强度目录', () => {
  const selection = { model: 'other', effort: 'medium' };
  assert.deepEqual(projectFallbackAgyOptions(defaults, selection)?.effort, { current: 'medium', choices: [] });
  assert.equal(projectFallbackAgyOptions(null, selection)?.model?.current, 'other');
  assert.equal(projectFallbackAgyOptions(defaults, { model: 'other' })?.effort, undefined);
  assert.equal(defaults.effort.current, 'high');
});

test('不同项目不合并原生探测，项目特有选项不污染另一项目或跨服务恢复', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'defaults.json');
  const a = { id: 'a', agent: 'agy', cwd: '/one' };
  const b = { ...a, id: 'b', cwd: '/two' };
  const { controller, calls, release } = fixture(a, path);
  const probes = [controller.probeDefaultOptions('/one'), controller.probeDefaultOptions('/one')];
  release();
  await Promise.all(probes);
  assert.deepEqual(calls, ['session/new', 'session/close']);
  assert.deepEqual(controller.getCached(a)?.options, defaults);
  assert.equal(controller.getCached(b), null);
  const restarted = fixture(b, path);
  assert.equal(restarted.controller.getCached(b), null);
  assert.deepEqual(restarted.controller.getCached(a)?.options, defaults);
});

test('旧身份已重置时忽略残留快照，改用重新探测的项目默认值', async () => {
  const session = { id: 'one', agent: 'agy', agyOptionsConfirmedAt: Date.now(),
    agyOptionsSnapshot: { model: { current: 'old', choices: [] } } };
  const { controller, release } = fixture(session);
  assert.equal(controller.getCached(session), null);
  release();
  assert.deepEqual(await controller.resolveForView('one'), defaults);
  assert.deepEqual(controller.getCached(session)?.options, defaults);
});

test('原生拒绝下架选项后绕过有效期重查，保留原选择', async () => {
  const session = { id: 'one', agent: 'agy', nativeId: 'native', agyOptionsConfirmedAt: Date.now(),
    agyOptionsSelection: { model: 'gemini' },
    agyOptionsSnapshot: { model: { current: 'gemini', choices: [{ value: 'removed', label: '旧模型' }] } } };
  const { controller, calls, release } = fixture(session);
  release();
  await controller.warmupDefaults();
  assert.equal(controller.getCached(session)?.stale, false);
  await assert.rejects(controller.open('one', { kind: 'model', value: 'removed' }), /不可用/);
  assert.equal(controller.getCached(session), null);
  assert.deepEqual(await controller.resolveForView('one'), defaults);
  assert.deepEqual(session.agyOptionsSelection, { model: 'gemini' });
  assert.equal(calls.filter(method => method === 'session/resume').length, 2);
});

test('缓存文件损坏与写入失败分阶段报告，内存默认值仍可用', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-warning-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'invalid.json');
  writeFileSync(file, 'private-invalid');
  const session = { id: 'one', agent: 'agy' };
  const read = fixture(session, file);
  assert.match(JSON.stringify(read.warnings), /defaults_read/);
  assert.doesNotMatch(JSON.stringify(read.warnings), /private-invalid/);
  const write = fixture(session, join(file, 'cache.json'));
  write.release();
  await write.controller.warmupDefaults();
  assert.match(JSON.stringify(write.warnings), /defaults_write/);
  assert.deepEqual(write.controller.getCached(session)?.options, defaults);
});

test('后台核验失败保留缓存，记录脱敏错误链，未安装与退出取消均静默', async () => {
  const session = { id: 'one', agent: 'agy', nativeId: 'native', agyOptionsSnapshot: defaults };
  const revalidate = fixture(session);
  assert.deepEqual(await revalidate.controller.resolveForView('one'), defaults);
  const cause = new AgyAcpError('private-payload', 'PROTOCOL_ERROR');
  revalidate.reject(Object.assign(new Error('private-token'), { cause }));
  await revalidate.controller.wait('one');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(revalidate.controller.getCached(session)?.options, defaults);
  const diagnostics = JSON.stringify(revalidate.warnings);
  assert.match(diagnostics, /revalidate/);
  assert.match(diagnostics, /PROTOCOL_ERROR/);
  assert.doesNotMatch(diagnostics, /private-|\/home\//);
  for (const code of ['ENOENT', 'CLIENT_CLOSED', 'PROTOCOL_ERROR']) {
    const warm = fixture(session);
    const pending = warm.controller.warmupDefaults();
    warm.reject(new AgyAcpError('private', code));
    await pending;
    if (code === 'PROTOCOL_ERROR') assert.match(JSON.stringify(warm.warnings), /warmup/);
    else assert.deepEqual(warm.warnings, []);
  }
});
