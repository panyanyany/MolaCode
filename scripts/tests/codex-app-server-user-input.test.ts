import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexAppServerManager } from '../../srv/codex-app-server';
import { FakeProcess } from './codex-app-server-fixture';
import { handleCodexUserInputRequest } from '../../srv/codex-user-input-protocol';
import { createCodexUserInput } from '../../srv/codex-user-input';
import { BLOCKING_USER_INPUT_TOOL_NAME } from '../../srv/codex-blocking-tool';

const question = { threadId: 'thread-1', turnId: 'turn-1', itemId: 'ask-fault',
  questions: [{ id: 'q', header: '问题', question: '继续吗？' }] };

test('普通新线程注册阻塞工具，权限和模式保持；旧线程只恢复不偷偷重建', async () => {
  for (const [mode, sandbox, approvalPolicy] of [['default', 'workspace-write', 'on-request'],
    ['yolo', 'danger-full-access', 'never'], ['plan', 'read-only', 'on-request']]) {
    const proc = new FakeProcess(); const manager = createCodexAppServerManager({ spawnProcess: () => proc });
    try {
      await manager.startTurn({ id: 'tool-registration', cwd: '/tmp', permissionMode: mode }, {}, '开始', 'm');
      const start = proc.requests.find(request => request.method === 'thread/start');
      assert.equal(start.params.dynamicTools[0].name, BLOCKING_USER_INPUT_TOOL_NAME);
      assert.equal(start.params.sandbox, sandbox); assert.equal(start.params.approvalPolicy, approvalPolicy);
      assert.equal('developerInstructions' in start.params, false);
      assert.equal('collaborationMode' in proc.requests.find(request => request.method === 'turn/start').params, false);
    } finally { manager.close('tool-registration'); }
  }
  const proc = new FakeProcess(); const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  try {
    await manager.startTurn({ id: 'old-thread', cwd: '/tmp', codexThreadId: 'saved-thread' }, {}, '开始', 'm');
    const resume = proc.requests.find(request => request.method === 'thread/resume');
    assert.equal(resume.params.threadId, 'saved-thread');
    assert.equal('dynamicTools' in resume.params, false);
    assert.equal(proc.requests.some(request => ['thread/start', 'thread/fork'].includes(request.method)), false);
  } finally { manager.close('old-thread'); }
});

test('真实动态 RPC 回原ID，完成携带的秘密答案不进入运行时轨迹或问题广播', async () => {
  const proc = new FakeProcess(); const events: any[] = []; const changes: any[] = []; const logs: any[] = [];
  const manager = createCodexAppServerManager({ spawnProcess: () => proc,
    onRuntimeEvent: (_state: any, event: any) => events.push(event), plog: (...args: any[]) => logs.push(args) });
  manager.setHandlers({ onUserInputChanged: (_state: any, requests: any[]) => changes.push(requests) });
  try {
    await manager.startTurn({ id: 'dynamic-rpc', cwd: '/tmp' }, {}, '开始', 'm');
    const item = { type: 'dynamicToolCall', id: 'call-qa', namespace: null, tool: BLOCKING_USER_INPUT_TOOL_NAME,
      arguments: { questions: [{ id: 'key', header: '密码', question: '请确认', isSecret: true }] }, contentItems: null };
    proc.emitLine({ method: 'item/started', params: { threadId: 'thread-1', turnId: 'turn-1', item } });
    proc.emitLine({ id: 721, method: 'item/tool/call', params: { threadId: 'thread-1', turnId: 'turn-1', callId: item.id,
      namespace: item.namespace, tool: item.tool, arguments: item.arguments } });
    const request = manager.getUserInputRequests('dynamic-rpc')[0];
    assert.ok(request); assert.equal(request.isBlocking, true); assert.equal(request.status, 'pending');
    assert.equal(proc.requests.some(reply => reply.id === 721), false);
    manager.answerUserInput('dynamic-rpc', request.requestId, { key: { answers: ['PRIVATE_DYNAMIC_ANSWER'] } });
    const response = proc.requests.at(-1);
    assert.equal(response.id, 721); assert.equal(response.result.success, true);
    assert.ok(response.result.contentItems[0].text.includes('PRIVATE_DYNAMIC_ANSWER'));
    proc.emitLine({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1',
      item: { ...item, status: 'completed', contentItems: response.result.contentItems, success: true } } });
    assert.equal(manager.getUserInputRequests('dynamic-rpc')[0].status, 'answered');
    assert.equal(events.some(event => event.item?.tool === BLOCKING_USER_INPUT_TOOL_NAME), false);
    assert.ok(!JSON.stringify({ events, changes, logs }).includes('PRIVATE_DYNAMIC_ANSWER'));
    proc.emitLine({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1',
      item: { ...item, id: 'other-tool', tool: 'unrelated_tool', contentItems: [{ type: 'inputText', text: 'OTHER_RESULT' }] } } });
    assert.ok(JSON.stringify(events).includes('OTHER_RESULT'));
  } finally { manager.close('dynamic-rpc'); }
});

