import assert from 'node:assert/strict';
import { FakeProcess } from './codex-app-server-fixture';
import test from 'node:test';

import { createCodexAppServerManager, createCodexTurnState } from '../../srv/codex-app-server';
import { createSessionContextReset } from '../../srv/session-context-reset';
import { createProcessMessageHandler } from '../../srv/process-message-handler';
import { createCodexTurnStarter } from '../../srv/codex-turn-starter';
import { markPendingTruncateEditCarryover, planTruncateSessionForEdit } from '../../srv/session-truncate-edit';

test('统一重置贯通发送和 app-server：只续接保留历史，新线程启动确认后消费标记', async () => {
  const processes: FakeProcess[] = [];
  const manager = createCodexAppServerManager({ spawnProcess: () => {
    const proc = new FakeProcess();
    proc.kill = signal => { queueMicrotask(() => proc.emit('close', 0, signal)); };
    processes.push(proc); return proc;
  } });
  let stored: any = { id: 'reset-integration', agent: 'codex', cwd: '/tmp', permissionMode: 'yolo', messages: [
    { role: 'user', content: 'KEEP_CONTEXT_123', clientMessageId: 'keep' },
    { role: 'user', content: 'REMOVED_SECRET_456', clientMessageId: 'remove' },
  ] };
  const activeProcesses = new Map();
  const viewer: any = { sent: [] };
  let confirmed!: () => void;
  const started = new Promise<void>(resolve => { confirmed = resolve; });
  const loadSession = () => structuredClone(stored);
  const saveSession = (session: any) => {
    stored = structuredClone(session);
    if (!stored.pendingThreadCarryover) confirmed();
  };
  const reset = createSessionContextReset({ activeProcesses, loadSession, saveSession,
    stopRuntime: session => manager.closeAndWait(session.id),
    clearRuntimeSessionId: session => { session.codexThreadId = null; session.runtimeContexts = {}; },
  });
  try {
    await manager.startTurn(stored, {}, 'REMOVED_SECRET_456', 'old');
    stored.codexThreadId = 'thread-1';
    await reset.run(stored.id, {
      prepare: session => planTruncateSessionForEdit(session.messages, { clientMessageId: 'remove' }),
      apply(session, plan) { session.messages = plan.messages; markPendingTruncateEditCarryover(session, plan.anchor); },
    });
    const starter = createCodexTurnStarter({ manager, activeProcesses,
      buildStreamingEntry: (_ws, session) => ({ sessionId: session.id }),
      writeActivityMarker: () => {}, broadcastRunningSessionStart: () => {},
      finalizeProcess: (_entry, _code, _signal, error) => assert.fail(error),
    });
    const handler = createProcessMessageHandler({
      activeProcesses, loadSession, saveSession, wsSessionMap: new Map(),
      pendingSlashCommands: new Map(), pendingCompactRetries: new Map(), maxMessageAttachments: 4,
      getSessionAgent: () => 'codex', getRuntimeSessionId: () => null,
      normalizeMessageAttachments: (items: any[]) => items, resolveMessageAttachments: (items: any[]) => items,
      wsSend: (_ws: any, msg: any) => viewer.sent.push(msg),
      broadcastSessionListForSession: () => {}, logReplyHistoryServer: () => {},
      buildSpawnSpecForAgent: () => ({}), runtimeConsumesPreparedInput: () => false,
      isSessionClearing: reset.isResetting, startCodexAppServerTurn: starter,
    } as any).handleMessage;
    handler(viewer, { sessionId: stored.id, text: 'EDITED_INPUT_789' });
    assert.ok(stored.pendingThreadCarryover, '异步启动确认前不能丢掉续接标记');
    await started;
    assert.equal(processes.length, 2);
    const methods = processes[1].requests.map(r => r.method);
    assert.ok(methods.includes('thread/start'));
    assert.ok(!methods.includes('thread/resume'));
    const inject = processes[1].requests.find(r => r.method === 'thread/inject_items');
    assert.ok(inject, '保留的站内历史应在新线程中注入');
    assert.deepEqual(inject.params.items.map((item: any) => item.content[0].text), ['KEEP_CONTEXT_123']);
    const input = processes[1].requests.find(r => r.method === 'turn/start').params.input[0].text;
    assert.equal(input, 'EDITED_INPUT_789');
    assert.doesNotMatch(JSON.stringify(inject.params.items), /REMOVED_SECRET_456/);
    assert.equal(stored.pendingThreadCarryover, undefined);
  } finally { await manager.closeAndWait(stored.id); }
});

