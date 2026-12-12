import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionContextReset } from '../../srv/session-context-reset';
import { setupRuntimeState } from '../../srv/runtime-state';
import { createAgentRuntime } from '../../lib/agent-runtime';
import { setupOpenCodeRuntime } from '../../srv/opencode-runtime';

/** 用真实重置协调器控制退出时序，覆盖跨入口竞争而非只断言关闭函数。 */
function fixture() {
  let stored: any = { id: 's', agent: 'codex', codexThreadId: 'old', messages: [{ role: 'user', content: '保留' }, { role: 'user', content: '删除' }] };
  let release!: () => void;
  const activeProcesses = new Map();
  const deps = {
    activeProcesses,
    loadSession: () => stored,
    saveSession: (session: any) => { stored = structuredClone(session); },
    stopRuntime: () => new Promise<void>(resolve => { release = resolve; }),
    clearRuntimeSessionId: (session: any) => { session.codexThreadId = null; },
  };
  const reset = createSessionContextReset(deps);
  return { deps, reset, activeProcesses, get stored() { return stored; }, set stored(value) { stored = value; }, release: () => release() };
}

test('重置等待退出，互斥覆盖截断/重建/清空；成功后同步交接启动', async () => {
  const f = fixture();
  let handedOff = false;
  const pending = f.reset.run('s', {
    prepare: () => 1,
    apply: (session, count) => { session.messages = session.messages.slice(0, count); },
    resume: () => { assert.equal(f.reset.isResetting('s'), false); f.activeProcesses.set('s', {}); handedOff = true; },
  });
  assert.equal(f.reset.isResetting('s'), true);
  assert.equal(f.stored.codexThreadId, 'old');
  await assert.rejects(f.reset.run('s', { prepare: () => null, apply: () => {} }), /重置|清理/);
  f.release(); await pending;
  assert.equal(handedOff, true);
  assert.equal(f.stored.codexThreadId, null);
  assert.deepEqual(f.stored.messages.map((m: any) => m.content), ['保留']);
  await assert.rejects(f.reset.run('s', { prepare: () => null, apply: () => {} }), /正在处理/);
});

test('退出失败不改历史或身份，释放互斥后可重试', async () => {
  const f = fixture();
  f.deps.stopRuntime = async () => { throw new Error('close timeout'); };
  await assert.rejects(f.reset.run('s', { prepare: () => null, apply: s => { s.messages = []; } }), /close timeout/);
  assert.equal(f.stored.codexThreadId, 'old');
  assert.equal(f.stored.messages.length, 2);
  assert.equal(f.reset.isResetting('s'), false);
});

test('等待期间历史变更或删除不得覆盖，设置修改从最新对象保留', async () => {
  for (const change of ['history', 'delete', 'settings']) {
    const f = fixture();
    const pending = f.reset.run('s', { prepare: () => null, apply: s => { s.messages = []; } });
    if (change === 'history') f.stored.messages.push({ role: 'user', content: '并发写入' });
    if (change === 'delete') f.stored = null;
    if (change === 'settings') f.stored.model = 'new-model';
    f.release();
    if (change === 'settings') { await pending; assert.equal(f.stored.model, 'new-model'); }
    else await assert.rejects(pending, /变更|删除/);
  }
});

test('保存失败不污染内存对象；同步失败返回独立结果且保留已提交历史', async () => {
  const f = fixture();
  f.deps.stopRuntime = async () => {};
  const save = f.deps.saveSession;
  f.deps.saveSession = () => { throw new Error('disk full'); };
  await assert.rejects(f.reset.run('s', { prepare: () => null, apply: s => { s.messages = []; } }), /disk full/);
  assert.equal(f.stored.codexThreadId, 'old');
  assert.equal(f.stored.messages.length, 2);
  f.deps.saveSession = save;
  const result = await f.reset.run('s', { prepare: () => null, apply: s => { s.messages = []; }, publish: () => { throw new Error('socket closed'); } });
  assert.equal(result.synchronized, false);
  assert.deepEqual(f.stored.messages, []);
});

