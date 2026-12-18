import assert from 'node:assert/strict';
import test from 'node:test';

import { createSessionContextReset } from '../../srv/session-context-reset';
import { createProcessSlashCommands } from '../../srv/process-slash-commands';

function createHarness(
  sessionExtras: Record<string, any> = {},
  active = false,
  agent = 'codex',
  effortVariants: Record<string, string[]> = {},
) {
  const viewer: any = {};
  const session: any = {
    id: 'session-1',
    agent,
    permissionMode: 'yolo',
    model: 'gpt-test',
    totalCost: 1.5,
    totalUsage: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 3 },
    ...sessionExtras,
  };
  const messages: any[] = [];
  const saved: any[] = [];
  // 记录副作用调用，便于断言 rebuild 对 runtime 与后续 handleMessage 的影响。
  const calls: { clearedRuntimeAgents: any[]; handledMessages: any[] } = {
    clearedRuntimeAgents: [],
    handledMessages: [],
  };
  const deps = {
    activeProcesses: new Map(active ? [['session-1', {}]] : []),
    loadSession: () => session,
    getSessionAgent: () => agent,
    wsSend: (_viewer: any, message: any) => messages.push(message),

    clearRuntimeSessionId: (_session: any, options: any) => calls.clearedRuntimeAgents.push(options?.agent),
    saveSession: (target: any) => { Object.assign(session, target); saved.push(session); },
    sessionModelLabel: () => 'Test Model',
    buildSessionRuntimeMeta: () => ({ runtimeCount: 1 }),
    sendSessionList: () => {},
    logReplyHistoryServer: () => {},
    messageTextForCarryover: (message: any) => String(message?.content || ''),
    stripToolDataForRetry: (message: any) => message,
    resolveMessageAttachments: (attachments: any[]) => attachments.filter(item => item.storageState !== 'expired'),
    broadcastSessionSnapshot: () => {},
    broadcastSessionListForSession: () => {},
    handleMessage: (_viewer: any, message: any, options: any) => calls.handledMessages.push({ message, options }),
    getCodexModelMenuPayload: async () => ({ type: 'model_list' }),
    getOpencodeModelRefs: () => [],
    getOpencodeEffortVariants: (model: string | null) => effortVariants[String(model || '')] || [],
    getModelList: () => [],
    getClaudeModelMenuEntries: () => [],
    getClaudeModelMenuLabel: (model: string) => model,
    modelShortName: (model: string) => model,
    resolveClaudeModelInput: () => null,
  };
  Object.assign(deps, { contextReset: createSessionContextReset({ ...deps, stopRuntime: async () => {} }) });
  return { commands: createProcessSlashCommands(deps as any), deps, messages, saved, session, viewer, calls };
}

// 回归：`/model` 与 UI 选择器必须共用同一套档位回退规则。否则换到未声明 max 的模型后，
// 会话里仍留着 max，下一轮启动前校验会直接失败，表现为「换了模型却发不出消息」。
test('/model 切换后清空在新模型上不可用的档位并广播', () => {
  const { commands, messages, saved, session } = createHarness(
    { model: 'deepseek/deepseek-flash', reasoningEffort: 'max' },
    false,
    'opencode',
  );

  commands.handleSlashCommand({}, '/model zai/glm-5.3', 'session-1');

  assert.equal(session.model, 'zai/glm-5.3');
  assert.equal(session.reasoningEffort, null);
  assert.equal(saved.length, 1);
  assert.ok(messages.some((message) => message.type === 'reasoning_effort_changed' && message.reasoningEffort === null));
});

test('/model 切到仍声明该变体的模型时保留档位', () => {
  const { commands, messages } = createHarness(
    { model: 'deepseek/deepseek-flash', reasoningEffort: 'max' },
    false,
    'opencode',
    { 'deepseek/deepseek-v4-pro': ['max'] },
  );

  commands.handleSlashCommand({}, '/model deepseek/deepseek-v4-pro', 'session-1');

  assert.equal(messages.some((message) => message.type === 'reasoning_effort_changed'), false);
});

test('/help returns Codex-specific commands', () => {
  const { commands, messages } = createHarness();

  commands.handleSlashCommand({}, '/help', 'session-1');

  assert.equal(messages.at(-1).type, 'system_message');
  assert.match(messages.at(-1).message, /\/model \[名称\] — 查看\/切换 Codex 模型/);
});

test('unknown command returns help guidance', () => {
  const { commands, messages } = createHarness();

  commands.handleSlashCommand({}, '/not-real', 'session-1');

  assert.match(messages.at(-1).message, /未知指令: \/not-real/);
});