test('CodexTurnState tracks one active turn and steer count', () => {
  const state = createCodexTurnState('session-1');
  state.setThread('thread-1');
  state.startTurn('turn-1');
  state.incrementSteer();

  assert.deepEqual(state.snapshot, {
    sessionId: 'session-1',
    threadId: 'thread-1',
    activeTurnId: 'turn-1',
    status: 'inProgress',
    generation: 1,
    pendingSteerCount: 1,
    connectionState: 'disconnected',
  });

  state.finishTurn();
  assert.equal(state.snapshot.activeTurnId, null);
  assert.equal(state.snapshot.status, 'completed');
  assert.equal(state.snapshot.pendingSteerCount, 0);
});

test('CodexTurnState ignores a duplicate turn start notification', () => {
  const state = createCodexTurnState('session-duplicate');

  state.startTurn('turn-1');
  state.startTurn('turn-1');

  assert.equal(state.snapshot.generation, 1);
  assert.equal(state.snapshot.activeTurnId, 'turn-1');
});

test('Codex app-server steers the active turn immediately', async () => {
  const fakeProcess = new FakeProcess();
  let spawnArgs: string[] = [];
  let spawnOptions: any = null;
  const manager = createCodexAppServerManager({
    codexPath: 'codex',
    spawnProcess: (_command: string, args: string[], options: any) => {
      spawnArgs = args;
      spawnOptions = options;
      return fakeProcess;
    },
  });
  const session = { id: 'session-1', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  const env = { PATH: '/bin', ONELEAF_API_KEY: 'oneleaf-secret' };
  await manager.startTurn(session, { cwd: '/tmp', env }, '开始任务', 'message-1');
  await manager.steer('session-1', '补充约束', 'steer-1');

  assert.equal(spawnOptions.cwd, '/tmp');
  assert.deepEqual(spawnOptions.env, env);
  assert.deepEqual(spawnArgs, ['app-server', '--listen', 'stdio://']);
  assert.deepEqual(fakeProcess.requests.map((request) => request.method), [
    'initialize',
    'initialized',
    'config/read',
    'thread/start',
    'turn/start',
    'turn/steer',
  ]);
  assert.equal(fakeProcess.requests.at(-1).params.expectedTurnId, 'turn-1');
  assert.equal(fakeProcess.requests.filter((request) => request.method === 'turn/start').length, 1);
  manager.close('session-1');
});

test('Codex app-server starts a new turn when the active turn has ended', async () => {
  const fakeProcess = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => fakeProcess });
  const session = { id: 'session-2', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始任务', 'message-2');
  fakeProcess.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  const result = await manager.steer('session-2', '太晚了', 'steer-2');

  assert.equal(result.fallback, true);
  assert.equal(result.turnId, 'turn-2');
  assert.equal(fakeProcess.requests.filter((request) => request.method === 'turn/start').length, 2);
  assert.equal(fakeProcess.requests.at(-1).params.input[0].text, '太晚了');
  manager.close('session-2');
});

test('新线程先逐角色注入历史，再启动只含本轮输入的回合', async () => {
  const fakeProcess = new FakeProcess();
  fakeProcess.notifyThreadStarted = true;
  const manager = createCodexAppServerManager({ spawnProcess: () => fakeProcess });
  const forwardedThreadEvents: any[] = [];
  manager.setHandlers({ onRuntimeEvent: (_state: any, event: any) => {
    if (event.type === 'thread.started') {
      assert.ok(fakeProcess.requests.some(request => request.method === 'turn/start'), '线程身份应在 turn/start 成功请求后才发布');
      forwardedThreadEvents.push(event);
    }
  } });
  const session = { id: 'carryover-order', cwd: '/tmp', codexThreadId: null };
  await manager.startRequest(session, {}, {
    text: 'CURRENT_INPUT', clientMessageId: 'carryover-current', attachments: [{ path: '/tmp/current.png' }],
    skills: [{ name: 'review', path: '/tmp/review' }],
    carryover: { messages: [
      { role: 'user', content: 'OLD_USER' }, { role: 'assistant', content: 'OLD_ASSISTANT' },
    ], fallbackText: 'OLD_USER\nOLD_ASSISTANT\nCURRENT_INPUT' },
  });
  const methods = fakeProcess.requests.map(request => request.method);
  assert.ok(methods.indexOf('thread/start') < methods.indexOf('thread/inject_items'));
  assert.ok(methods.indexOf('thread/inject_items') < methods.indexOf('turn/start'));
  const injected = fakeProcess.requests.find(request => request.method === 'thread/inject_items').params.items;
  assert.deepEqual(injected, [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'OLD_USER' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OLD_ASSISTANT' }] },
  ]);
  const input = fakeProcess.requests.find(request => request.method === 'turn/start').params.input;
  assert.equal(input[0].text, 'CURRENT_INPUT');
  assert.deepEqual(input.slice(1), [
    { type: 'localImage', path: '/tmp/current.png' }, { type: 'skill', name: 'review', path: '/tmp/review' },
  ]);
  assert.equal(input.some(item => item.text === 'OLD_USER' || item.text === 'OLD_ASSISTANT'), false);
  assert.equal(forwardedThreadEvents.length, 1);
  manager.close('carryover-order');
});