test('问题级停止绑定原任务；接受中断不等于结束，重复和迟到点击均无效', async () => {
  const proc = new FakeProcess(); const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  try {
    await manager.startTurn({ id: 'bound-stop', cwd: '/tmp' }, {}, '开始', 'm');
    proc.emitLine({ id: 722, method: 'item/tool/requestUserInput', params: { ...question, isBlocking: true, autoResolutionMs: null } });
    const request = manager.getUserInputRequests('bound-stop')[0];
    assert.throws(() => manager.stopUserInput('bound-stop', request.requestId, 'thread-1', 'old-turn'));
    const pending = manager.stopUserInput('bound-stop', request.requestId, 'thread-1', 'turn-1');
    assert.throws(() => manager.stopUserInput('bound-stop', request.requestId, 'thread-1', 'turn-1'));
    const interrupt = proc.requests.at(-1);
    assert.deepEqual(interrupt.params, { threadId: 'thread-1', turnId: 'turn-1' });
    assert.equal(manager.getUserInputRequests('bound-stop')[0].status, 'stopping');
    proc.emitLine({ id: interrupt.id, result: {} }); await pending;
    assert.equal(manager.getUserInputRequests('bound-stop')[0].status, 'stopping');
    assert.equal(manager.getState('bound-stop').turnState.snapshot.activeTurnId, 'turn-1');
    proc.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'interrupted' } } });
    assert.equal(manager.getUserInputRequests('bound-stop')[0].status, 'expired');
    await manager.startTurn({ id: 'bound-stop', cwd: '/tmp' }, {}, '新任务', 'm2');
    const count = proc.requests.length;
    assert.throws(() => manager.stopUserInput('bound-stop', request.requestId, 'thread-1', 'turn-1'));
    assert.equal(proc.requests.length, count);
  } finally { manager.close('bound-stop'); }
});

test('停止的明确 RPC 拒绝可重试；超时结果未知保持 stopping', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const proc = new FakeProcess(); const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  try {
    await manager.startTurn({ id: 'stop-rejection', cwd: '/tmp' }, {}, '开始', 'm');
    proc.emitLine({ id: 723, method: 'item/tool/requestUserInput', params: { ...question, isBlocking: true } });
    const request = manager.getUserInputRequests('stop-rejection')[0];
    const rejected = manager.stopUserInput('stop-rejection', request.requestId, 'thread-1', 'turn-1');
    proc.emitLine({ id: proc.requests.at(-1).id, error: { code: -32000, message: 'rejected' } });
    await assert.rejects(rejected, /rejected/);
    assert.equal(manager.getUserInputRequests('stop-rejection')[0].status, 'pending');
    const unknown = manager.stopUserInput('stop-rejection', request.requestId, 'thread-1', 'turn-1');
    t.mock.timers.tick(30_000);
    await assert.rejects(unknown, /timed out/);
    assert.equal(manager.getUserInputRequests('stop-rejection')[0].status, 'stopping');
  } finally { manager.close('stop-rejection'); t.mock.timers.reset(); }
});

