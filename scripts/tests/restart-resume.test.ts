import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publishRestartInstance, registerRestartResume, recoverRestartResumes } from '../../srv/restart-resume';

/** 临时磁盘覆盖真实登记、原子落盘、启动扫描与重复恢复。 */
function fixture(run: (f: any) => void) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-resume-'));
  const session = { id: 'session', messages: [{ role: 'user', content: '原任务' }] };
  publishRestartInstance(configDir, 'old');
  const record = registerRestartResume(configDir, session, '检查 HTTP 并报告');
  const file = path.join(configDir, 'restart-resume', `${record.id}.json`);
  let calls = 0;
  const deps = {
    configDir, instanceId: 'new', loadSession: () => session, isBusy: () => false,
    dispatch: (_id: string, text: string, requestId: string) => {
      assert.match(text, /不要再次执行重启/);
      session.messages.push({ role: 'user', content: text, clientMessageId: requestId } as any);
      calls++;
      return { accepted: true as const, sessionId: _id };
    }, log: () => {}, notify: () => {},
  };
  try { run({ session, record, file, deps, read: () => JSON.parse(fs.readFileSync(file, 'utf8')), calls: () => calls }); }
  finally { fs.rmSync(configDir, { recursive: true, force: true }); }
}

test('旧实例登记仅在新实例消费一次，重复启动不再次发送', () => fixture(f => {
  recoverRestartResumes({ ...f.deps, instanceId: 'old' });
  assert.equal(f.calls(), 0);
  recoverRestartResumes(f.deps);
  recoverRestartResumes(f.deps);
  assert.equal(f.calls(), 1);
  assert.equal(f.read().state, 'dispatched');
}));

for (const reason of ['expired', 'busy', 'missing', 'new-input']) {
  test(`续接安全跳过：${reason}`, () => fixture(f => {
    if (reason === 'expired') fs.writeFileSync(f.file, JSON.stringify({ ...f.record, expiresAt: 1 }));
    if (reason === 'busy') f.deps.isBusy = () => true;
    if (reason === 'missing') f.deps.loadSession = () => null;
    if (reason === 'new-input') f.session.messages.push({ role: 'user', content: '新的请求' });
    recoverRestartResumes(f.deps);
    assert.equal(f.calls(), 0);
    assert.equal(f.read().state, 'skipped');
  }));
}

test('checkpoint 回复不使计划失效，同会话重复登记被拒绝', () => fixture(f => {
  assert.throws(() => registerRestartResume(f.deps.configDir, f.session, '重复'), /未消费/);
  f.session.messages.push({ role: 'assistant', content: '旧任务的回复' });
  recoverRestartResumes(f.deps);
  assert.equal(f.calls(), 1);
}));

test('投递中崩溃或抛错保留 uncertain，不自动重放', () => fixture(f => {
  f.deps.dispatch = () => { throw new Error('模拟启动错误'); };
  recoverRestartResumes(f.deps);
  assert.equal(f.read().state, 'uncertain');
  recoverRestartResumes(f.deps);
  fs.writeFileSync(f.file, JSON.stringify({ ...f.record, state: 'dispatching' }));
  recoverRestartResumes(f.deps);
  assert.equal(f.read().state, 'uncertain');
  assert.equal(f.calls(), 0);
}));

test('会话已持久化相同 requestId 时跳过再次投递，坏记录不阻塞其他任务', () => fixture(f => {
  f.session.messages.push({ role: 'user', clientMessageId: `restart-resume:${f.record.id}` });
  fs.writeFileSync(path.join(path.dirname(f.file), 'broken.json'), '{');
  recoverRestartResumes(f.deps);
  assert.equal(f.calls(), 0);
  assert.equal(f.read().state, 'dispatched');
}));

test('通知保存失败后下次扫描只补通知，不重新投递任务', () => fixture(f => {
  fs.writeFileSync(f.file, JSON.stringify({ ...f.record, expiresAt: 1 }));
  let attempts = 0;
  f.deps.notify = () => { if (++attempts === 1) throw new Error('save failed'); };
  recoverRestartResumes(f.deps);
  assert.equal(f.read().notified, undefined);
  recoverRestartResumes(f.deps);
  recoverRestartResumes(f.deps);
  assert.equal(attempts, 2);
  assert.equal(f.calls(), 0);
  assert.equal(f.read().notified, true);
}));