test('仅 method not found 使用完整 fallbackText，其余注入失败不启动或发布新线程', async () => {
  const fallbackProcess = new FakeProcess();
  fallbackProcess.injectError = { code: -32601, message: 'Method not found' };
  const fallbackManager = createCodexAppServerManager({ spawnProcess: () => fallbackProcess });
  await fallbackManager.startRequest({ id: 'carryover-fallback', cwd: '/tmp' }, {}, {
    text: 'CURRENT', clientMessageId: 'fallback', attachments: [{ path: '/tmp/file.txt' }],
    carryover: { messages: [{ role: 'user', content: 'OLD' }], fallbackText: 'OLD\nCURRENT\n/tmp/file.txt' },
  });
  assert.equal(fallbackProcess.requests.find(request => request.method === 'turn/start').params.input[0].text,
    'OLD\nCURRENT\n/tmp/file.txt');
  assert.ok(!fallbackProcess.requests.some(request => request.method === 'thread/delete'));
  fallbackManager.close('carryover-fallback');

  // 已有渠道 ID 但必须换线程时也要等到注入成功才允许写回新身份。
  for (const codexThreadId of [null, 'legacy']) {
    const failedProcess = new FakeProcess();
    failedProcess.notifyThreadStarted = true;
    failedProcess.injectError = { code: -32000, message: 'injection failed' };
    const failedManager = createCodexAppServerManager({ spawnProcess: () => failedProcess });
    const failedThreadEvents: any[] = [];
    failedManager.setHandlers({ onRuntimeEvent: (_state: any, event: any) => {
      if (event.type === 'thread.started') failedThreadEvents.push(event);
    } });
    await assert.rejects(failedManager.startRequest({ id: 'carryover-failed', cwd: '/tmp', codexThreadId },
      codexThreadId ? { threadReset: { reason: 'channel_changed' } } : {}, {
      text: 'CURRENT', clientMessageId: 'failed', attachments: [],
      carryover: { messages: [{ role: 'assistant', content: 'OLD' }], fallbackText: 'OLD\nCURRENT' },
    }), /injection failed/);
    const methods = failedProcess.requests.map(request => request.method);
    assert.ok(!methods.includes('thread/delete'));
    assert.ok(!methods.includes('turn/start'));
    assert.equal(failedThreadEvents.length, 0, '注入失败的孤立线程身份不能持久化');
    assert.equal(failedManager.getState('carryover-failed'), null);
  }
});

test('已有线程恢复时不注入续接历史', async () => {
  const fakeProcess = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => fakeProcess });
  await manager.startRequest({ id: 'carryover-resume', cwd: '/tmp', codexThreadId: 'thread-existing' }, {}, {
    text: 'CURRENT', clientMessageId: 'resume', attachments: [],
    carryover: { messages: [{ role: 'user', content: 'OLD' }], fallbackText: 'OLD\nCURRENT' },
  });
  const methods = fakeProcess.requests.map(request => request.method);
  assert.ok(methods.includes('thread/resume'));
  assert.ok(!methods.includes('thread/inject_items'));
  assert.equal(fakeProcess.requests.find(request => request.method === 'turn/start').params.input[0].text, 'CURRENT');
  manager.close('carryover-resume');
});

test('内存中已存在的线程即使会话缺少线程 ID 也不注入', async () => {
  const fakeProcess = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => fakeProcess });
  const session = { id: 'carryover-memory-thread', cwd: '/tmp' };
  await manager.startTurn(session, {}, 'FIRST_TURN', 'first');
  fakeProcess.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  await manager.startRequest(session, {}, {
    text: 'CURRENT', clientMessageId: 'second', attachments: [],
    carryover: { messages: [{ role: 'user', content: 'OLD' }], fallbackText: 'OLD\nCURRENT' },
  });
  const methods = fakeProcess.requests.map(request => request.method);
  assert.equal(methods.filter(method => method === 'thread/start').length, 1);
  assert.ok(!methods.includes('thread/inject_items'));
  assert.equal(fakeProcess.requests.filter(request => request.method === 'turn/start').at(-1).params.input[0].text, 'CURRENT');
  manager.close(session.id);
});