test('旧停止请求迟到拒绝不能清除后来绑定运行条目的停止标记', async () => {
  const proc = new FakeProcess(); const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  try {
    await manager.startTurn({ id: 'stop-replaced-entry', cwd: '/tmp' }, {}, '开始', 'm');
    proc.emitLine({ id: 725, method: 'item/tool/requestUserInput', params: { ...question, isBlocking: true } });
    const state = manager.getState('stop-replaced-entry');
    const oldEntry: any = { userAbortRequested: false };
    state.entry = oldEntry;
    const request = manager.getUserInputRequests('stop-replaced-entry')[0];
    const pending = manager.stopUserInput('stop-replaced-entry', request.requestId, 'thread-1', 'turn-1');
    const nextEntry: any = { userAbortRequested: true };
    state.entry = nextEntry;
    proc.emitLine({ id: proc.requests.at(-1).id, error: { code: -32000, message: 'late rejection' } });
    await assert.rejects(pending, /late rejection/);
    assert.equal(oldEntry.userAbortRequested, true);
    assert.equal(nextEntry.userAbortRequested, true);
  } finally { manager.close('stop-replaced-entry'); }
});

for (const kind of ['async', 'nonblocking', 'auto-resolution']) {
  test(`${kind} 提问真实关闭原进程，未退出前不收尾；迟到事件不影响续接的新进程`, async () => {
    const proc = new FakeProcess(); const nextProc = new FakeProcess(); const failures: any[] = []; const completions: any[] = [];
    let spawns = 0;
    const manager = createCodexAppServerManager({ spawnProcess: () => spawns++ ? nextProc : proc,
      onProcessError: (state: any, error: Error) => failures.push({ state, error }), onTurnCompleted: (...args: any[]) => completions.push(args) });
    try {
      await manager.startTurn({ id: 'cannot-block', cwd: '/tmp' }, {}, '开始', 'm');
      const original = manager.getState('cannot-block');
      if (kind === 'async') proc.emitLine({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'old-async', text: '选择', delivery: 'async', questions: [{ title: '选择？' }] } } });
      else proc.emitLine({ id: 724, method: 'item/tool/requestUserInput', params: { ...question,
        isBlocking: kind !== 'nonblocking', ...(kind === 'auto-resolution' ? { autoResolutionMs: 1000 } : {}) } });
      assert.deepEqual(proc.killSignals, ['SIGTERM']); assert.equal(failures.length, 0);
      assert.deepEqual(manager.getUserInputRequests('cannot-block'), []);
      proc.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
      assert.equal(completions.length, 0);
      const next = manager.startTurn({ id: 'cannot-block', cwd: '/tmp' }, {}, '下一轮', 'm2');
      await Promise.resolve(); assert.equal(spawns, 1);
      proc.emit('close', 0, 'SIGTERM'); await next;
      assert.equal(failures.length, 1); assert.equal(failures[0].state, original);
      assert.match(failures[0].error.message, /已停止/);
      assert.notEqual(manager.getState('cannot-block'), original);
    } finally { proc.emit('close', 0, 'SIGTERM'); manager.close('cannot-block'); }
  });
}

test('空题干、保留身份、空白身份和重复身份在两种阻塞入口都拒绝，且不注册待答状态', async () => {
  const valid = question.questions[0];
  const malformedBatches = [
    [{ ...valid, question: ' ' }],
    [{ ...valid, id: ' ' }],
    [{ ...valid, id: '__proto__' }],
    [valid, { ...valid }],
  ];
  for (const transport of ['native', 'blocking-tool']) {
    for (const questions of malformedBatches) {
      const proc = new FakeProcess();
      const failures: unknown[] = [];
      const published: unknown[] = [];
      const manager = createCodexAppServerManager({ spawnProcess: () => proc,
        onProcessError: (_state: unknown, error: unknown) => failures.push(error) });
      manager.setHandlers({ onUserInputChanged: (_state: unknown, requests: unknown[]) => published.push(requests) });
      try {
        await manager.startTurn({ id: 'invalid-blocking-question', cwd: '/tmp' }, {}, '开始', 'm');
        if (transport === 'native') {
          proc.emitLine({ id: 729, method: 'item/tool/requestUserInput',
            params: { ...question, questions, isBlocking: true } });
        } else {
          proc.emitLine({ id: 729, method: 'item/tool/call', params: { threadId: question.threadId, turnId: question.turnId,
            callId: question.itemId, tool: BLOCKING_USER_INPUT_TOOL_NAME, arguments: { questions } } });
        }
        assert.deepEqual(manager.getUserInputRequests('invalid-blocking-question'), []);
        assert.deepEqual(published, []);
        assert.equal(proc.requests.find(request => request.id === 729)?.error?.code, -32602);
        assert.deepEqual(proc.killSignals, ['SIGTERM']);
        assert.equal(failures.length, 0);
        proc.emit('close', 0, 'SIGTERM');
        await Promise.resolve();
        assert.equal(failures.length, 1);
      } finally { manager.close('invalid-blocking-question'); proc.emit('close', 0, 'SIGTERM'); }
    }
  }
});