test('/mode saves a valid Codex permission mode', async () => {
  const { commands, messages, saved, session } = createHarness();

  await commands.handleSlashCommand({}, '/mode default', 'session-1');

  assert.equal(session.permissionMode, 'default');
  assert.equal(session.pendingThreadCarryover.reason, 'permission_mode_change');
  assert.deepEqual(saved, [session]);
  assert.deepEqual(messages.map((message: any) => message.type), ['system_message', 'mode_changed']);
});

test('Antigravity 旧 /mode 命令不能改权限或清除原生身份', async () => {
  const { commands, messages, saved, session, calls } = createHarness({ permissionMode: 'default' }, false, 'agy');

  await commands.handleSlashCommand({}, '/mode yolo', 'session-1');

  assert.equal(session.permissionMode, 'default');
  assert.deepEqual(saved, []);
  assert.deepEqual(calls.clearedRuntimeAgents, []);
  assert.match(messages.at(-1).message, /网页权限模式菜单/);
});

test('/cost reports Codex token totals', () => {
  const { commands, messages } = createHarness();

  commands.handleSlashCommand({}, '/cost', 'session-1');

  assert.match(messages.at(-1).message, /输入 10，缓存 2，输出 3/);
});

test('/clear is blocked while a process is active', () => {
  const { commands, messages, saved } = createHarness({}, true);

  commands.handleSlashCommand({}, '/clear', 'session-1');

  assert.match(messages.at(-1).message, /当前会话正在处理中/);
  assert.equal(saved.length, 0);
});

test('/clear 等待清理完成才报告成功，失败保留线程与正文并提示重试', async () => {
  const f = createHarness({ codexThreadId: 'thread-old', messages: [{ role: 'user', content: 'old' }] });
  let release: () => void;
  const commands = createProcessSlashCommands({ ...f.deps, clearSessionHistory: () => new Promise<void>(resolve => { release = resolve; }) } as any);
  const pending = commands.handleSlashCommand({}, '/clear', 'session-1');
  assert.equal(f.messages.length, 0);
  release!(); await pending;
  assert.match(f.messages.at(-1).message, /原生记录已清除/);
  const originalError = console.error; const errors: any[] = [];
  console.error = (...args) => { errors.push(args); };
  const failure = new Error('permission denied');
  try {
    const failing = createProcessSlashCommands({ ...f.deps, clearSessionHistory: async () => { throw failure; } } as any);
    await failing.handleSlashCommand({}, '/clear', 'session-1');
    assert.match(f.messages.at(-1).message, /未全部完成.*permission denied.*重试/);
    assert.equal(f.session.codexThreadId, 'thread-old'); assert.equal(f.session.messages.length, 1);
    assert.equal(f.saved.length, 0); assert.ok(errors.some(args => args.includes(failure)));
  } finally { console.error = originalError; }
});

test('/rebuild 对 OpenCode 不再拦截，清空 runtime 并以 carryover 重放', async () => {
  const { commands, messages, calls, session } = createHarness({
    agent: 'opencode',
    messages: [
      { role: 'user', content: '第一步' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '第二步' },
    ],
  }, false, 'opencode');

  await commands.handleSlashCommand({}, '/rebuild', 'session-1');

  // 不再出现「不支持」提示。
  assert.ok(messages.every((message: any) => !/不支持/.test(String(message?.message || ''))));

  // 必须按 opencode 维度清空 runtime（下次 spawn 不带 --session/--continue）。
  assert.deepEqual(calls.clearedRuntimeAgents, ['opencode']);

  // 必须走强制 carryover 重放，且重放的是重建后的最后一条用户输入。
  assert.equal(calls.handledMessages.length, 1);
  const { message, options } = calls.handledMessages[0];
  assert.equal(message.agent, 'opencode');
  assert.equal(message.text, '第二步');
  assert.equal(options.forceThreadCarryover, true);
  assert.equal(options.threadResetReason, 'manual_rebuild');
  assert.ok(Array.isArray(options.carryoverHistoryMessages));

  // 展示历史必须保留 anchor 之前的原始回合顺序。
  assert.deepEqual(session.messages.slice(0, 2), [
    { role: 'user', content: '第一步' },
    { role: 'assistant', content: '好的' },
  ]);
});

test('/rebuild 在会话处理中时提示等待', async () => {
  const { commands, messages, calls } = createHarness({ agent: 'opencode' }, true, 'opencode');

  await commands.handleSlashCommand({}, '/rebuild', 'session-1');

  assert.match(messages.at(-1).message, /当前会话正在处理中/);
  assert.equal(calls.handledMessages.length, 0);
});

