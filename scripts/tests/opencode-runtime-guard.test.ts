import assert from 'node:assert/strict';
import test from 'node:test';

import { REPEAT_TOOL_LIMIT, setupOpenCodeRuntime } from '../../srv/opencode-runtime';
import { listPendingOpencodeTasks } from '../../srv/opencode-idle-watch';

/** 构造最小 entry；proc.kill 记录收到的信号，便于断言看门狗是否真的终止了进程。 */
function createEntry() {
  const killed: string[] = [];
  const entry: any = {
    agent: 'opencode',
    ws: { readyState: 1 },
    // process-runner 会注入 sendRuntimeMessage；生产 entry 一定有，测试里用空实现占位。
    sendRuntimeMessage: () => {},
    segments: [],
    toolCalls: [],
    fullText: '',
    proc: {
      exitCode: null as number | null,
      kill(signal: string) {
        killed.push(signal);
        entry.proc.exitCode = 0;
      },
    },
  };
  return { entry, killed };
}

function createRuntime(overrides: Record<string, any> = {}) {
  return setupOpenCodeRuntime({
    processEnv: {},
    OPENCODE_PATH: 'opencode',
    wsSend: () => {},
    loadSession: () => null,
    saveSession: () => {},
    getRuntimeSessionState: () => null,
    getFallbackRuntimeSessionState: () => null,
    setRuntimeSessionState: () => {},
    getRuntimeSessionId: () => null,
    // 默认无显式 variants：只有内置 low/high 可用；需要 max 的用例自行注入。
    getOpencodeEffortVariants: () => [],
    ...overrides,
  });
}

function toolEvent(id: string, tool: string, state: Record<string, any>) {
  return { type: 'tool_use', sessionID: 'ses_guard', part: { callID: id, tool, state } };
}

/** 连续重复场景的构造器：同一条命令只换 callID。 */
function repeatedBashEvent(index: number, command = 'git add a && git commit -m x') {
  return toolEvent(`call_${index}`, 'bash', { status: 'error', input: { command } });
}

test('错误状态的工具调用会投影 state.error，而不是留空', () => {
  const runtime = createRuntime();
  const { entry } = createEntry();

  runtime.processOpenCodeEvent(entry, toolEvent('call_err', 'bash', {
    status: 'error',
    input: { command: 'pnpm test 2>&1 | tail -6' },
    error: 'The user has specified a rule which prevents you from using this specific tool call',
  }), 'session-1');

  assert.equal(entry.segments.length, 1);
  assert.match(entry.segments[0].result, /prevents you from using this specific tool call/);
  assert.equal(entry.segments[0].meta.status, 'error');
});

test('error 是终态：失败的工具调用也要收尾，不能被当成「仍在等子代理」', () => {
  const sent: any[] = [];
  const runtime = createRuntime();
  const { entry } = createEntry();
  entry.sendRuntimeMessage = (message: any) => sent.push(message);

  runtime.processOpenCodeEvent(entry, toolEvent('call_task_err', 'task', {
    status: 'error',
    input: { subagent_type: 'explore', description: '查依赖用法' },
    error: 'permission denied',
  }), 'session-1');

  // done 必须置位，否则界面一直转圈、看门狗一直判「在等子代理」。
  assert.equal(entry.toolCalls[0].done, true);
  assert.ok(sent.some((message) => message.type === 'tool_end'), 'error 终态也要发 tool_end');
  assert.deepEqual(listPendingOpencodeTasks({ toolCalls: entry.toolCalls }), []);
});

test('同一工具调用连续重复达到阈值会终止进程并写明原因', () => {
  const logs: any[] = [];
  const sent: any[] = [];
  const runtime = createRuntime({
    plog: (level: string, event: string, payload: any) => logs.push([level, event, payload]),
    wsSend: (_ws: any, message: any) => sent.push(message),
  });
  const { entry, killed } = createEntry();
  for (let index = 0; index < REPEAT_TOOL_LIMIT - 1; index += 1) {
    runtime.processOpenCodeEvent(entry, repeatedBashEvent(index), 'session-1');
  }
  assert.deepEqual(killed, [], '阈值以内不应终止进程');

  runtime.processOpenCodeEvent(entry, repeatedBashEvent(REPEAT_TOOL_LIMIT), 'session-1');

  assert.deepEqual(killed, ['SIGTERM']);
  assert.match(entry.fullText, new RegExp(`检测到同一工具调用连续重复 ${REPEAT_TOOL_LIMIT} 次`));
  assert.ok(entry.segments.some((segment: any) => segment.type === 'text' && /连续重复/.test(segment.text)));
  assert.ok(sent.some((message) => message.type === 'system_message' && /连续重复/.test(message.message)));
  assert.ok(logs.some(([, event]) => event === 'opencode_repeat_tool_loop_halted'));
  assert.ok(logs.some(([, event]) => event === 'opencode_repeat_halt_sigterm_send'));
  assert.equal(entry.repeatLoopHalted, true);
});