test('显式 threadReset 丢弃旧 ID 和同签名内存线程后新建并注入', async () => {
  const processes: FakeProcess[] = [];
  const manager = createCodexAppServerManager({ spawnProcess: () => {
    const proc = new FakeProcess();
    proc.kill = signal => { queueMicrotask(() => proc.emit('close', 0, signal)); };
    processes.push(proc);
    return proc;
  } });
  const session = { id: 'carryover-reset', cwd: '/tmp', codexThreadId: 'old-thread',
    runtimeContexts: { claude: { runtimeId: 'claude-thread' }, codex: { runtimeId: 'old-thread' } } };
  await manager.startTurn(session, { providerSignature: 'same' }, 'OLD_THREAD_TURN', 'old-turn');
  processes[0].emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  await manager.startRequest(session, { providerSignature: 'same', threadReset: { reason: 'channel_changed' } }, {
    text: 'CURRENT', clientMessageId: 'reset-send', attachments: [],
    carryover: { messages: [{ role: 'assistant', content: 'CARRYOVER' }], fallbackText: 'CARRYOVER\nCURRENT' },
  });
  assert.equal(processes.length, 2);
  assert.ok(processes[0].requests.some(request => request.method === 'thread/resume'));
  const newMethods = processes[1].requests.map(request => request.method);
  assert.ok(newMethods.includes('thread/start'));
  assert.ok(!newMethods.includes('thread/resume'));
  assert.ok(newMethods.includes('thread/inject_items'));
  assert.equal(session.codexThreadId, 'old-thread', 'Codex runtime ID only changes through the existing thread.started persistence event');
  assert.equal(session.runtimeContexts.claude.runtimeId, 'claude-thread', '其他渠道 runtime ID 不变');
  manager.close(session.id);
});

test('channel_changed 后的迟到 steer 复用已清除 threadReset 的规格启动第二回合', async () => {
  const fakeProcess = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => fakeProcess });
  const session = { id: 'carryover-late-steer', cwd: '/tmp', codexThreadId: 'old-thread' };
  const runtimeSpec = { providerSignature: 'changed', threadReset: { reason: 'channel_changed' } };

  await manager.startRequest(session, runtimeSpec, {
    text: 'FIRST_TURN', clientMessageId: 'first-turn', attachments: [],
    carryover: { messages: [{ role: 'user', content: 'OLD_HISTORY' }], fallbackText: 'OLD_HISTORY\nFIRST_TURN' },
  });
  assert.equal(runtimeSpec.threadReset.reason, 'channel_changed', '调用方规格保持原样');
  fakeProcess.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  const result = await manager.steer(session.id, 'LATE_STEER', 'late-steer');

  assert.equal(result.fallback, true);
  assert.equal(result.turnId, 'turn-2');
  assert.equal(fakeProcess.requests.filter(request => request.method === 'thread/start').length, 1,
    '迟到追加只启动新回合，不再次创建线程');
  assert.equal(fakeProcess.requests.filter(request => request.method === 'thread/inject_items').length, 1,
    '历史只注入首次新线程');
  const turns = fakeProcess.requests.filter(request => request.method === 'turn/start');
  assert.equal(turns.length, 2);
  assert.equal(turns[1].params.input[0].text, 'LATE_STEER');
  manager.close(session.id);
});

test('Codex app-server applies changed reasoning effort on the next turn only', async () => {
  const fakeProcess = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => fakeProcess });
  const session = { id: 'session-effort', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null, reasoningEffort: 'high' };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '第一轮', 'message-effort-1');
  // 模拟运行中保存新强度；正在进行的请求已经发出，不能被改写。
  session.reasoningEffort = 'low';
  fakeProcess.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '第二轮', 'message-effort-2');

  const turnRequests = fakeProcess.requests.filter((request) => request.method === 'turn/start');
  assert.deepEqual(turnRequests.map((request) => request.params.effort), ['high', 'low']);
  manager.close('session-effort');
});

test('Codex app-server ignores a stale completion after a new turn starts', async () => {
  const fakeProcess = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => fakeProcess });
  const session = { id: 'session-stale-completion', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始任务', 'message-stale-completion');
  fakeProcess.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  await manager.steer('session-stale-completion', '续接任务', 'steer-stale-completion');
  fakeProcess.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });

  assert.equal(manager.getState('session-stale-completion').turnState.snapshot.activeTurnId, 'turn-2');
  manager.close('session-stale-completion');
});