test('Claude/OpenCode 真实启动参数在重置后不恢复当前及备用渠道的旧线程', async () => {
  for (const agent of ['claude', 'opencode']) {
    const state = setupRuntimeState({ normalizeAgent: (value: string) => value || 'claude' });
    let stored: any = { id: 'cli-reset', agent, cwd: '/tmp', permissionMode: 'yolo', messages: [] };
    state.setRuntimeSessionId(stored, 'current-old');
    // 放入可回退的其他渠道，确保清除当前 ID 后也不能从备用映射恢复。
    state.setRuntimeSessionId(stored, 'fallback-old', { channelKey: 'fallback' });
    const deps = { ...state, processEnv: {}, CLAUDE_PATH: 'claude', OPENCODE_PATH: 'opencode',
      MODEL_MAP: {}, loadModelConfig: () => ({}), getOpencodeEffortVariants: () => [],
    };
    const runtime = agent === 'claude' ? createAgentRuntime(deps) : setupOpenCodeRuntime(deps);
    const build = (session: any) => agent === 'claude'
      ? runtime.buildClaudeSpawnSpec(session)
      : runtime.buildOpenCodeSpawnSpec(session, { inputText: '新输入' });
    assert.equal(build(stored).resume, true);
    const reset = createSessionContextReset({ activeProcesses: new Map(),
      loadSession: () => stored, saveSession: session => { stored = session; },
      stopRuntime: async () => {}, clearRuntimeSessionId: state.clearRuntimeSessionId,
    });
    await reset.run(stored.id, { prepare: () => null, apply: () => {} });
    const fresh = build(stored);
    assert.equal(fresh.resume, false);
    for (const flag of ['--resume', '--session', '--continue']) assert.ok(!fresh.args.includes(flag));
    assert.ok(!fresh.args.includes('current-old'));
    assert.ok(!fresh.args.includes('fallback-old'));
  }
});

test('历史重置清除其他 Agent 的身份，切换 Agent 不能恢复已截断上下文', async () => {
  const state = setupRuntimeState({ normalizeAgent: (value: string) => value || 'claude' });
  let stored: any = { id: 'multi-reset', agent: 'codex', messages: [], importedRolloutPath: '/old/rollout' };
  stored.agyOptionsSnapshot = { model: { current: 'old' } };
  stored.agyOptionsConfirmedAt = Date.now();
  stored.agyOptionsSelection = { model: 'selected' };
  for (const agent of ['codex', 'claude', 'opencode', 'agy']) state.setRuntimeSessionId(stored, `${agent}-old`, { agent });
  const reset = createSessionContextReset({ activeProcesses: new Map(), loadSession: () => stored,
    saveSession: session => { stored = session; }, stopRuntime: async () => {}, clearRuntimeSessionId: state.clearRuntimeSessionId,
  });
  await reset.run(stored.id, { prepare: () => null, apply: () => {} });
  assert.equal(stored.agyOptionsSnapshot, undefined);
  assert.equal(stored.agyOptionsConfirmedAt, undefined);
  assert.deepEqual(stored.agyOptionsSelection, { model: 'selected' });
  for (const agent of ['codex', 'claude', 'opencode', 'agy']) assert.equal(state.getRuntimeSessionId(stored, { agent }), null);
  assert.equal(stored.importedRolloutPath, undefined);
});

test('重置提交后清除旧提问并通知页面，保存失败则保留旧提问且不通知', async () => {
  for (const fails of [false, true]) {
    let stored: any = { id: 'question-reset', agent: 'codex', messages: [], userInputRequests: [{ requestId: 'old', status: 'expired' }] };
    let notified = 0;
    const reset = createSessionContextReset({ activeProcesses: new Map(), loadSession: () => stored,
      stopRuntime: async () => {}, clearRuntimeSessionId: () => {},
      saveSession(session) { if (fails) throw new Error('disk full'); stored = structuredClone(session); },
      onCommitted(session) { assert.equal(stored.userInputRequests, undefined); assert.equal(session.userInputRequests, undefined); notified++; },
    });
    const result = reset.run(stored.id, { prepare: () => null, apply: () => {} });
    if (fails) { await assert.rejects(result, /disk full/); assert.equal(stored.userInputRequests.length, 1); assert.equal(notified, 0); }
    else { await result; assert.equal(stored.userInputRequests, undefined); assert.equal(notified, 1); }
  }
});

test('提交钩子和正文广播独立尝试，分别记录阶段且不跳过维护与续接', async () => {
  for (const publishFails of [false, true]) {
    let stored: any = { id: 'notify-fault', messages: ['old'] };
    const stages: string[] = []; const calls: string[] = [];
    const reset = createSessionContextReset({ activeProcesses: new Map(), loadSession: () => stored,
      saveSession: session => { stored = session; }, stopRuntime: async () => {}, clearRuntimeSessionId() {},
      onCommitted() { calls.push('onCommitted'); throw new Error('question broadcast failed'); },
      onPostCommitError(_id, _error, stage) { stages.push(stage!); },
    });
    const result = await reset.run(stored.id, { prepare: () => null, apply: session => { session.messages = []; },
      publish() { calls.push('publish'); if (publishFails) throw new Error('snapshot broadcast failed'); return true; },
      afterCommit() { calls.push('afterCommit'); }, resume() { calls.push('resume'); },
    });
    assert.deepEqual(calls, ['onCommitted', 'publish', 'afterCommit', 'resume']);
    assert.deepEqual(stages, publishFails ? ['onCommitted', 'publish'] : ['onCommitted']);
    assert.equal(result.synchronized, false); assert.deepEqual(stored.messages, []);
  }
});
