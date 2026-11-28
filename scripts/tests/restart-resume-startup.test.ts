import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerRestartResume } from '../../srv/restart-resume';
import { resumeAfterServerReady, saveRestartNotification, restartReadinessUrl } from '../../srv/restart-resume-startup';

/** 隔离真实记录文件，启动适配器与恢复服务一起运行。 */
async function fixture(run: (f: any) => Promise<void>) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-startup-'));
  let session: any = { id: 's', messages: [{ role: 'user', content: '原任务' }] };
  const record = registerRestartResume(configDir, session, '继续检查');
  const file = path.join(configDir, 'restart-resume', `${record.id}.json`);
  const logs: any[] = [];
  const deps = {
    configDir, host: '0.0.0.0', port: 8002,
    loadSession: () => session, saveSession: (current: any) => { session = current; },
    isBusy: () => false, submitMessage: () => ({ accepted: false as const, persisted: false, reason: '模型参数无效' }),
    log: (...args: any[]) => logs.push(args), checkReady: async () => {},
  };
  try { await run({ deps, logs, record, file, session: () => session, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) }); }
  finally { fs.rmSync(configDir, { recursive: true, force: true }); }
}

test('就绪失败保留 pending，不启动任务，日志准确记录阶段与堆栈', () => fixture(async f => {
  f.deps.checkReady = async () => { throw new Error('HTTP 503'); };
  f.deps.submitMessage = () => assert.fail('不得投递');
  await resumeAfterServerReady(f.deps);
  assert.equal(f.read().state, 'pending');
  assert.equal(f.logs[0][2].stage, 'http-readiness');
  assert.match(f.logs[0][2].stack, /HTTP 503/);
}));

test('实例写入失败不误报为 HTTP 就绪失败', () => fixture(async f => {
  fs.mkdirSync(path.join(f.deps.configDir, 'server-instance.json'));
  await resumeAfterServerReady(f.deps);
  assert.equal(f.logs[0][2].stage, 'publish-instance');
  assert.equal(f.read().state, 'pending');
}));

test('启动适配器保存具体拒绝通知，通知落盘后确认失败也不会重复追加', () => fixture(async f => {
  await resumeAfterServerReady(f.deps);
  assert.equal(f.read().state, 'skipped');
  assert.equal(f.session().messages.length, 2);
  assert.match(f.session().messages[1].content, /模型参数无效/);
  // 模拟通知已保存、任务的 notified 确认未持久化即崩溃。
  const record = f.read(); delete record.notified;
  fs.writeFileSync(f.file, JSON.stringify(record));
  await resumeAfterServerReady(f.deps);
  assert.equal(f.session().messages.length, 2);
  assert.equal(f.read().notified, true);
}));

test('通知保存失败不污染内存会话，下一次恢复可补发', () => fixture(async f => {
  const save = f.deps.saveSession;
  f.deps.saveSession = () => { throw new Error('disk full'); };
  await resumeAfterServerReady(f.deps);
  assert.equal(f.session().messages.length, 1);
  assert.equal(f.read().notified, undefined);
  f.deps.saveSession = save;
  await resumeAfterServerReady(f.deps);
  assert.equal(f.session().messages.length, 2);
  assert.equal(f.read().notified, true);
}));

test('通知幂等与 IPv6 就绪地址', () => fixture(async f => {
  saveRestartNotification(f.deps, 's', '测试', f.record.id);
  saveRestartNotification(f.deps, 's', '测试', f.record.id);
  assert.equal(f.session().messages.length, 2);
  assert.equal(restartReadinessUrl('::1', 8002), 'http://[::1]:8002/');
}));