test('Codex app-server synchronizes entry identity before completing a fallback turn', async () => {
  const fakeProcess = new FakeProcess();
  const completed: string[] = [];
  const manager = createCodexAppServerManager({
    spawnProcess: () => fakeProcess,
    onTurnCompleted: (_state, event) => completed.push(event.turn_id),
  });
  const session = { id: 'session-fallback-completion', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始任务', 'message-fallback-completion');
  fakeProcess.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  await manager.steer('session-fallback-completion', '续接任务', 'steer-fallback-completion');
  fakeProcess.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-2', status: 'completed' } } });

  assert.deepEqual(completed, ['turn-1', 'turn-2']);
  assert.equal(manager.getState('session-fallback-completion').turnState.snapshot.activeTurnId, null);
  manager.close('session-fallback-completion');
});

test('Codex app-server ignores stale item events from an older turn', async () => {
  const fakeProcess = new FakeProcess();
  const runtimeEvents: any[] = [];
  const manager = createCodexAppServerManager({
    spawnProcess: () => fakeProcess,
    onRuntimeEvent: (_state, event) => runtimeEvents.push(event),
  });
  const session = { id: 'session-stale-item', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始任务', 'message-stale-item');
  fakeProcess.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  await manager.steer('session-stale-item', '续接任务', 'steer-stale-item');
  const runtimeEventCountAfterFallback = runtimeEvents.length;
  fakeProcess.emitLine({ method: 'turn/started', params: { turnId: 'turn-1', turn: { id: 'turn-1' } } });
  fakeProcess.emitLine({ method: 'item/started', params: { turnId: 'turn-1', item: { id: 'old-item', type: 'commandExecution' } } });

  const lateEvents = runtimeEvents.slice(runtimeEventCountAfterFallback);
  assert.equal(lateEvents.some((event) => event.type === 'turn.started' && event.turn_id === 'turn-1'), false);
  assert.equal(lateEvents.some((event) => event.item?.id === 'old-item'), false);
  manager.close('session-stale-item');
});

test('Codex app-server ignores item events without a turn owner', async () => {
  const fakeProcess = new FakeProcess();
  const runtimeEvents: any[] = [];
  const manager = createCodexAppServerManager({
    spawnProcess: () => fakeProcess,
    onRuntimeEvent: (_state, event) => runtimeEvents.push(event),
  });
  const session = { id: 'session-unowned-item', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始任务', 'message-unowned-item');
  const eventCount = runtimeEvents.length;
  fakeProcess.emitLine({ method: 'item/started', params: { item: { id: 'unknown-item', type: 'commandExecution' } } });
  fakeProcess.emitLine({ method: 'item/agentMessage/delta', params: { itemId: 'unknown-delta', delta: '不应进入当前 turn' } });

  assert.equal(runtimeEvents.length, eventCount);
  manager.close('session-unowned-item');
});

test('Codex app-server does not fallback for non-terminal steer errors', async () => {
  const fakeProcess = new FakeProcess();
  fakeProcess.steerError = { code: 'INVALID_REQUEST', message: '参数无效' };
  const manager = createCodexAppServerManager({ spawnProcess: () => fakeProcess });
  const session = { id: 'session-invalid-steer', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始任务', 'message-invalid-steer');
  await assert.rejects(manager.steer('session-invalid-steer', '错误追加', 'steer-invalid'), /参数无效/);
  assert.equal(fakeProcess.requests.filter((request) => request.method === 'turn/start').length, 1);
  manager.close('session-invalid-steer');
});

test('Codex app-server keeps steering requests in the active turn', async () => {
  const fakeProcess = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => fakeProcess });
  const session = { id: 'session-failed-queue', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始任务', 'message-failed-queue');
  await manager.steer('session-failed-queue', '追加一', 'steer-failed-1');
  await manager.steer('session-failed-queue', '追加二', 'steer-failed-2');
  await new Promise((resolve) => setImmediate(resolve));
  const state = manager.getState('session-failed-queue');
  assert.equal(state.turnState.snapshot.pendingSteerCount, 0);
  assert.deepEqual(
    fakeProcess.requests.filter((request) => request.method === 'turn/steer').map((request) => request.params.input[0].text),
    ['追加一', '追加二'],
  );
  manager.close('session-failed-queue');
});

test('Codex app-server forwards yolo permissions when resuming a thread', async () => {
  const fakeProcess = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => fakeProcess });
  const session = { id: 'session-resume-yolo', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: 'thread-existing' };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '恢复任务', 'message-resume-yolo');

  const resumeRequest = fakeProcess.requests.find((request) => request.method === 'thread/resume');
  assert.deepEqual(resumeRequest.params, {
    threadId: 'thread-existing',
    excludeTurns: true,
    cwd: '/tmp',
    model: null,
    sandbox: 'danger-full-access',
    approvalPolicy: 'never',
  });
  manager.close('session-resume-yolo');
});

test('Codex app-server serializes rapid steer requests without creating turns', async () => {
  const fakeProcess = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => fakeProcess });
  const session = { id: 'session-rapid-steer', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始任务', 'message-rapid');
  const first = manager.steer('session-rapid-steer', '追加一', 'steer-1');
  const second = manager.steer('session-rapid-steer', '追加二', 'steer-2');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fakeProcess.requests.filter((request) => request.method === 'turn/start').length, 1);
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fakeProcess.requests.filter((request) => request.method === 'turn/start').length, 1);
  assert.equal(fakeProcess.requests.filter((request) => request.method === 'turn/steer').length, 2);
  assert.equal(fakeProcess.requests.filter((request) => request.method === 'turn/steer')[0].params.input[0].text, '追加一');
  await second;
  assert.equal(fakeProcess.requests.filter((request) => request.method === 'turn/start').length, 1);
  assert.equal(fakeProcess.requests.at(-1).params.input[0].text, '追加二');
  manager.close('session-rapid-steer');
});