test('无法确认关闭时保留原任务运行态，通过专用 hook 可见失败且保留原堆栈', async () => {
  const proc = new FakeProcess(); const unconfirmed: any[] = []; const finished: any[] = []; const logs: any[] = [];
  const failure = new Error('kill failed'); proc.kill = () => { throw failure; };
  const manager = createCodexAppServerManager({ spawnProcess: () => proc, plog: (...args: any[]) => logs.push(args),
    onProcessError: (...args: any[]) => finished.push(args) });
  manager.setHandlers({ onUserInputFailure: (...args: any[]) => unconfirmed.push(args) });
  try {
    await manager.startTurn({ id: 'unconfirmed-stop', cwd: '/tmp' }, {}, '开始', 'm');
    const state = manager.getState('unconfirmed-stop');
    proc.emitLine({ id: 725, method: 'item/tool/requestUserInput', params: { ...question, isBlocking: false } });
    assert.equal(finished.length, 0); assert.equal(state.turnState.snapshot.activeTurnId, 'turn-1');
    assert.equal(unconfirmed.length, 1); assert.equal(unconfirmed[0][1], failure);
    assert.equal(unconfirmed[0][2].stopped, false); assert.match(unconfirmed[0][2].message, /无法确认/);
    assert.ok(logs.some(log => log[2]?.stack === failure.stack));
    proc.emit('close', 0, 'SIGTERM'); await Promise.resolve();
    assert.equal(finished.length, 1);
  } finally { proc.emit('close', 0, 'SIGTERM'); }
});

// 错误示范：让 changed 的 disk full 异常退出 expire，导致已设 terminated 却没清理进程。
for (const stage of ['close', 'exit', 'error', 'complete', 'interrupt']) {
  test(`问题发布失败仍完成 ${stage} 生命周期，保留故障堆栈且不误报参数错误`, async () => {
    const proc = new FakeProcess(); const logs: any[] = []; let completed = 0; let failed = 0;
    const manager = createCodexAppServerManager({ spawnProcess: () => proc,
      plog: (level: string, event: string, details: any) => logs.push({ level, event, ...details }),
      onTurnCompleted: () => { completed++; }, onProcessError: () => { failed++; },
    });
    manager.setHandlers({ onUserInputChanged: () => { throw new Error('disk full'); } });
    try {
      await manager.startTurn({ id: 'publish-fault', cwd: '/tmp' }, {}, '开始', 'm');
      proc.emitLine({ id: 'ask-fault', method: 'item/tool/requestUserInput', params: question });
      assert.equal(manager.getUserInputRequests('publish-fault')[0].status, 'pending');
      assert.equal(proc.requests.some(request => request.id === 'ask-fault' && request.error), false);
      if (stage === 'close') { manager.close('publish-fault'); assert.deepEqual(proc.killSignals, ['SIGTERM']); }
      else if (stage === 'exit') proc.emit('close', 1, null);
      else if (stage === 'error') proc.emit('error', new Error('process failed'));
      else if (stage === 'complete') {
        proc.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
        assert.equal(completed, 0);
        assert.deepEqual(proc.killSignals, ['SIGTERM']);
        proc.emit('close', 0, 'SIGTERM'); await Promise.resolve();
        assert.equal(failed, 1);
      } else {
        const original = proc.respond.bind(proc);
        proc.respond = message => message.method === 'turn/interrupt'
          ? proc.emitLine({ id: message.id, result: {} }) : original(message);
        await manager.interrupt('publish-fault');
        assert.ok(proc.requests.some(request => request.method === 'turn/interrupt'));
      }
      if (stage === 'exit' || stage === 'error') assert.equal(failed, 1);
      if (['close', 'exit', 'error', 'complete'].includes(stage)) assert.equal(manager.getState('publish-fault'), null);
      else assert.equal(manager.getUserInputRequests('publish-fault')[0].status, 'expired');
      const errors = logs.filter(log => log.event === 'codex_user_input_publish_failed');
      assert.equal(errors.length, 2);
      assert.ok(errors.every(log => log.level === 'ERROR' && log.stage === 'publish' && /disk full/.test(log.stack)));
    } finally { manager.close('publish-fault'); proc.emit('close', 0, 'SIGTERM'); }
  });
}

