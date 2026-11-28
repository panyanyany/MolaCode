import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, readFile, mkdir, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSessionContextReset } from '../../srv/session-context-reset';
import { createSessionClearer } from '../../srv/session-clear';
import { createSessionEventStore } from '../../srv/session-events';

/** 真实会话文件和事件日志，原生删除边界注入，禁止触碰用户的实际历史。 */
async function fixture(run: (f: any) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'webcoding-clear-'));
  const sessionsDir = join(root, 'sessions'); const attachmentsDir = join(sessionsDir, '_attachments');
  await mkdir(attachmentsDir, { recursive: true });
  const session: any = { id: 'session-1', agent: 'codex', model: 'custom-model', reasoningEffort: 'high', title: '保留标题', cwd: root,
    pendingThreadCarryover: { text: '旧上下文' }, codexThreadId: 'thread-old', runtimeContexts: { codex: { one: { runtimeId: 'thread-old' }, two: { runtimeId: 'thread-other' } } },
    messages: [{ role: 'user', content: 'old', attachments: [{ id: 'owned' }, { id: 'shared' }] }] };
  const save = (value: any) => writeFile(join(sessionsDir, `${value.id}.json`), JSON.stringify(value));
  await save(session);
  await save({ id: 'session-2', agent: 'claude', messages: [{ attachments: [{ id: 'shared' }] }] });
  for (const id of ['owned', 'shared']) {
    await writeFile(join(attachmentsDir, `${id}.json`), JSON.stringify({ path: join(attachmentsDir, `${id}.png`) }));
    await writeFile(join(attachmentsDir, `${id}.png`), id);
  }
  const images = join(sessionsDir, '_generated-images', session.id); await mkdir(images, { recursive: true });
  await writeFile(join(images, 'tool-1'), 'image');
  const events = createSessionEventStore({ sessionsDir });
  events.append(session, { type: 'session_snapshot', payload: { snapshot: { messages: session.messages } } });
  await save(session);
  const calls: string[] = []; const active = new Map();
  const deps: any = { sessionsDir, attachmentsDir, rootDir: root, activeProcesses: active,
    loadSession: (id: string) => JSON.parse(requireRead(join(sessionsDir, `${id}.json`))),
    stopRuntime: async () => { calls.push('stop'); },
    deleteNativeHistory: async (_s: any, targets: any[]) => { calls.push(...targets.map(t => `${t.agent}:${t.id}`)); },
    clearRuntimeSessionId: (s: any, { agent }: any) => { s.runtimeContexts[agent] = {}; if (agent === 'codex') s.codexThreadId = null; },
    saveSession: (s: any) => { requireWrite(join(sessionsDir, `${s.id}.json`), JSON.stringify(s)); },
    sessionEventStore: events,
    publish: (s: any) => {
      events.appendAndCommit(s, { type: 'session_snapshot', payload: { snapshot: { messages: s.messages } } }, () => deps.saveSession(s));
      calls.push('publish');
    },
  };
  deps.contextReset = createSessionContextReset(deps);
  const clearer = createSessionClearer(deps);
  try { await run({ root, sessionsDir, attachmentsDir, session, save, calls, deps, clearer, active }); }
  finally { await rm(root, { recursive: true, force: true }); }
}
import { readFileSync as requireRead, writeFileSync as requireWrite } from 'node:fs';

test('/clear 删除全部关联线程和独属资源，保留共享附件与会话配置、事件序号', async () => fixture(async f => {
  await f.clearer.clear('session-1');
  const saved = JSON.parse(await readFile(join(f.sessionsDir, 'session-1.json'), 'utf8'));
  assert.equal(saved.model, 'custom-model'); assert.equal(saved.reasoningEffort, 'high');
  assert.deepEqual(saved.messages, []); assert.equal(saved.title, '保留标题'); assert.equal(saved.cwd, f.root);
  assert.equal(saved.pendingThreadCarryover, undefined); assert.equal(saved.codexThreadId, null); assert.ok(saved.eventSequence > f.session.eventSequence);
  assert.deepEqual(f.calls, ['stop', 'codex:thread-old', 'codex:thread-other', 'publish']);
  await assert.rejects(access(join(f.attachmentsDir, 'owned.png')));
  await access(join(f.attachmentsDir, 'shared.png'));
  await assert.rejects(access(join(f.sessionsDir, '_generated-images', 'session-1')));
  const log = await readFile(join(f.sessionsDir, 'session-1.events.ndjson'), 'utf8');
  assert.ok(log.length < 1000); assert.equal(JSON.parse(log).type, 'session_checkpoint');
}));

test('原生删除失败保留消息与线程身份，支持再次重试且暴露原始原因', async () => fixture(async f => {
  const failure = new Error('native deletion failed');
  f.deps.deleteNativeHistory = async () => { throw failure; };
  await assert.rejects(f.clearer.clear('session-1'), error => error === failure);
  assert.equal(f.clearer.isClearing('session-1'), false);
  assert.equal(f.deps.loadSession('session-1').codexThreadId, 'thread-old');
  assert.equal(f.deps.loadSession('session-1').messages.length, 1);
  f.deps.deleteNativeHistory = async () => {};
  await f.clearer.clear('session-1');
  assert.equal(f.deps.loadSession('session-1').messages.length, 0);
}));

