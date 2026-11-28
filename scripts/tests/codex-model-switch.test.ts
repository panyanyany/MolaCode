import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexAppServerManager } from '../../srv/codex-app-server';
import { FakeProcess } from './codex-app-server-fixture';

/** 真实 manager 协议集成，只替换外部进程；不能拿气泡标签证明模型切换。 */
function harness() {
  const proc = new FakeProcess();
  const original = proc.respond.bind(proc);
  proc.respond = message => {
    if (message.method === 'config/read') proc.emitLine({ id: message.id, result: { config: { model: 'configured-default' } } });
    else original(message);
  };
  const logs: any[] = [];
  const manager = createCodexAppServerManager({ spawnProcess: () => proc, plog: (level, event, details) => logs.push({ level, event, ...details }) });
  const session = { id: 'model-switch', cwd: '/tmp', model: 'gpt-6.1-sol', reasoningEffort: 'low' };
  const finish = () => proc.emitLine({ method: 'turn/completed', params: { turn: { id: `turn-${proc.turnCount}`, status: 'completed' } } });
  return { proc, logs, manager, session, finish, cleanup() { manager.closeAll(); proc.emit('close', 0, 'SIGTERM'); } };
}

test('同线程每轮显式覆盖模型，切回默认解析真实配置而非继承上一模型', async () => {
  const h = harness();
  try {
    await h.manager.startTurn(h.session, {}, 'first', 'one'); h.finish();
    h.session.model = 'gpt-6.2';
    await h.manager.startTurn(h.session, {}, 'second', 'two'); h.finish();
    h.session.model = '';
    await h.manager.startTurn(h.session, {}, 'default', 'three');
    const starts = h.proc.requests.filter(message => message.method === 'turn/start');
    assert.deepEqual(starts.map(message => message.params.model), ['gpt-6.1-sol', 'gpt-6.2', 'configured-default']);
    assert.deepEqual(starts.map(message => message.params.threadId), ['thread-1', 'thread-1', 'thread-1']);
    assert.equal(h.proc.requests.filter(message => message.method === 'thread/start').length, 1);
  } finally { h.cleanup(); }
});

test('发送时捕获模型与强度，排队/初始化期间菜单变化不改变本轮', async () => {
  const h = harness();
  try {
    const pending = h.manager.startTurn(h.session, {}, 'capture', 'one');
    h.session.model = 'gpt-6.2'; h.session.reasoningEffort = 'high';
    await pending;
    const start = h.proc.requests.find(message => message.method === 'turn/start');
    assert.equal(start.params.model, 'gpt-6.1-sol'); assert.equal(start.params.effort, 'low');
  } finally { h.cleanup(); }
});

test('运行中切换仅影响下一轮，追加请求不覆盖本轮模型', async () => {
  const h = harness();
  try {
    await h.manager.startTurn(h.session, {}, 'first', 'one');
    h.session.model = 'gpt-6.2';
    await h.manager.steer(h.session.id, 'append', 'append');
    assert.equal(h.proc.requests.filter(message => message.method === 'turn/start').length, 1);
    assert.ok(!('model' in h.proc.requests.find(message => message.method === 'turn/steer').params));
    h.finish(); await h.manager.startTurn(h.session, {}, 'next', 'two');
    assert.equal(h.proc.requests.filter(message => message.method === 'turn/start').at(-1).params.model, 'gpt-6.2');
  } finally { h.cleanup(); }
});

test('恢复原线程仍给新回合传模型；拒绝型号时保留原错误且不回退旧型号', async () => {
  const h = harness();
  try {
    const session = { ...h.session, codexThreadId: 'existing-thread', model: 'gpt-6.2' };
    const respond = h.proc.respond.bind(h.proc);
    h.proc.respond = message => {
      if (message.method === 'turn/start') h.proc.emitLine({ id: message.id, error: { code: -32000, message: 'model unavailable' } });
      else respond(message);
    };
    await assert.rejects(h.manager.startTurn(session, {}, 'start', 'one'), /model unavailable/);
    const calls = h.proc.requests.filter(message => message.method === 'turn/start');
    assert.equal(calls.length, 1); assert.equal(calls[0].params.model, 'gpt-6.2');
    assert.equal(calls[0].params.threadId, 'existing-thread');
    assert.ok(h.proc.requests.some(message => message.method === 'thread/resume' && message.params.excludeTurns === true));
    assert.ok(!h.proc.requests.some(message => message.method === 'thread/start'));
    assert.ok(h.logs.some(log => log.event === 'codex_turn_model_requested' && log.model === 'gpt-6.2'
      && log.threadId === 'existing-thread' && log.modelConfirmation === 'requested'));
  } finally { h.cleanup(); }
});