test('/clear 同步失败报告清理已完成，不误导用户重试删除', async () => {
  const h = createHarness();
  const commands = createProcessSlashCommands({ ...h.deps, clearSessionHistory: async () => ({ synchronized: false }) } as any);
  await commands.handleSlashCommand(h.viewer, '/clear', h.session.id);
  const message = h.messages.at(-1).message;
  assert.match(message, /已清除.*实时同步失败.*重新载入/);
  assert.doesNotMatch(message, /再次执行|重试/);
});

test('/clear 将事件日志压缩失败明确告知用户，不误报为实时同步失败', async () => {
  const h = createHarness();
  const commands = createProcessSlashCommands({ ...h.deps,
    clearSessionHistory: async () => ({ synchronized: true, maintenanceFailed: true }),
  } as any);
  await commands.handleSlashCommand(h.viewer, '/clear', h.session.id);
  assert.ok(h.messages.some(message => /历史事件日志压缩失败/.test(message.message)));
  assert.ok(!h.messages.some(message => /实时同步失败/.test(message.message)));
});

test('重建时纯附件已过期会在关闭旧线程前停止，有正文时明确提示已跳过附件', async () => {
  for (const content of ['', '保留文字']) {
    const messages = [
      { role: 'user', content, clientMessageId: 'original', attachments: [{ id: 'expired', storageState: 'expired' }] },
      { role: 'assistant', content: '原始回复' },
    ];
    const h = createHarness({ messages });
    await h.commands.handleSlashCommand({}, '/rebuild', 'session-1', { rebuildAnchor: { clientMessageId: 'original' } });
    if (!content) {
      assert.deepEqual(h.calls.clearedRuntimeAgents, []);
      assert.equal(h.calls.handledMessages.length, 0);
      assert.deepEqual(h.session.messages, messages);
      assert.match(h.messages.at(-1).message, /附件已失效/);
    } else {
      assert.equal(h.calls.handledMessages[0].message.text, content);
      assert.match(h.session.messages.at(-1).content, /1 个附件已失效/);
    }
  }
});

test('重建拒绝失效的显式选择，省略锚点或 null 才能默认重放最后一条', async () => {
  for (const rebuildAnchor of [{}, { clientMessageId: '  ', timestamp: '' }, { clientMessageId: 5, timestamp: 'same' }, false, '', 'wrong', null, undefined]) {
    const h = createHarness({ messages: [{ role: 'user', messageId: 'source', timestamp: 'same', content: '末条请求' }] });
    let stopped = 0;
    const commands = createProcessSlashCommands({
      ...h.deps, contextReset: createSessionContextReset({ ...h.deps, stopRuntime: async () => { stopped++; } }),
    } as any);
    await commands.handleSlashCommand(h.viewer, '/rebuild', h.session.id, { rebuildAnchor });
    const allowed = rebuildAnchor == null;
    assert.equal(stopped, allowed ? 1 : 0);
    assert.equal(h.calls.handledMessages.length, allowed ? 1 : 0);
    if (!allowed) {
      assert.equal(h.saved.length, 0);
      assert.match(h.messages.at(-1).message, /锚点已失效/);
    }
  }
});

test('显式重建要求唯一命中用户消息，旧时间戳重复或客户端 ID 重复时保留原线程', async () => {
  for (const rebuildAnchor of [{ timestamp: 'same' }, { clientMessageId: 'duplicate' }, { timestamp: 'unique' }]) {
    const messages = [
      { role: 'user', content: 'A', timestamp: 'same', clientMessageId: 'duplicate' },
      { role: 'user', content: 'B', timestamp: 'same', clientMessageId: 'duplicate' },
      { role: 'user', content: 'C', timestamp: 'unique' },
      { role: 'assistant', content: '回答', timestamp: 'unique' },
    ];
    const h = createHarness({ messages });
    let stopped = 0;
    const commands = createProcessSlashCommands({
      ...h.deps, contextReset: createSessionContextReset({ ...h.deps, stopRuntime: async () => { stopped++; } }),
    } as any);
    await commands.handleSlashCommand(h.viewer, '/rebuild', h.session.id, { rebuildAnchor });
    if (rebuildAnchor.timestamp === 'unique') {
      assert.equal(stopped, 1);
      assert.equal(h.calls.handledMessages[0].message.text, 'C');
    } else {
      assert.equal(stopped, 0);
      assert.equal(h.saved.length, 0);
      assert.equal(h.calls.handledMessages.length, 0);
      assert.match(h.messages.at(-1).message, /锚点已失效/);
    }
  }
});
