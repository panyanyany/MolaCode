import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgySettingsController } from '../../srv/agy-settings-controller';
import { createAgyTurnStarter } from '../../srv/agy-turn-starter';
import { projectAgyRuntimeEvent } from '../../srv/agy-runtime';

test('Antigravity 使用同一个原生 ID 续接，失败时不新建或清除', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-agy-test-'));
  const session = { id: 'web', cwd, agent: 'agy' };
  const viewer = { sessionEventAcks: new Map() };
  const activeProcesses = new Map();
  const calls: [string, unknown][] = [];
  const messages: Record<string, unknown>[] = [];
  let nativeId = '';
  let failResume = false;
  const completedModels: unknown[] = [];
  let promptResult: Record<string, unknown> = { stopReason: 'end_turn' };
  const results: [number | null, string | null, string][] = [];
  // 注入真实设置控制器，仅让可恢复的缓存写入失败。
  const warnings: string[] = [];
  const settings = createAgySettingsController({
    loadSession: () => session, saveSession: () => assert.fail('不应全量写入'),
    updateSessionMeta: () => { throw new Error('disk full'); },
    warn: stage => warnings.push(stage),
    nativeId: () => nativeId, setNativeId: () => assert.fail('缓存不能修改身份'),
    cwd: () => cwd, isRunning: () => true, isResetting: () => false,
    createClient: () => assert.fail('缓存不能再次打开 ACP'),
  });
  const starter = createAgyTurnStarter({
    rememberOptions: settings.remember,
    runDir: () => cwd,
    outputPath: () => path.join(cwd, 'out'),
    activeProcesses,
    buildStreamingEntry: () => ({ sessionId: 'web', fullText: '', toolCalls: [], segments: [],
      outputPath: path.join(cwd, 'out'), sendRuntimeMessage: (msg: Record<string, unknown>) => messages.push(msg) }),
    collectLiveSessionViewers() {},
    broadcastRunningSessionStart() {},
    loadSession: () => session,
    saveSession() {},
    getRuntimeSessionId: () => nativeId,
    setRuntimeSessionId: (_session, id) => { nativeId = id; },
    processRuntimeEvent: projectAgyRuntimeEvent,
    finalizeProcess: (entry, code, signal, error) => {
      completedModels.push([entry.model, entry.displayModel]);
      results.push([code, signal, error]);
      activeProcesses.delete(session.id);
    },
    createClient(options) {
      return {
        initialize: async () => ({ protocolVersion: 1 }),
        notify: (method, params) => { calls.push([method, params]); },
        async request<T>(method: string, params: unknown): Promise<T> {
          calls.push([method, params]);
          if (method === 'session/resume' && failResume) throw new Error('unknown session');
          if (method === 'session/new' || method === 'session/resume') return { sessionId: 'native', configOptions: [
            { id: 'model', currentValue: 'gemini-test', options: [{ value: 'gemini-test', name: 'Gemini Test' }] },
          ] } as T;
          if (method === 'session/prompt') {
            options.onNotification?.('session/update', {
              sessionId: 'native', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } },
            });
            return promptResult as T;
          }
          return {} as T;
        },
        close: async () => {},
      };
    },
  });
  try {
    const start = () => starter.start(viewer, session, { cwd }, '问题', () => {});
    await start();
    await start();
    assert.deepEqual(warnings, ['snapshot_write', 'snapshot_write']);
    assert.equal(calls.filter(([method]) => method === 'session/prompt').length, 2);
    assert.deepEqual(completedModels, [['gemini-test', 'Gemini Test'], ['gemini-test', 'Gemini Test']]);
    const recorded = JSON.parse(fs.readFileSync(path.join(cwd, 'out'), 'utf8').split('\n')[0]);
    const recovered = { sessionId: session.id };
    projectAgyRuntimeEvent(recovered, recorded, session.id);
    assert.deepEqual(recovered, { sessionId: session.id, model: 'gemini-test', displayModel: 'Gemini Test', modelSource: 'confirmed' });
    failResume = true;
    await start();
    assert.equal(nativeId, 'native');
    assert.equal(calls.filter(([name]) => name === 'session/new').length, 1);
    assert.deepEqual(calls.filter(([name]) => name === 'session/resume').map(([, params]) => params), [
      { sessionId: 'native', cwd, mcpServers: [] }, { sessionId: 'native', cwd, mcpServers: [] },
    ]);
    assert.deepEqual(messages.map(msg => msg.text), ['你好', '你好']);
    assert.deepEqual(results.slice(0, 2), [[0, null, ''], [0, null, '']]);
    assert.match(results[2][2], /续接/);
    failResume = false;
    promptResult = {};
    await start();
    assert.match(results[3][2], /终态无效/);
    promptResult = { stopReason: 'cancelled' };
    await start();
    assert.match(results[4][2], /原生回合已取消/);
    assert.equal(nativeId, 'native');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('停止启动中的 ACP 时关闭进程，不启动原生会话', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-agy-stop-'));
  const session = { id: 'web', cwd, agent: 'agy' };
  const activeProcesses = new Map();
  let failInitialize: (error: Error) => void = () => {};
  let waitingForSettings: Promise<void> | undefined;
  const calls: string[] = [];
  const results: [number | null, string | null][] = [];
  const starter = createAgyTurnStarter({
    runDir: () => cwd,
    outputPath: () => path.join(cwd, 'out'),
    activeProcesses,
    buildStreamingEntry: () => ({ sessionId: session.id }),
    collectLiveSessionViewers() {},
    broadcastRunningSessionStart() {},
    loadSession: () => session,
    saveSession() {},
    getRuntimeSessionId: () => null,
    setRuntimeSessionId() {},
    waitForSettings: () => waitingForSettings ?? Promise.resolve(),
    processRuntimeEvent: projectAgyRuntimeEvent,
    finalizeProcess: (_entry, code, signal) => { results.push([code, signal]); activeProcesses.delete(session.id); },
    createClient: () => ({
      initialize: () => new Promise((_resolve, reject) => { failInitialize = reject; }),
      notify: method => { calls.push(method); },
      request: async method => { throw new Error('停止后不应执行 ' + method); },
      async close() { failInitialize(new Error('关闭')); },
    }),
  });
  try {
    const run = starter.start({ sessionEventAcks: new Map() }, session, { cwd }, '问题', () => assert.fail('已停止'));
    await Promise.resolve();
    await activeProcesses.get(session.id).stopAgy();
    await run;
    assert.deepEqual(calls, []);
    assert.deepEqual(results, [[0, 'SIGTERM']]);
    assert.equal(activeProcesses.size, 0);

    // Stop 应先收尾当前回合，即使另一设备的设置查询还在等待 ACP。
    let releaseSettings = () => {};
    waitingForSettings = new Promise(resolve => { releaseSettings = resolve; });
    const waitingTurn = starter.start({ sessionEventAcks: new Map() }, session, { cwd }, '等待设置', () => assert.fail('已停止'));
    await new Promise(resolve => setImmediate(resolve));
    const stopping = activeProcesses.get(session.id).stopAgy();
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(activeProcesses.size, 0);
    } finally {
      releaseSettings();
      await Promise.all([stopping, waitingTurn]);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('ACP 工具通知以原生 toolCallId 合并，终态只发布一次', () => {
  const emitted: Record<string, unknown>[] = [];
  const entry = { sessionId: 'web', toolCalls: [], segments: [], sendRuntimeMessage: (event: Record<string, unknown>) => emitted.push(event) };
  const project = (update: Record<string, unknown>) => projectAgyRuntimeEvent(entry, { type: 'agy_update', update }, 'web');
  project({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'pwd', kind: 'execute' });
  project({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' });
  project({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: '/tmp' });
  project({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: '/tmp' });
  assert.deepEqual(emitted.map(event => event.type), ['tool_start', 'tool_end']);
  assert.deepEqual(entry.segments, [{ type: 'tool_call', id: 't1', name: 'pwd', input: {}, kind: 'execute', done: true, result: '/tmp' }]);
});

test('Antigravity 追加与原提示并行，同一消息只发一次，原结果到达后不再接受新追加', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-agy-steer-'));
  const session = { id: 'web', cwd, agent: 'agy' };
  const activeProcesses = new Map();
  const emitted: Record<string, unknown>[] = [];
  const prompts: { params: unknown; finish: () => void }[] = [];
  let update: (method: string, params: unknown) => void = () => {};
  let started: () => void = () => {};
  const ready = new Promise<void>(resolve => { started = resolve; });
  let completed = 0;
  const starter = createAgyTurnStarter({
    runDir: () => cwd,
    outputPath: () => path.join(cwd, 'out'),
    activeProcesses,
    buildStreamingEntry: () => ({ sessionId: session.id, fullText: '', toolCalls: [], segments: [],
      sendRuntimeMessage: (message: Record<string, unknown>) => emitted.push(message) }),
    collectLiveSessionViewers() {},
    broadcastRunningSessionStart() {},
    loadSession: () => session,
    saveSession() {},
    getRuntimeSessionId: () => 'native',
    setRuntimeSessionId() {},
    processRuntimeEvent: projectAgyRuntimeEvent,
    finalizeProcess: () => { completed++; },
    createClient(options) {
      update = options.onNotification!;
      return {
        initialize: async () => ({ protocolVersion: 1 }),
        notify() {},
        async request<T>(method: string, params: unknown): Promise<T> {
          if (method === 'session/resume') return { sessionId: 'native' } as T;
          if (method === 'session/prompt') {
            return new Promise(resolve => prompts.push({ params, finish: () => resolve({ stopReason: 'end_turn' } as T) }));
          }
          return {} as T;
        },
        async close() {},
      };
    },
  });
  try {
    const run = starter.start({ sessionEventAcks: new Map() }, session, { cwd }, '最初的问题', started);
    await ready;
    const steer = activeProcesses.get(session.id).steerAgy;
    const first = steer('新要求', 'follow-up');
    const duplicate = steer('新要求', 'follow-up', true);
    assert.deepEqual(prompts[1].params, { sessionId: 'native', prompt: [{ type: 'text', text: '新要求' }] });
    assert.equal(prompts.length, 2);
    prompts[0].finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, 0);
    await assert.rejects(steer('迟到的要求', 'late'), /已经结束/);
    update('session/update', { sessionId: 'native', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '追加的结果' } } });
    prompts[1].finish();
    await Promise.all([first, duplicate, run]);
    assert.equal(emitted[0].text, '追加的结果');
    assert.equal(completed, 1);
    assert.equal(prompts.length, 2);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