test('默认配置缺失时使用原生目录默认项；无法确认或读取失败必须报错', async () => {
  const { resolveCodexTurnModel } = await import('../../srv/codex-turn-model');
  const calls: string[] = [];
  const model = await resolveCodexTurnModel(null, '/project', async (method, params) => {
    calls.push(method);
    if (method === 'config/read') { assert.equal(params.cwd, '/project'); return { config: { model: null } }; }
    return params.cursor ? { data: [{ model: 'catalog-default', isDefault: true }] } : { data: [], nextCursor: 'next' };
  });
  assert.equal(model, 'catalog-default'); assert.deepEqual(calls, ['config/read', 'model/list', 'model/list']);
  await assert.rejects(resolveCodexTurnModel(null, '/project', async () => ({ config: {}, data: [] })), /无法确认/);
  const failure = new Error('config read original failure');
  await assert.rejects(resolveCodexTurnModel(null, '/project', async () => { throw failure; }), error => error === failure);
  await assert.rejects(resolveCodexTurnModel(null, '/project', async () => ({ config: {}, data: [], nextCursor: 'repeat' })), /repeated cursor/);
});

test('真实starter绑定的运行条目保持请求标签，菜单变化不改已有气泡元数据', async () => {
  const { createCodexTurnStarter } = await import('../../srv/codex-turn-starter');
  const h = harness(); const entries = new Map(); const snapshots: any[] = [];
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const starter = createCodexTurnStarter({ manager: h.manager, activeProcesses: entries,
    buildStreamingEntry: () => ({ sessionId: h.session.id }), writeActivityMarker() {},
    broadcastRunningSessionStart: (_session, entry) => snapshots.push({ model: entry.model, displayModel: entry.displayModel }),
    finalizeProcess: (_entry, _code, _signal, error) => assert.fail(error) });
  try {
    starter({ sessionEventAcks: new Map() }, h.session, {}, { text: 'start', clientMessageId: 'one', attachments: [] }, ready);
    h.session.model = 'gpt-6.2'; await started;
    const entry = entries.get(h.session.id);
    assert.equal(entry.model, 'gpt-6.1-sol'); assert.equal(entry.displayModel, 'gpt-6.1-sol（请求模型）');
    assert.equal(snapshots[0].displayModel, entry.displayModel);
    assert.equal(h.proc.requests.find(message => message.method === 'turn/start').params.model, entry.model);
    assert.ok(!entry.displayModel.includes('实际'));
  } finally { h.cleanup(); }
});

test('追加遇到已结束的turn新开回合仍沿用追加原轮模型，不偷用菜单新值', async () => {
  const h = harness();
  try {
    await h.manager.startTurn(h.session, {}, 'first', 'one');
    h.session.model = 'gpt-6.2'; h.session.reasoningEffort = 'high';
    h.proc.steerError = { code: 'TURN_ALREADY_COMPLETED', message: 'turn already completed' };
    await h.manager.steer(h.session.id, 'append', 'append');
    const calls = h.proc.requests.filter(message => message.method === 'turn/start');
    assert.equal(calls.length, 2); assert.equal(calls[1].params.model, 'gpt-6.1-sol');
    assert.equal(calls[1].params.effort, 'low');
  } finally { h.cleanup(); }
});

