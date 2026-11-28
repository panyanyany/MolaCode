import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';

import { requestProcessStop } from '../../srv/process-stop';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// 等真实就绪回执再发信号；错误示范：固定 sleep(150) 不能保证处理器已安装。
async function startIgnoringTerm() {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready'); process.disconnect()"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try {
    const [message] = await once(child, 'message', { signal: AbortSignal.timeout(10000) });
    assert.equal(message, 'ready');
    assert.ok(child.pid, '子进程必须拿到 pid');
    return child;
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
}

test('发送 SIGTERM 后仍在运行时升级 SIGKILL', async () => {
  const signals: string[] = [];
  const entry: any = { pid: 12345, proc: { exitCode: null, kill: (signal: string) => signals.push(signal) } };

  requestProcessStop(entry, { sessionId: 'session-1', reason: 'test', graceMs: 10 });
  assert.deepEqual(signals, ['SIGTERM']);

  await sleep(40);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
});

test('进程已退出时不再补发 SIGKILL', async () => {
  const signals: string[] = [];
  const entry: any = { pid: 12345, proc: { exitCode: 0, kill: (signal: string) => signals.push(signal) } };

  requestProcessStop(entry, { sessionId: 'session-1', reason: 'test', graceMs: 10 });
  await sleep(40);

  assert.deepEqual(signals, ['SIGTERM']);
});

test('只有 pid、没有 proc 时仍会升级到 SIGKILL（存活判断不能依赖 proc 字段）', async () => {
  const logs: any[] = [];
  // 用一个忽略 SIGTERM 的真实子进程，验证「没有 proc 对象」时升级信号仍会发出。
  const child = await startIgnoringTerm();

  requestProcessStop({ pid: child.pid }, {
    sessionId: 'session-1',
    reason: 'test',
    graceMs: 50,
    plog: (level: string, event: string, payload: any) => logs.push([level, event, payload]),
    logEventPrefix: 'probe',
  });

  const exitSignal = await new Promise<string | number | null>((resolve) => {
    child.on('exit', (_code, signal) => resolve(signal));
  });
  const events = logs.map(([, event]) => event);
  assert.ok(events.includes('probe_sigterm_send'));
  assert.ok(events.includes('probe_sigkill_send'), `升级分支必须被走到，实际事件：${events.join(',')}`);
  assert.equal(exitSignal, 'SIGKILL');
});

test('SIGKILL 前确认实例归属：已被新一轮取代时不再补发信号', async () => {
  const logs: any[] = [];
  // 忽略 SIGTERM 的真实子进程：如果归属确认失效，它会在 graceMs 后收到 SIGKILL。
  const child = await startIgnoringTerm();

  try {
    requestProcessStop({ pid: child.pid }, {
      sessionId: 'session-1',
      reason: 'test',
      graceMs: 50,
      plog: (level: string, event: string, payload: any) => logs.push([level, event, payload]),
      logEventPrefix: 'probe',
      // 进程表里已经换了新一轮：pid 可能被复用，不能再对这个 pid 补刀。
      isStillCurrent: () => false,
    });
    await sleep(200);

    const events = logs.map(([, event]) => event);
    assert.ok(events.includes('probe_sigterm_send'));
    assert.ok(events.includes('probe_postcheck_not_tracked'), `应记录未跟踪并放弃升级，实际事件：${events.join(',')}`);
    assert.equal(events.includes('probe_sigkill_send'), false);
    assert.equal(child.killed, false, '归属不符时不应发出 SIGKILL');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await new Promise((resolve) => child.once('exit', resolve));
    }
  }
});

test('进程已经不存在时不抛错（ESRCH 视为已停止）', async () => {
  const logs: any[] = [];
  requestProcessStop({ pid: 999999 }, {
    sessionId: 'session-1',
    reason: 'test',
    graceMs: 10,
    plog: (level: string, event: string, payload: any) => logs.push([level, event, payload]),
    logEventPrefix: 'probe',
  });
  await sleep(30);
  assert.deepEqual(logs.map(([, event]) => event), ['probe_sigterm_send', 'probe_postcheck_already_gone']);
});

// 服务监护拥有整树回收责任，看门狗不能再对 wrapper 启动独立升级计时器。
test('OpenCode 看门狗委托 awaitable 停止能力，不直接杀监护', async () => {
  let stopped = 0;
  requestProcessStop({ stopOpenCode: async () => { stopped++; }, proc: { kill: () => assert.fail('不得绕过服务回收'), exitCode: null } }, { reason: 'watchdog', graceMs: 1 });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(stopped, 1);
});