test('Codex app-server forwards turn usage and failure details to completion handlers', async () => {
  const fakeProcess = new FakeProcess();
  const completed: any[] = [];
  const manager = createCodexAppServerManager({
    spawnProcess: () => fakeProcess,
    onTurnCompleted: (_state, event) => completed.push(event),
  });
  const session = { id: 'session-3', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始任务', 'message-3');
  fakeProcess.emitLine({
    method: 'turn/completed',
    params: {
      turn: {
        id: 'turn-1',
        status: 'failed',
        error: { message: '模型请求失败' },
        usage: { input_tokens: 12, output_tokens: 4 },
      },
    },
  });

  assert.deepEqual(completed, [{
    type: 'turn.completed',
    turn_id: 'turn-1',
    status: 'failed',
    error: { message: '模型请求失败' },
    usage: { input_tokens: 12, output_tokens: 4 },
  }]);
  manager.close('session-3');
});

test('Codex app-server does not report an expected clean close as a task failure', async () => {
  const fakeProcess = new FakeProcess();
  const errors: Error[] = [];
  const manager = createCodexAppServerManager({
    spawnProcess: () => fakeProcess,
    onProcessError: (_state, error) => errors.push(error),
  });
  const session = { id: 'session-clean-close', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始任务', 'message-clean-close');
  manager.close(session.id);
  fakeProcess.emit('close', 0, null);

  assert.equal(errors.length, 0);
  assert.deepEqual(fakeProcess.killSignals, ['SIGTERM']);
});

test('Codex app-server reports an unexpected close while a turn is active', async () => {
  const fakeProcess = new FakeProcess();
  const errors: Error[] = [];
  const manager = createCodexAppServerManager({
    spawnProcess: () => fakeProcess,
    onProcessError: (_state, error) => errors.push(error),
  });
  const session = { id: 'session-unexpected-close', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始任务', 'message-unexpected-close');
  fakeProcess.emit('close', 0, null);

  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exited \(0\)/);
  assert.equal((errors[0] as any).exitCode, 0);
  manager.close(session.id);
});

test('Codex app-server reports an error only once when error is followed by close', async () => {
  const fakeProcess = new FakeProcess();
  const errors: Error[] = [];
  const manager = createCodexAppServerManager({
    spawnProcess: () => fakeProcess,
    onProcessError: (_state, error) => errors.push(error),
  });
  const session = { id: 'session-error-close', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始任务', 'message-error-close');
  fakeProcess.emit('error', new Error('stdio disconnected'));
  fakeProcess.emit('close', 1, null);

  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, 'stdio disconnected');
});

test('Codex app-server starts a fresh thread after clear closes the old runtime', async () => {
  const fakeProcess = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => fakeProcess });
  const session = { id: 'session-clear', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '旧历史', 'message-old');
  session.codexThreadId = 'thread-1';
  manager.close(session.id);
  session.codexThreadId = null;
  fakeProcess.emit('close', 0, 'SIGTERM');
  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '新请求', 'message-new');

  const methods = fakeProcess.requests.map((request) => request.method);
  assert.equal(methods.filter((method) => method === 'thread/start').length, 2);
  assert.equal(methods.filter((method) => method === 'thread/resume').length, 0);
  assert.equal(fakeProcess.requests.at(-1).params.input[0].text, '新请求');
  manager.close(session.id);
});

test('Codex 原生清理等待旧进程退出，维护连接不建立或恢复模型线程', async () => {
  const processes: FakeProcess[] = [];
  const manager = createCodexAppServerManager({ spawnProcess: () => {
    const proc = new FakeProcess();
    const respond = proc.respond.bind(proc);
    proc.respond = message => {
      if (message.method === 'thread/delete') proc.emitLine({ id: message.id, result: {} });
      else respond(message);
    };
    proc.kill = signal => { proc.killSignals.push(signal || ''); queueMicrotask(() => proc.emit('close', 0, signal)); };
    processes.push(proc); return proc;
  } });
  const session = { id: 'clear-native', cwd: '/tmp', codexThreadId: 'thread-1' };
  await manager.startTurn(session, {}, 'old', 'message-old');
  await manager.deleteThreads(session, ['thread-1', 'thread-2']);
  assert.equal(processes.length, 2);
  assert.deepEqual(processes[0].killSignals, ['SIGTERM']);
  assert.deepEqual(processes[1].requests.map(r => r.method), ['initialize', 'initialized', 'thread/delete', 'thread/delete']);
  assert.deepEqual(processes[1].killSignals, ['SIGTERM']);
  assert.equal(manager.getState(session.id), null);
});

