import assert from 'node:assert/strict';
import test from 'node:test';

import { createProcessMessageHandler } from '../../srv/process-message-handler';
import { createCodexTurnStarter } from '../../srv/codex-turn-starter';
import { createSessionContextReset } from '../../srv/session-context-reset';

function createHarness(options: { active?: boolean; codexStart?: boolean; spawnInputError?: string | null } = {}) {
  const viewer: any = { sent: [] };
  const entry: any = { sessionId: 'session-1' };
  const session: any = { id: 'session-1', permissionMode: 'yolo', messages: [] };
  let snapshotCount = 0;
  let runningStartCount = 0;
  const callbacks: any = {};
  const deps: any = {
    activeProcesses: new Map(options.active === false ? [] : [['session-1', entry]]),
    pendingSlashCommands: new Map(),
    pendingCompactRetries: new Map(),
    maxMessageAttachments: 4,
    wsSessionMap: new Map([[viewer, 'session-1']]),
    loadSession: () => session,
    saveSession: (target: any) => {
      if (target === session) return;
      for (const key of Object.keys(session)) delete session[key];
      Object.assign(session, target);
    },
    sendSessionList: () => {},
    getSessionAgent: () => 'codex',
    sessionModelLabel: () => 'model-a',
    buildSessionRuntimeMeta: () => ({}),
    getRuntimeSessionId: () => null,
    plog: () => {},
    wsSend: (target: any, message: any) => { target.sent?.push(message); },
    normalizeMessageAttachments: (items: any[]) => items,
    resolveMessageAttachments: (items: any[]) => items,
    runDir: (id: string) => `/run/${id}`,
    outputPath: (id: string) => `/run/${id}/output`,
    errorPath: (id: string) => `/run/${id}/error`,
    pidPath: (id: string) => `/run/${id}/pid`,
    addViewer: () => {},
    broadcastSessionSnapshot: () => { snapshotCount += 1; },
    broadcastSessionListForSession: () => {},
    broadcastRunningSessionStart: () => { runningStartCount += 1; },
    handleSlashCommand: () => {},
    buildSpawnSpecForAgent: () => ({}),
    describeSpawnInputError: () => options.spawnInputError || null,
    startCodexAppServerTurn: () => {
      const shouldStart = options.codexStart === true;
      // app-server 启动器内部会触发权威 running 快照；测试桩必须模拟同一协议边界。
      if (shouldStart) callbacks.broadcastRunningSessionStart?.();
      return shouldStart;
    },
    runtimeConsumesPreparedInput: () => false,
    startOutputPolling: () => {},
    finalizeProcess: () => {},
    logReplyHistoryServer: () => {},
    compactStartMessage: () => 'compact start',
    buildStreamingEntry: () => entry,
    collectLiveSessionViewers: () => [viewer],
  };
  return {
    handler: createProcessMessageHandler(deps).handleMessage,
    submit: createProcessMessageHandler(deps).submitMessage,
    deps,
    callbacks,
    session,
    viewer,
    snapshotCount: () => snapshotCount,
    runningStartCount: () => runningStartCount,
  };
}

// 回归：启动参数不可用（例如档位未在模型上声明）必须在落库前拦下，
// 否则会话里会留下一条永远没有回复的用户消息。
test('启动参数校验失败时不落库、不启动进程', () => {
  const { handler, viewer, session } = createHarness({ active: false, spawnInputError: '当前模型没有 Max 思考强度' });

  handler(viewer, { sessionId: 'session-1', text: '继续跑' });

  assert.equal(session.messages.length, 0);
  assert.equal(viewer.sent.length, 1);
  assert.equal(viewer.sent[0].type, 'error');
  assert.match(viewer.sent[0].message, /Max/);
});

test('message handler ignores empty input', () => {
  const { handler, viewer } = createHarness();

  handler(viewer, { sessionId: 'session-1', text: '' });

  assert.equal(viewer.sent.length, 0);
});

test('附件 resolver 故障使用统一拒绝回包并安全保留技能草稿身份', () => {
  for (const withSkills of [false, true]) {
    const h = createHarness({ active: false });
    h.deps.resolveMessageAttachments = () => { throw new Error('private path /srv/secret/file'); };
    const handler = createProcessMessageHandler(h.deps).handleMessage;
    const result = handler(h.viewer, {
      sessionId: h.session.id, text: '继续', clientMessageId: 'draft-42',
    }, withSkills ? { prepared: { skills: [{ id: 'skill-1' }], agent: 'codex' } } : {});
    const response = h.viewer.sent.at(-1);
    assert.equal(result.accepted, false);
    assert.equal(result.persisted, false);
    assert.equal(response.type, 'error');
    assert.match(response.message, /附件检查失败/);
    assert.doesNotMatch(response.message, /private path|\/srv\/secret/);
    if (withSkills) {
      assert.equal(response.code, 'skill_rejected');
      assert.equal(response.clientMessageId, 'draft-42');
    } else {
      assert.equal(response.code, undefined);
      assert.equal(response.clientMessageId, undefined);
    }
    assert.equal(h.session.messages.length, 0);
  }
});