for (const mode of ['explicit', 'default', 'default-failure']) {
test(`runner→manager→runtime→双页广播及最终保存：${mode}`, { timeout: 10_000 }, async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { setupProcessRunner } = await import('../../srv/process-runner');
  const { createAgentRuntime } = await import('../../lib/agent-runtime.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-runner-'));
  const h = harness(); const activeProcesses = new Map(); const saved: any[] = [];
  let startReady!: () => void, doneReady!: () => void;
  const viewers = [0, 1].map(() => ({ readyState: 1, sessionEventAcks: new Map(), sent: [] as any[],
    send(raw: string) { this.sent.push(JSON.parse(raw)); } }));
  const wsSend = (viewer: any, message: any) => {
    if (viewer.sent) viewer.sent.push(message); else viewer.send?.(JSON.stringify(message));
    if (message.type === 'done') doneReady?.();
  };
  const session: any = { ...h.session, model: mode === 'explicit' ? h.session.model : '', cwd: root, agent: 'codex', messages: [] };
  const expectedModel = mode === 'explicit' ? 'gpt-6.1-sol' : 'configured-default';
  const runtime = createAgentRuntime({ wsSend, plog() {} });
  const runner = setupProcessRunner({ rootDir: root, sessionsDir: root, attachmentsDir: root,
    maxMessageAttachments: 4, initialHistoryCount: 12, activeProcesses, codexAppServer: h.manager,
    wsSessionMap: new Map(viewers.map(viewer => [viewer, session.id])), wsSend,
    loadSession: () => session, saveSession: (value: any) => saved.push(structuredClone(value)),
    sendSessionList() {}, getAuthenticatedClients: () => viewers, getProjects: () => [],
    getSessionAgent: () => 'codex', sessionModelLabel: () => session.model,
    buildSessionRuntimeMeta: () => ({}), buildSessionModelMeta: () => ({ model: session.model, displayModel: session.model }),
    resolveSessionDisplayModel: () => session.model, resolveSessionDisplayModelMeta: () => ({}),
    getRuntimeSessionId: () => session.codexThreadId,
    runtime: { processRuntimeEvent: runtime.processRuntimeEvent, buildCodexSpawnSpec: () => ({ cwd: root }) },
    plog() {}, sendNotification() {}, shouldSendTaskCompletionNotification: () => false,
    sessionEventStore: { appendAndCommit: (_session: any, event: any, commit: any) => {
      const stored = { ...event, sessionSeq: 1 }; commit(stored); return stored;
    } },
  });
  // manager 自身的协议日志是请求已经发出并取得原生turn身份的显式就绪点。
  const originalRespond = h.proc.respond.bind(h.proc);
  h.proc.respond = message => {
    if (mode === 'default-failure' && message.method === 'config/read') {
      h.proc.emitLine({ id: message.id, error: { code: -32000, message: 'config read integration failure' } });
    } else originalRespond(message);
    if (message.method === 'turn/start') queueMicrotask(() => startReady());
  };
  try {
    const started = new Promise<void>(resolve => { startReady = resolve; });
    const done = new Promise<void>(resolve => { doneReady = resolve; });
    runner.handleMessage(viewers[0], { sessionId: session.id, text: 'hello', clientMessageId: 'runner-one' });
    session.model = 'gpt-6.2';
    if (mode === 'default-failure') {
      await done;
      assert.ok(!h.proc.requests.some(message => message.method === 'turn/start'));
      assert.ok(!activeProcesses.has(session.id));
      assert.ok(saved.length > 0);
      assert.ok(!session.messages.some((message: any) => message.role === 'assistant'));
      for (const viewer of viewers) {
        assert.ok(viewer.sent.some(message => message.type === 'done'));
        assert.ok(viewer.sent.some(message => message.type === 'error' && message.message.includes('config read integration failure')));
      }
      assert.equal(session.model, 'gpt-6.2');
      return;
    }
    await started;
    const entry = activeProcesses.get(session.id);
    assert.equal(entry.model, expectedModel);
    assert.equal(h.proc.requests.find(message => message.method === 'turn/start').params.model, expectedModel);
    h.proc.emitLine({ method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: 'answer', delta: '完成本轮' } });
    h.finish(); await done;
    const assistant = session.messages.find((message: any) => message.role === 'assistant');
    assert.equal(assistant.model, expectedModel);
    assert.equal(assistant.displayModel, `${expectedModel}（请求模型）`);
    assert.equal(assistant.modelSource, 'requested');
    assert.ok(saved.some(value => value.messages.some((message: any) => message.displayModel === assistant.displayModel)));
    for (const viewer of viewers) {
      assert.ok(viewer.sent.some(message => message.type === 'done'));
      assert.ok(viewer.sent.some(message => JSON.stringify(message).includes(assistant.displayModel)));
    }
    assert.equal(session.model, 'gpt-6.2', '不应把下一轮的菜单选择写回旧值');
  } finally { h.cleanup(); fs.rmSync(root, { recursive: true, force: true }); }
});

}