test('原生接收内部异常使用 -32603 和 ERROR，未知格式使用 -32602 和 WARN', () => {
  const input = createCodexUserInput({ sessionId: 's', write() {}, changed() {}, onPublishError(error) { throw error; } });
  const replies: any[] = []; const logs: any[] = [];
  const context = { input, sessionId: 's', threadId: 'thread-1', turnId: 'turn-1',
    write: (message: any) => replies.push(message), log: (level: string, _event: string, details: any) => logs.push({ level, ...details }) };
  handleCodexUserInputRequest({ id: 1, method: 'item/tool/requestUserInput', params: {} }, context);
  assert.equal(replies[0].error.code, -32602); assert.equal(logs[0].level, 'WARN');
  input.receive = () => { throw Object.assign(new Error('internal failure'), { cause: new Error('disk failed') }); };
  handleCodexUserInputRequest({ id: 2, method: 'item/tool/requestUserInput', params: question }, context);
  assert.equal(replies[1].error.code, -32603); assert.equal(logs[1].level, 'ERROR');
  assert.match(logs[1].stack, /internal failure/); assert.match(logs[1].cause.stack, /disk failed/);
  assert.ok(!JSON.stringify(replies[1]).includes('disk failed'));
});

test('原生问答与客户端 RPC 同号也不串线，回答只回传原始请求', async () => {
  const proc = new FakeProcess(); const changes: any[] = [];
  const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  manager.setHandlers({ onUserInputChanged: (_state: any, requests: any[]) => changes.push(requests) });
  await manager.startTurn({ id: 'input-session', cwd: '/tmp' }, {}, '开始', 'm');
  const original = proc.respond.bind(proc);
  proc.respond = message => {
    if (message.method === 'turn/steer') proc.emitLine({ id: message.id, method: 'item/tool/requestUserInput', params: {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'ask-1', isBlocking: true,
      questions: [{ id: 'style', header: '风格', question: '浅色还是深色？' }],
    } });
    original(message);
  };
  try {
    await manager.steer('input-session', '补充', 'steer');
    const request = manager.getUserInputRequests('input-session')[0];
    assert.equal(request.status, 'pending'); assert.equal(request.isBlocking, true);
    const count = proc.requests.length;
    manager.answerUserInput('input-session', request.requestId, { style: { answers: ['深色'] } });
    assert.equal(proc.requests.length, count + 1);
    const reply = proc.requests.at(-1);
    assert.deepEqual(reply, { jsonrpc: '2.0', id: proc.requests.find(m => m.method === 'turn/steer').id,
      result: { answers: { style: { answers: ['深色'] } } } });
    assert.equal(changes.at(-1)[0].status, 'submitting');
    proc.emitLine({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: reply.id } });
    assert.equal(changes.at(-1)[0].status, 'answered');
  } finally { manager.close('input-session'); }
});