test('new user message receives a stable server messageId', async () => {
  const harness = createHarness({ active: false });
  harness.session.messages.push({ role: 'user', content: 'old', messageId: 'old-message' });

  await harness.handler(harness.viewer, { text: '继续', sessionId: 'session-1' });

  assert.match(harness.session.messages.at(-1).messageId, /^[0-9a-f-]{36}$/);
});

test('隐藏重放绑定原请求身份且保留自动压缩重试计数', () => {
  const h = createHarness({ active: false });
  h.deps.pendingCompactRetries.set(h.session.id, {
    sourceMessageId: 'source-message', reason: 'auto', autoRetryCount: 2, mode: 'yolo',
  });
  h.handler(h.viewer, { sessionId: h.session.id, text: '原请求' }, {
    hideInHistory: true, replaySourceMessageId: 'source-message',
  });
  const retry = h.deps.pendingCompactRetries.get(h.session.id);
  assert.equal(retry.sourceMessageId, 'source-message');
  assert.equal(retry.autoRetryCount, 2);
  assert.equal(retry.reason, 'auto');
  assert.equal(h.session.messages.length, 0, '隐藏重放不能追加重复用户气泡');
});

test('message handler rejects input while a process is active', () => {
  const { handler, viewer } = createHarness();

  handler(viewer, { sessionId: 'session-1', text: '继续' });

  assert.match(viewer.sent.at(-1).message, /正在处理中/);
});

test('codex startup snapshot is not broadcast twice for the same user message', async () => {
  const harness = createHarness({ active: false, codexStart: true });
  harness.deps.getRuntimeSessionId = () => 'runtime-1';
  harness.callbacks.broadcastRunningSessionStart = harness.deps.broadcastRunningSessionStart;

  await harness.handler(harness.viewer, { text: '继续', sessionId: harness.session.id });

  // 用户消息由启动快照统一携带；提前广播会让巨型会话同一状态双份传输。
  assert.equal(harness.snapshotCount(), 0);
  assert.equal(harness.runningStartCount(), 1);
});

// 回归：附件消息也要进入 app-server，传递已校验的服务端存储路径。
test('image messages use app-server instead of spawning a competing exec writer', async () => {
  const harness = createHarness({ active: false });
  const attachments = [{ id: 'image-1', path: '/tmp/upload.png', storageState: 'available' }];
  let received: any[] | undefined;
  harness.deps.startCodexAppServerTurn = (...args: any[]) => { received = args; return true; };
  const handler = createProcessMessageHandler(harness.deps).handleMessage;
  await handler(harness.viewer, { text: '看图', sessionId: harness.session.id, attachments });
  assert.ok(received, '图片应进入 app-server 启动器');
  assert.deepEqual(received[3], { text: '看图', clientMessageId: '', attachments });
});

test('清理中的会话拦截显式 ID 和 WebSocket 当前映射，禁止落库或启动', () => {
  const { handler, viewer, session, deps, runningStartCount } = createHarness({ active: false, codexStart: true });
  deps.isSessionClearing = (id: string) => id === session.id;
  handler(viewer, { sessionId: session.id, text: 'new message' });
  handler(viewer, { text: '/clear', command: true });
  assert.equal(session.messages.length, 0); assert.equal(runningStartCount(), 0);
  assert.equal(viewer.sent.length, 2);
  assert.ok(viewer.sent.every((message: any) => message.sessionId === session.id && /正在重置或清理/.test(message.message)));
});

test('发送入口共享真实重置互斥，退出等待中不落用户消息或启动任务', async () => {
  const h = createHarness({ active: false, codexStart: true });
  let release!: () => void;
  const reset = createSessionContextReset({ ...h.deps, stopRuntime: () => new Promise<void>(resolve => { release = resolve; }), clearRuntimeSessionId: () => {} });
  h.deps.isSessionClearing = reset.isResetting;
  const pending = reset.run(h.session.id, { prepare: () => null, apply: () => {} });
  h.handler(h.viewer, { sessionId: h.session.id, text: '不能插队' });
  assert.equal(h.session.messages.length, 0);
  assert.match(h.viewer.sent.at(-1).message, /重置/);
  release(); await pending;
});