test('共享线程与活动任务在任何删除副作用之前拒绝', async () => fixture(async f => {
  await f.save({ id: 'session-2', codexThreadId: 'thread-other', messages: [] });
  await assert.rejects(f.clearer.clear('session-1'), /其他会话/);
  assert.deepEqual(f.calls, []);
  f.active.set('session-1', {});
  await assert.rejects(f.clearer.clear('session-1'), /正在处理/);
}));

test('清理期间标记互斥，拒绝重复清理；中途删除的会话不得复活', async () => fixture(async f => {
  let release: () => void;
  f.deps.deleteNativeHistory = () => new Promise<void>(resolve => { release = resolve; });
  const pending = f.clearer.clear('session-1');
  assert.equal(f.clearer.isClearing('session-1'), true);
  await assert.rejects(f.clearer.clear('session-1'), /清理/);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  await rm(join(f.sessionsDir, 'session-1.json'));
  release(); await assert.rejects(pending);
  await assert.rejects(access(join(f.sessionsDir, 'session-1.json')));
}));


test('损坏附件元数据或越界路径不得静默成功，保留正文用于重试', async () => fixture(async f => {
  const meta = join(f.attachmentsDir, 'owned.json');
  await writeFile(meta, '{broken');
  await assert.rejects(f.clearer.clear('session-1'), SyntaxError);
  assert.equal(f.deps.loadSession('session-1').messages.length, 1);
  const outside = join(f.root, 'project-code.ts'); await writeFile(outside, 'keep');
  await writeFile(meta, JSON.stringify({ path: outside }));
  await assert.rejects(f.clearer.clear('session-1'), /超出/);
  assert.equal(await readFile(outside, 'utf8'), 'keep');
}));

test('清理与实时同步分别返回结果，同步失败仍完成资源清理和日志压缩', async () => fixture(async f => {
  f.deps.publish = () => false;
  const result = await f.clearer.clear('session-1');
  assert.deepEqual(result, { synchronized: false });
  assert.deepEqual(f.deps.loadSession('session-1').messages, []);
  assert.equal(f.clearer.isClearing('session-1'), false);
  const log = await readFile(join(f.sessionsDir, 'session-1.events.ndjson'), 'utf8');
  assert.equal(JSON.parse(log).type, 'session_checkpoint');
}));

test('引用扫描逐个读取且跳过当前正文，错误带路径和原始原因', async () => fixture(async f => {
  const { inspectSharedHistory } = await import('../../srv/session-history-targets');
  await f.save({ id: 'session-3', messages: [{ content: 'large body', attachments: [{ id: 'other' }] }] });
  let inFlight = 0; let peak = 0; const files: string[] = [];
  const read = async (path: string) => {
    inFlight++; peak = Math.max(peak, inFlight); files.push(path);
    try { await new Promise(resolve => setImmediate(resolve)); return await readFile(path, 'utf8'); }
    finally { inFlight--; }
  };
  const summary = await inspectSharedHistory(f.sessionsDir, f.session, read);
  assert.equal(peak, 1); assert.equal(files.length, 2);
  assert.ok(files.every(file => !file.endsWith('session-1.json')));
  assert.deepEqual([...summary.sharedAttachments].sort(), ['other', 'shared']);
  assert.deepEqual(Object.keys(summary).sort(), ['sharedAttachments', 'targets']);
  await writeFile(join(f.sessionsDir, 'session-3.json'), 'broken');
  await assert.rejects(inspectSharedHistory(f.sessionsDir, f.session), (error: Error) =>
    error.message.includes('session-3.json') && error.cause instanceof SyntaxError);
}));

test('事件压缩失败独立于广播结果，保留已提交空历史并支持重试', async () => fixture(async f => {
  const failure = new Error('compact disk failure');
  const errors: any[] = [];
  f.deps.onPostCommitError = (id: string, error: unknown, stage: string) => errors.push({ id, error, stage });
  const events = f.deps.sessionEventStore;
  f.deps.sessionEventStore = { compact: () => { throw failure; } };
  const result = await f.clearer.clear('session-1');
  assert.deepEqual(result, { synchronized: true, maintenanceFailed: true });
  assert.deepEqual(f.deps.loadSession('session-1').messages, []);
  assert.deepEqual(errors, [{ id: 'session-1', error: failure, stage: 'afterCommit' }]);
  assert.equal(f.clearer.isClearing('session-1'), false);
  f.deps.sessionEventStore = events;
  assert.deepEqual(await f.clearer.clear('session-1'), { synchronized: true });
}));

test('广播抛错仍执行事件压缩，错误阶段保持 publish', async () => fixture(async f => {
  const errors: any[] = [];
  f.deps.onPostCommitError = (_id: string, error: unknown, stage: string) => errors.push({ error, stage });
  f.deps.publish = () => { throw new Error('broadcast failed'); };
  assert.deepEqual(await f.clearer.clear('session-1'), { synchronized: false });
  assert.equal(errors[0].stage, 'publish');
  const log = await readFile(join(f.sessionsDir, 'session-1.events.ndjson'), 'utf8');
  assert.equal(JSON.parse(log).type, 'session_checkpoint');
}));