test('Codex 任务结束或进程关闭使原生问题失效，迟到作答被拒绝', async () => {
  const proc = new FakeProcess();
  const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  await manager.startTurn({ id: 'input-expire', cwd: '/tmp' }, {}, '开始', 'm');
  proc.emitLine({ id: 'ask-native', method: 'item/tool/requestUserInput', params: {
    threadId: 'thread-1', turnId: 'turn-1', itemId: 'ask-1', isBlocking: true,
    questions: [{ id: 'q', header: '问题', question: '如何继续' }],
  } });
  const request = manager.getUserInputRequests('input-expire')[0];
  proc.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  assert.deepEqual(manager.getUserInputRequests('input-expire'), []);
  assert.deepEqual(proc.killSignals, ['SIGTERM']);
  proc.emit('close', 0, 'SIGTERM'); await Promise.resolve();
  assert.throws(() => manager.answerUserInput('input-expire', request.requestId, { q: { answers: ['继续'] } }));
  manager.close('input-expire');
});

test('不支持格式明确拒绝并停止原任务，不再诱导普通消息降级', async () => {
  const proc = new FakeProcess(); let finished = 0;
  const manager = createCodexAppServerManager({ spawnProcess: () => proc, onProcessError: () => finished++ });
  try {
    await manager.startTurn({ id: 'input-invalid', cwd: '/tmp' }, {}, '开始', 'm');
    proc.emitLine({ id: 'ask-invalid', method: 'item/tool/requestUserInput', params: { questions: 'invalid' } });
    assert.match(proc.requests.at(-1).error.message, /无法进入阻塞等待/);
    assert.equal(proc.requests.at(-1).error.code, -32602);
    assert.deepEqual(manager.getUserInputRequests('input-invalid'), []);
    assert.deepEqual(proc.killSignals, ['SIGTERM']); assert.equal(finished, 0);
    proc.emit('close', 0, 'SIGTERM'); await Promise.resolve(); assert.equal(finished, 1);
  } finally { proc.emit('close', 0, 'SIGTERM'); manager.close('input-invalid'); }
});

test('旧任务迟到 RPC 不会停止当前任务，缺少 RPC 身份时明确停止', async () => {
  const proc = new FakeProcess(); const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  try {
    await manager.startTurn({ id: 'stale-ask', cwd: '/tmp' }, {}, '开始', 'm');
    proc.emitLine({ id: 730, method: 'item/tool/requestUserInput', params: { ...question, turnId: 'old-turn' } });
    assert.deepEqual(proc.killSignals, []); assert.equal(manager.getState('stale-ask').turnState.snapshot.activeTurnId, 'turn-1');
    proc.emitLine({ method: 'item/tool/requestUserInput', params: question });
    assert.deepEqual(proc.killSignals, ['SIGTERM']); assert.deepEqual(manager.getUserInputRequests('stale-ask'), []);
  } finally { proc.emit('close', 0, 'SIGTERM'); manager.close('stale-ask'); }
});

test('退出等待超时不伪造已停止，真实退出后才完成故障收尾', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const proc = new FakeProcess(); const failures: any[] = []; let finished = 0;
  const manager = createCodexAppServerManager({ spawnProcess: () => proc, onProcessError: () => finished++ });
  manager.setHandlers({ onUserInputFailure: (...args: any[]) => failures.push(args) });
  try {
    await manager.startTurn({ id: 'close-timeout', cwd: '/tmp' }, {}, '开始', 'm');
    const state = manager.getState('close-timeout');
    proc.emitLine({ id: 731, method: 'item/tool/requestUserInput', params: { ...question, isBlocking: true, autoResolutionMs: 1000 } });
    t.mock.timers.tick(30_000); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.equal(finished, 0); assert.equal(state.turnState.snapshot.activeTurnId, 'turn-1');
    assert.equal(failures.length, 1); assert.equal(failures[0][2].stopped, false);
    assert.match(failures[0][1].stack, /close timed out/);
    proc.emit('close', 0, 'SIGTERM'); await Promise.resolve(); assert.equal(finished, 1);
  } finally { proc.emit('close', 0, 'SIGTERM'); manager.close('close-timeout'); t.mock.timers.reset(); }
});