test('重放历史事件只恢复重复计数，不终止进程；后续实时事件仍能命中阈值', () => {
  const sent: any[] = [];
  const runtime = createRuntime({ wsSend: (_ws: any, message: any) => sent.push(message) });
  const { entry, killed } = createEntry();

  // 模拟重启恢复：output.jsonl 里的历史事件重放，超过阈值也不能产生任何副作用。
  for (let index = 0; index <= REPEAT_TOOL_LIMIT; index += 1) {
    runtime.processOpenCodeEvent(entry, repeatedBashEvent(index), 'session-1', { replay: true });
  }

  assert.deepEqual(killed, [], '重放不能终止进程');
  assert.equal(entry.repeatLoopHalted, undefined);
  assert.equal(sent.length, 0, '重放不能补发系统提示');
  // 计数被恢复，说明后续实时事件仍能继续判定。
  assert.equal(entry.toolRepeatGuard.count, REPEAT_TOOL_LIMIT + 1);

  runtime.processOpenCodeEvent(entry, repeatedBashEvent(REPEAT_TOOL_LIMIT + 1), 'session-1');
  assert.deepEqual(killed, ['SIGTERM']);
  assert.equal(entry.repeatLoopHalted, true);
});

test('step_finish reason=error 会记下失败结论，供 finalize 输出可见提示', () => {
  const logs: any[] = [];
  const runtime = createRuntime({
    plog: (level: string, event: string, payload: any) => logs.push([level, event, payload]),
  });
  const { entry } = createEntry();

  runtime.processOpenCodeEvent(entry, {
    type: 'step_finish',
    sessionID: 'ses_guard',
    part: { reason: 'error', tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } }, cost: 0 },
  }, 'session-1');

  // provider 限流/鉴权失败时整条流只有这一个事件，不能静默丢弃。
  assert.match(String(entry.opencodeStepError), /模型请求失败/);
  assert.ok(logs.some(([, event]) => event === 'opencode_step_error'));
});

test('中间插入其它工具调用会重置重复计数', () => {
  const runtime = createRuntime();
  const { entry, killed } = createEntry();

  for (let index = 0; index < 6; index += 1) {
    runtime.processOpenCodeEvent(entry, toolEvent(`bash_${index}`, 'bash', {
      status: 'completed',
      input: { command: 'pnpm test' },
    }), 'session-1');
    runtime.processOpenCodeEvent(entry, toolEvent(`read_${index}`, 'read', {
      status: 'completed',
      input: { filePath: 'a.ts' },
    }), 'session-1');
  }

  assert.deepEqual(killed, [], '被其它调用打断的相同命令不应触发看门狗');
  assert.equal(entry.toolCalls.length, 12);
});

// 服务通道直接传递结构化输入，不能再用废弃的 CLI 参数验证业务规则。
test('清空 runtime 后原生输入不再续接旧会话', () => {
  const resumed = createRuntime({ getRuntimeSessionId: () => 'ses_existing' }).buildOpenCodeSpawnSpec(
    { cwd: '/tmp/work', permissionMode: 'yolo' }, { inputText: '继续' });
  assert.equal(resumed.opencodeInput.runtimeId, 'ses_existing');
  const fresh = createRuntime().buildOpenCodeSpawnSpec({ cwd: '/tmp/work' }, { inputText: '继续' });
  assert.equal(fresh.opencodeInput.runtimeId, null);
  assert.equal(fresh.resume, false);
  assert.deepEqual(fresh.args, ['serve', '--hostname', '127.0.0.1', '--port', '0']);
});

test('消息与附件按结构化字段传递，不受 CLI --file 贪婪解析影响', () => {
  const spec = createRuntime().buildOpenCodeSpawnSpec(
    { cwd: '/tmp/work', model: 'p/deepseek-flash' },
    { inputText: '看图', attachments: [{ path: '/abs/a.jpg' }, { path: '/abs/b.png' }] });
  assert.equal(spec.opencodeInput.text, '看图');
  assert.equal(spec.opencodeInput.model, 'p/deepseek-flash');
  assert.deepEqual(spec.opencodeInput.attachments.map(item => item.path), ['/abs/a.jpg', '/abs/b.png']);
});

test('思考强度按原值传递 variant，Default 不覆盖原生默认', () => {
  const runtime = createRuntime({ getOpencodeEffortVariants: () => ['max'] });
  const variant = (reasoningEffort: string | null) => runtime.buildOpenCodeSpawnSpec(
    { cwd: '/tmp/work', model: 'deepseek/deepseek-flash', reasoningEffort }, { inputText: '继续' }).opencodeInput.variant;
  for (const value of ['high', 'low', 'max']) assert.equal(variant(value), value);
  for (const value of [null, 'default', 'medium']) assert.equal(variant(value), null);
});

// 回归：opencode 对未知变体是静默忽略。配置删掉 variants.max 后必须启动即报错，
// 否则界面显示 Max、实际跑默认档，用户和日志都看不出差别。
test('配置未声明的档位在 spawn 前报错，不下发 --variant', () => {
  const runtime = createRuntime({ getOpencodeEffortVariants: () => [] });
  const spec = runtime.buildOpenCodeSpawnSpec(
    { cwd: '/tmp/work', model: 'deepseek/deepseek-flash', permissionMode: 'yolo', reasoningEffort: 'max' },
    { inputText: '继续' },
  );
  assert.ok(spec.error, '未声明 max 时必须返回 error');
  assert.match(spec.error, /variants/);
  assert.equal(spec.args, undefined);
});