test('Codex 后台 Outbox 删除旧线程时使用隔离维护连接，不干扰同会话新开启的活跃回合', async () => {
  const processes: FakeProcess[] = [];
  const manager = createCodexAppServerManager({ spawnProcess: () => {
    const proc = new FakeProcess();
    const respond = proc.respond.bind(proc);
    proc.respond = message => {
      if (message.method === 'thread/delete') proc.emitLine({ id: message.id, result: {} });
      else respond(message);
    };
    proc.kill = signal => { proc.killSignals.push(signal || ''); queueMicrotask(() => proc.emit('close', 0, signal)); };
    processes.push(proc); return proc;
  } });
  const activeSession = { id: 'reused-session', cwd: '/tmp', codexThreadId: 'thread-new' };
  await manager.startTurn(activeSession, {}, 'new prompt', 'message-new');
  // 后台回收同一会话清空前遗留的旧线程 thread-old，绝不能杀掉正在运行的新回合进程。
  await manager.deleteThreads({ id: 'reused-session', cwd: '/tmp' }, ['thread-old']);
  assert.equal(processes.length, 2);
  assert.deepEqual(processes[0].killSignals, []);
  assert.notEqual(manager.getState('reused-session'), null);
  assert.deepEqual(processes[1].requests.map(r => r.method), ['initialize', 'initialized', 'thread/delete']);
  assert.deepEqual(processes[1].killSignals, ['SIGTERM']);
  manager.closeAll();
});

test('Codex app-server preserves a non-zero exit code and signal', async () => {
  const fakeProcess = new FakeProcess();
  const errors: Error[] = [];
  const manager = createCodexAppServerManager({
    spawnProcess: () => fakeProcess,
    onProcessError: (_state, error) => errors.push(error),
  });
  const session = { id: 'session-signal-close', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };

  await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始任务', 'message-signal-close');
  fakeProcess.emit('close', 1, 'SIGTERM');

  assert.equal(errors.length, 1);
  assert.equal((errors[0] as any).exitCode, 1);
  assert.equal((errors[0] as any).signal, 'SIGTERM');
  assert.match(errors[0].message, /exited \(1, SIGTERM\)/);
  manager.close(session.id);
});

// 回归：文字完成后发送图片必须复用进程与线程，不能另起 exec resume 抢写入锁。
test('Codex image turn reuses the text thread and forwards local images', async () => {
  const proc = new FakeProcess();
  let spawns = 0;
  const manager = createCodexAppServerManager({ spawnProcess: () => { spawns += 1; return proc; } });
  const session = { id: 'session-image', codexThreadId: 'existing-thread', cwd: '/tmp' };
  try {
    await manager.startTurn(session, {}, '文字', 'text-id');
    proc.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    await manager.startTurn(session, {}, '看图片', 'image-id', [{ path: '/tmp/a.png' }, { path: '/tmp/b.jpg' }]);
    assert.equal(spawns, 1);
    assert.equal(proc.requests.filter((r) => r.method === 'thread/resume').length, 1);
    assert.deepEqual(proc.requests.at(-1).params.input, [
      { type: 'text', text: '看图片', textElements: [] },
      { type: 'localImage', path: '/tmp/a.png' },
      { type: 'localImage', path: '/tmp/b.jpg' },
    ]);
    proc.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-2', status: 'completed' } } });
    await manager.startTurn(session, {}, '', 'image-only-id', [{ path: '/tmp/a.png' }]);
    assert.deepEqual(proc.requests.at(-1).params.input, [{ type: 'localImage', path: '/tmp/a.png' }]);
  } finally {
    manager.close(session.id);
  }
});