test('过期记录不阻塞重新登记，损坏记录被隔离且包含原始堆栈', () => fixture(f => {
  fs.writeFileSync(f.file, JSON.stringify({ ...f.record, expiresAt: 1 }));
  fs.writeFileSync(path.join(path.dirname(f.file), 'bad.json'), '{');
  const logs: any[] = [];
  const next = registerRestartResume(f.deps.configDir, f.session, '再次登记', (...args) => logs.push(args));
  assert.notEqual(next.id, f.record.id);
  assert.equal(f.read().reasonCode, 'expired');
  assert.ok(fs.readdirSync(path.dirname(f.file)).some(name => name.startsWith('bad.json.invalid-')));
  assert.equal(logs[0][0], 'ERROR');
  assert.ok(logs[0][2].stack.includes('SyntaxError'));
}));

test('统一校验隔离未知状态，不将非法记录当作有效任务', () => fixture(f => {
  fs.writeFileSync(f.file, JSON.stringify({ ...f.record, state: 'typo' }));
  const logs: any[] = [];
  recoverRestartResumes({ ...f.deps, log: (...args: any[]) => logs.push(args) });
  assert.equal(f.calls(), 0);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(logs[0][1], 'restart_resume_record_invalid');
}));

test('投递拒绝保留具体原因，落库后的失败不会误报为成功', () => fixture(f => {
  f.deps.dispatch = () => ({ accepted: false, persisted: true, reason: '运行目录不可写' });
  recoverRestartResumes(f.deps);
  assert.equal(f.read().state, 'uncertain');
  assert.equal(f.read().reasonCode, 'dispatch_rejected');
  assert.equal(f.read().reason, '运行目录不可写');
}));

test('投递异常日志包含任务、阶段事件和堆栈', () => fixture(f => {
  const logs: any[] = [];
  f.deps.log = (...args: any[]) => logs.push(args);
  f.deps.dispatch = () => { throw new Error('dispatch failed'); };
  recoverRestartResumes(f.deps);
  const failure = logs.find(item => item[1] === 'restart_resume_dispatch_failed');
  assert.equal(failure[2].id, f.record.id);
  assert.ok(failure[2].stack.includes('dispatch failed'));
}));

test('SQLite 只读 loadSession 登记续接后 userVersion 与重启恢复一致，且拒绝缺 messages 的元数据对象', async () => {
  const { createSessionSqliteStore } = await import('../../srv/session-sqlite-store');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-restart-sqlite-'));
  const configDir = path.join(root, 'config');
  const sessionsDir = path.join(root, 'sessions');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  const rwStore = createSessionSqliteStore({ sessionsDir });
  try {
    rwStore.saveSession({
      id: 'sess-restart-1',
      title: 'Restart SQLite',
      updated: '2026-12-10T10:00:00.000Z',
      agent: 'agy',
      messages: [
        { role: 'user', clientMessageId: 'u-1', content: '重启前用户输入' },
        { role: 'assistant', messageId: 'a-1', content: '准备重启' },
      ],
    });
    publishRestartInstance(configDir, 'inst-before');

    const roStore = createSessionSqliteStore({ sessionsDir, readOnly: true });
    try {
      const metaOnly = roStore.getSessionMeta('sess-restart-1')!;
      assert.throws(
        () => registerRestartResume(configDir, metaOnly as any, '检查网站就绪'),
        /完整 messages/,
        '误传仅含元数据的对象必须立即抛错，不能静默哈希空数组',
      );
      const full = roStore.loadSession('sess-restart-1')!;
      const record = registerRestartResume(configDir, full as any, '检查网站就绪');

      const dispatched: Array<{ sessionId: string; text: string; requestId: string }> = [];
      recoverRestartResumes({
        configDir,
        instanceId: 'inst-after',
        loadSession: (id) => rwStore.loadSession(id) as any,
        isBusy: () => false,
        dispatch: (sessionId, text, requestId) => {
          dispatched.push({ sessionId, text, requestId });
          return { accepted: true, persisted: true };
        },
        log: () => {},
        notify: () => { throw new Error('成功投递不应触发跳过通知'); },
      });
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0].sessionId, 'sess-restart-1');
      assert.equal(dispatched[0].requestId, `restart-resume:${record.id}`);
    } finally {
      roStore.close();
    }
  } finally {
    rwStore.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