test('带续接的 app-server 启动失败保留标记，重试确认后才消费', async () => {
  const h = createHarness({ active: false });
  h.session.messages = [{ role: 'user', content: '保留历史' }];
  h.session.pendingThreadCarryover = { reason: 'truncate_edit', id: 'reset-1' };
  let fail = true;
  const errors: string[] = [];
  const starter = createCodexTurnStarter({
    manager: { isAvailable: () => true, startRequest: async () => { if (fail) throw new Error('startup failed'); } },
    activeProcesses: h.deps.activeProcesses,
    buildStreamingEntry: () => ({ sessionId: h.session.id }),
    writeActivityMarker: () => {}, broadcastRunningSessionStart: () => {},
    finalizeProcess: (_entry, _code, _signal, error) => { errors.push(error); h.deps.activeProcesses.delete(h.session.id); },
  });
  h.deps.startCodexAppServerTurn = starter;
  const handler = createProcessMessageHandler(h.deps).handleMessage;
  handler(h.viewer, { sessionId: h.session.id, text: '新请求' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, ['startup failed']);
  assert.equal(h.session.pendingThreadCarryover.id, 'reset-1');
  fail = false;
  handler(h.viewer, { sessionId: h.session.id, text: '重试请求' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.session.pendingThreadCarryover, undefined);
});

test('手动斜杠文本仍续接历史，压缩指令不能消费待续接标记', () => {
  const h = createHarness({ active: false });
  h.session.messages = [{ role: 'user', content: '保留历史' }];
  h.session.pendingThreadCarryover = { reason: 'truncate_edit', id: 'reset-slash' };
  let observed: any = null;
  h.deps.startCodexAppServerTurn = (_ws: any, _session: any, _spec: any, turnRequest: any, started: () => void) => {
    observed = turnRequest; started(); return true;
  };
  const handler = createProcessMessageHandler(h.deps).handleMessage;
  handler(h.viewer, { sessionId: h.session.id, text: '/这是普通文本' });
  assert.equal(observed.text, '/这是普通文本');
  assert.ok(observed.carryover.fallbackText.includes('保留历史'));
  assert.ok(observed.carryover.fallbackText.includes('/这是普通文本'));
  assert.ok(observed.carryover.messages.some((message: any) => message.content.includes('保留历史')));
  assert.equal(h.session.pendingThreadCarryover, undefined);
  h.session.pendingThreadCarryover = { reason: 'truncate_edit', id: 'reset-compact' };
  h.deps.getRuntimeSessionId = () => 'new-thread';
  createProcessMessageHandler(h.deps).handleMessage(h.viewer, { sessionId: h.session.id, text: '/compact', command: true }, { hideInHistory: true });
  assert.equal(h.session.pendingThreadCarryover.id, 'reset-compact');
});

test('内部投递直接返回参数拒绝原因，不创建历史或遗留 viewer 映射', () => {
  const f = createHarness({ active: false, spawnInputError: '档位不可用' });
  assert.deepEqual(f.submit({ sessionId: f.session.id, text: '续接', clientMessageId: 'restart:1' }),
    { accepted: false, persisted: false, reason: '档位不可用' });
  assert.equal(f.session.messages.length, 0);
  assert.equal(f.deps.wsSessionMap.size, 1);
});

test('内部投递拒绝缺失会话，不意外创建新会话', () => {
  const f = createHarness({ active: false });
  f.deps.loadSession = () => null;
  const handler = createProcessMessageHandler(f.deps);
  const result = handler.submitMessage({ sessionId: 'missing', text: '续接', clientMessageId: 'restart:1' });
  assert.equal(result.accepted, false);
  assert.equal(f.session.messages.length, 0);
});

test('内部投递接受结果来自真实消息入口，不依赖二次查询历史', () => {
  const f = createHarness({ active: false, codexStart: true });
  let loads = 0;
  f.deps.loadSession = () => { loads++; return f.session; };
  const handler = createProcessMessageHandler(f.deps);
  assert.deepEqual(handler.submitMessage({ sessionId: f.session.id, text: '续接', clientMessageId: 'restart:1' }),
    { accepted: true, sessionId: f.session.id });
  assert.equal(loads, 1);
  assert.equal(f.session.messages[0].clientMessageId, 'restart:1');
});

test('内部投递区分已落库后准备失败，保留真实拒绝原因', () => {
  const f = createHarness({ active: false });
  f.deps.buildSpawnSpecForAgent = () => ({ error: '运行目录不可写' });
  const result = createProcessMessageHandler(f.deps).submitMessage({ sessionId: f.session.id, text: '续接', clientMessageId: 'restart:1' });
  assert.deepEqual(result, { accepted: false, persisted: true, reason: '运行目录不可写' });
  assert.equal(f.session.messages.length, 1);
});

test('启动适配器通过真实内部消息入口保留拒绝原因并写入一次通知', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { registerRestartResume } = await import('../../srv/restart-resume');
  const { resumeAfterServerReady } = await import('../../srv/restart-resume-startup');
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-handler-'));
  const f = createHarness({ active: false, spawnInputError: '模型档位未声明' });
  try {
    const record = registerRestartResume(configDir, f.session, '完成发布检查');
    const deps = {
      configDir, host: '127.0.0.1', port: 8002,
      loadSession: f.deps.loadSession, saveSession: f.deps.saveSession,
      isBusy: () => false, submitMessage: f.submit, checkReady: async () => {}, log: () => {},
    };
    await resumeAfterServerReady(deps);
    await resumeAfterServerReady(deps);
    const saved = JSON.parse(fs.readFileSync(path.join(configDir, 'restart-resume', `${record.id}.json`), 'utf8'));
    assert.equal(saved.reason, '模型档位未声明');
    assert.equal(saved.notified, true);
    assert.equal(f.session.messages.length, 1);
    assert.equal(f.session.messages[0].role, 'system');
    assert.match(f.session.messages[0].content, /模型档位未声明/);
  } finally { fs.rmSync(configDir, { recursive: true, force: true }); }
});