// 切换时必须等旧进程 close；绑定条目必须指向真正执行新请求的进程。
test('provider switch waits for exit and binds the replacement process', async () => {
  const oldProc = new FakeProcess();
  const newProc = new FakeProcess();
  const processes = [oldProc, newProc];
  let spawns = 0;
  const manager = createCodexAppServerManager({ spawnProcess: () => processes[spawns++] });
  const session = { id: 'switch-wait', cwd: '/tmp', codexThreadId: 'thread-1' };
  await manager.startTurn(session, { providerSignature: 'A' }, '旧消息', 'old');
  oldProc.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  let bound: any;
  const pending = manager.startRequest(session, { providerSignature: 'B' }, {
    text: '新图片', clientMessageId: 'new', attachments: [{ path: '/tmp/new.png' }],
  }, (state: any) => { bound = state.proc; state.entry = { proc: state.proc }; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spawns, 1);
  assert.equal(bound, undefined);
  oldProc.emit('close', 0, 'SIGTERM');
  await pending;
  assert.equal(bound, newProc);
  assert.equal(manager.getState(session.id).entry.proc, newProc);
  // 旧实例的迟到事件不能删除新实例。
  oldProc.emit('close', 0, 'SIGTERM');
  assert.equal(manager.getState(session.id).proc, newProc);
  manager.close(session.id);
});

// 初始化期间取消：即使 initialize 已发送，也不能继续恢复线程或启动回合。
test('cancelled preparation never sends a turn after initialization completes', async () => {
  const proc = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  const session = { id: 'cancel-prepared', cwd: '/tmp' };
  const entry = { codexStartCancelled: false };
  const pending = manager.startRequest(session, {}, { text: '取消', clientMessageId: 'cancel', attachments: [] },
    (state: any) => { state.entry = entry; entry.codexStartCancelled = true; });
  await assert.rejects(pending, /startup cancelled/);
  assert.equal(proc.requests.some((r) => r.method === 'turn/start' || r.method === 'thread/start'), false);
  assert.deepEqual(proc.killSignals, ['SIGTERM']);
  proc.emit('close', 0, 'SIGTERM');
});

// 创建进程失败要保留原异常，不能标记为不支持并使用第二条执行路径。
test('spawn failure preserves its code and stack', async () => {
  const error = Object.assign(new Error('spawn rejected'), { code: 'EACCES' });
  const manager = createCodexAppServerManager({ spawnProcess: () => { throw error; } });
  await assert.rejects(manager.startRequest({ id: 'spawn-fail' }, {}, {
    text: '图片', clientMessageId: 'spawn-fail', attachments: [{ path: '/tmp/a.png' }],
  }), (actual: unknown) => actual === error);
});

test('Codex 收尾后的文本和子回合活动不会转发到已结束回合', async () => {
  const proc = new FakeProcess();
  const events: any[] = [];
  const manager = createCodexAppServerManager({ spawnProcess: () => proc, onRuntimeEvent: (_state, event) => events.push(event) });
  const session = { id: 'finished-turn', cwd: '/tmp', permissionMode: 'yolo', codexThreadId: null };
  try {
    await manager.startTurn(session, { cwd: '/tmp', env: process.env }, '开始', 'start');
    proc.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    const count = events.length;
    proc.emitLine({ method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: 'late', delta: '旧回复' } });
    proc.emitLine({ method: 'turn/started', params: { turn: { id: 'child' } } });
    proc.emitLine({ method: 'item/agentMessage/delta', params: { turnId: 'child', itemId: 'child-late', delta: '子回合回复' } });
    assert.equal(events.length, count);
  } finally { manager.close(session.id); }
});

test('生产运行活动投影记录回合关联并沿用助手发送身份', async () => {
  const { setupRuntimeServices } = await import('../../srv/runtime-services');
  const logs: Array<{ name: string; record: { turnId?: string; activeTurnId?: string } }> = [];
  const frames: Array<{ type: string; messageId: string }> = [];
  const { runtime } = setupRuntimeServices({
    plog: (_level: string, name: string, record: { turnId?: string; activeTurnId?: string }) => logs.push({ name, record }),
  });
  const entry = {
    agent: 'codex', sessionId: 's', codexTurnId: 'turn-1', toolCalls: [], segments: [],
    sendRuntimeMessage: (frame: { type: string }) => frames.push({ ...frame, messageId: 'answer-1' }),
  };
  runtime.processRuntimeEvent(entry, {
    type: 'item.started', turn_id: 'turn-1', item: { id: 'subactivity', type: 'subAgentActivity' },
  }, 's', {});
  const sample = logs.find(log => log.name === 'runtime_activity_unknown');
  assert.equal(sample?.record.turnId, 'turn-1');
  assert.equal(sample?.record.activeTurnId, 'turn-1');
  assert.deepEqual(frames.map(({ type, messageId }) => ({ type, messageId })), [
    { type: 'tool_start', messageId: 'answer-1' },
    { type: 'runtime_activity', messageId: 'answer-1' },
  ]);
});

for (const responseFirst of [true, false]) {
  test(`同步处理启动回执与终态时保持原回合归属（回执先到：${responseFirst}）`, async () => {
    const proc = new FakeProcess();
    const respond = proc.respond.bind(proc);
    proc.respond = (request) => {
      if (request.method !== 'turn/start') { respond(request); return; }
      const receipt = { id: request.id, result: { turn: { id: 'turn-1' } } };
      if (responseFirst) proc.emitLine(receipt);
      proc.emitLine({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
      proc.emitLine({ method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: 'answer', delta: '正常' } });
      proc.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
      if (!responseFirst) proc.emitLine(receipt);
    };
    const forwarded: string[] = [];
    const manager = createCodexAppServerManager({ spawnProcess: () => proc, onRuntimeEvent: (_state, event) => {
      if (event.item) forwarded.push(event.item.id);
    } });
    const session = { id: 'immediate-terminal', cwd: '/tmp', codexThreadId: null };
    try {
      await manager.startTurn(session, {}, '开始', 'start');
      proc.emitLine({ method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: 'late', delta: '旧正文' } });
      assert.deepEqual(forwarded, ['answer']);
    } finally { manager.close(session.id); }
  });
}
