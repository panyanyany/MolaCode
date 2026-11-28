import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCodexAppServerManager } from '../../srv/codex-app-server';
import { setupProcessRunner } from '../../srv/process-runner';
import { FakeProcess } from './codex-app-server-fixture';
import { BLOCKING_USER_INPUT_TOOL_NAME } from '../../srv/codex-blocking-tool';
import { createAgentRuntime } from '../../lib/agent-runtime.js';

/** 只替换外部进程；service、manager、身份占用、持久化与业务收尾都走生产入口。 */
function harness(projectRuntime = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'user-input-stop-'));
  const proc = new FakeProcess(); const logs: any[] = []; const saved: any[] = [];
  const viewer = () => ({ readyState: 1, sessionEventAcks: new Map(), sent: [] as any[],
    send(raw: string) { this.sent.push(JSON.parse(raw)); } });
  const first = viewer(); const second = viewer(); const outsider = viewer();
  const session: any = { id: 'stop-session', agent: 'codex', cwd: root, messages: [] };
  const bindings = new Map([[first, session.id], [second, session.id], [outsider, 'other-session']]);
  const activeProcesses = new Map();
  const plog = (level: string, event: string, details: any) => logs.push({ level, event, ...details });
  const manager = createCodexAppServerManager({ spawnProcess: () => proc, plog });
  const runner = setupProcessRunner({ rootDir: root, sessionsDir: root, attachmentsDir: root,
    maxMessageAttachments: 4, initialHistoryCount: 12, activeProcesses, wsSessionMap: bindings, codexAppServer: manager,
    loadSession: (id: string) => id === session.id ? session : null,
    saveSession: (value: any) => saved.push(structuredClone(value)), sendSessionList() {},
    getAuthenticatedClients: () => [first, second, outsider], getProjects: () => [],
    getSessionAgent: () => 'codex', sessionModelLabel: () => '', buildSessionRuntimeMeta: () => ({}),
    buildSessionModelMeta: () => ({}), resolveSessionDisplayModel: () => '', getRuntimeSessionId: () => session.codexThreadId,
    runtime: { processRuntimeEvent: projectRuntime
      ? createAgentRuntime({ wsSend: (ws: any, message: any) => ws.sent.push(message), plog }).processRuntimeEvent
      : () => {}, buildCodexSpawnSpec: () => ({ cwd: root }) },
    plog, wsSend: (viewer: any, message: any) => {
      if (viewer.sent) viewer.sent.push(message); else viewer.send?.(JSON.stringify(message));
    },
    sendNotification() {}, shouldSendTaskCompletionNotification: () => false,
    sessionEventStore: { appendAndCommit: (_session: any, event: any, commit: any) => {
      const stored = { ...event, sessionSeq: 1 }; commit(stored); return stored;
    } },
  });
  const ask = () => {
    proc.emitLine({ id: 900 + proc.turnCount, method: 'item/tool/call', params: { threadId: 'thread-1',
      turnId: `turn-${proc.turnCount}`, callId: `question-${proc.turnCount}`, tool: BLOCKING_USER_INPUT_TOOL_NAME,
      arguments: { questions: [{ id: 'choice', header: '决定', question: '如何继续？', isSecret: true }] } } });
    const request = manager.getUserInputRequests(session.id).at(-1);
    return { type: 'stop_user_input', sessionId: session.id, requestId: request.requestId,
      threadId: request.threadId, turnId: request.turnId };
  };
  return { root, proc, logs, saved, first, second, outsider, session, activeProcesses, bindings, manager, runner, ask,
    async start() { runner.handleMessage(first, { sessionId: session.id, text: '开始', clientMessageId: `start-${proc.turnCount}` }); await flush(); },
    cleanup() { manager.closeAll(); proc.emit('close', 0, 'SIGTERM'); fs.rmSync(root, { recursive: true, force: true }); },
  };
}
async function flush() { await new Promise(resolve => setImmediate(resolve)); }

// 错误示范：只按 sessionId 调用通用 interrupt，旧页面可能停止下一轮任务。
test('双页停止只占用原问题一次；accepted 不结束任务，真正终态才收尾', async () => {
  const h = harness();
  try {
    await h.start(); const command = h.ask(); const entry = h.activeProcesses.get(h.session.id);
    const stopping = h.runner.handleStopUserInput(h.first, command);
    assert.equal(h.manager.getUserInputRequests(h.session.id).at(-1).status, 'stopping');
    await h.runner.handleStopUserInput(h.second, command);
    await h.runner.handleStopUserInput(h.outsider, command);
    assert.equal(h.proc.requests.filter(message => message.method === 'turn/interrupt').length, 1);
    assert.equal(h.second.sent.find((message: any) => message.type === 'user_input_result').accepted, false);
    assert.equal(h.outsider.sent.at(-1).accepted, false);
    const rpc = h.proc.requests.at(-1); h.proc.emitLine({ id: rpc.id, result: {} }); await stopping;
    assert.equal(h.first.sent.find((message: any) => message.type === 'user_input_result').accepted, true);
    assert.equal(h.activeProcesses.get(h.session.id), entry); assert.equal(entry.finalized, false);
    assert.ok(!h.first.sent.some((message: any) => message.type === 'done'));
    h.proc.emitLine({ method: 'turn/completed', params: { turn: { id: command.turnId, status: 'interrupted' } } });
    await flush(); assert.equal(h.activeProcesses.size, 0); assert.equal(entry.finalized, true);
  } finally { h.cleanup(); }
});

for (const winner of ['answer', 'stop']) {
  test(`${winner} 先占用时另一操作不能生效，秘密答案只进入原 RPC`, async () => {
    const h = harness(); const secret = 'PRIVATE_STOP_RACE_ANSWER';
    try {
      await h.start(); const command = h.ask();
      const answer = () => h.runner.handleAnswerUserInput(h.second, { sessionId: h.session.id,
        requestId: command.requestId, answers: { choice: { answers: [secret] } } });
      if (winner === 'answer') {
        answer(); await h.runner.handleStopUserInput(h.first, command);
        assert.equal(h.proc.requests.filter(message => message.method === 'turn/interrupt').length, 0);
        const replies = h.proc.requests.filter(message => message.id === 901 && message.result);
        assert.equal(replies.length, 1); assert.ok(replies[0].result.contentItems[0].text.includes(secret));
      } else {
        const stopping = h.runner.handleStopUserInput(h.first, command); answer();
        const rpc = h.proc.requests.at(-1); h.proc.emitLine({ id: rpc.id, result: {} }); await stopping;
        assert.equal(h.proc.requests.some(message => message.id === 901 && message.result), false);
        assert.equal(h.second.sent.find((message: any) => message.type === 'user_input_result').accepted, false);
      }
      assert.ok(!JSON.stringify({ session: h.session, saved: h.saved, first: h.first.sent,
        second: h.second.sent, logs: h.logs }).includes(secret));
    } finally { h.cleanup(); }
  });
}

test('旧问题和伪造任务身份不能停止新任务，命令字段必须严格校验', async () => {
  const h = harness();
  try {
    await h.start(); const old = h.ask();
    h.manager.answerUserInput(h.session.id, old.requestId, { choice: { answers: ['继续'] } });
    h.proc.emitLine({ method: 'item/completed', params: { threadId: old.threadId, turnId: old.turnId, item: {
      id: 'question-1', type: 'dynamicToolCall', tool: BLOCKING_USER_INPUT_TOOL_NAME, status: 'completed', success: true,
    } } });
    h.proc.emitLine({ method: 'turn/completed', params: { turn: { id: old.turnId, status: 'completed' } } });
    await flush(); await h.start(); const current = h.ask();
    for (const command of [old, { ...current, threadId: 'other-thread' }, { ...current, turnId: 'old-turn' },
      { ...current, untrusted: true }]) await h.runner.handleStopUserInput(h.first, command);
    assert.equal(h.proc.requests.filter(message => message.method === 'turn/interrupt').length, 0);
    assert.equal(h.manager.getUserInputRequests(h.session.id).at(-1).status, 'pending');
    assert.equal(h.activeProcesses.size, 1);
  } finally { h.cleanup(); }
});

for (const kind of ['rejected', 'timeout']) {
  test(`停止 ${kind} 保留任务且只公开安全错误，原堆栈可定位`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = harness();
    try {
      await h.start(); const command = h.ask(); const entry = h.activeProcesses.get(h.session.id);
      const stopping = h.runner.handleStopUserInput(h.first, command);
      if (kind === 'rejected') h.proc.emitLine({ id: h.proc.requests.at(-1).id,
        error: { code: -32000, message: '/private/user-input: interrupt rejected' } });
      else t.mock.timers.tick(30_000);
      await stopping;
      assert.equal(h.activeProcesses.get(h.session.id), entry); assert.equal(entry.finalized, false);
      assert.equal(h.manager.getUserInputRequests(h.session.id).at(-1).status, kind === 'rejected' ? 'pending' : 'stopping');
      const failure = h.logs.find(log => log.event === 'session_user_input_failed');
      assert.equal(failure.stage, 'stop'); assert.ok(failure.stack);
      assert.equal(h.first.sent.find((message: any) => message.type === 'user_input_result').accepted, false);
      assert.ok(!JSON.stringify(h.first.sent).includes('/private/user-input'));
      assert.ok(!h.first.sent.some((message: any) => message.type === 'done'));
    } finally { h.cleanup(); t.mock.timers.reset(); }
  });
}

test('D4无法确认停止向双页显示安全错误，保持运行态，实际退出才收尾', async () => {
  const h = harness(); const failure = new Error('/private/runtime: kill failed');
  try {
    await h.start(); const entry = h.activeProcesses.get(h.session.id);
    h.proc.kill = () => { throw failure; };
    h.proc.emitLine({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: {
      type: 'agentMessage', id: 'old-async', delivery: 'async', text: '问题？', questions: [{ title: '问题？' }],
    } } });
    for (const viewer of [h.first, h.second]) {
      const message = viewer.sent.find((message: any) => message.type === 'system_message');
      assert.match(message.message, /无法确认原任务已停止/);
      assert.equal(message.format, 'user-input-failure');
      assert.ok(!JSON.stringify(viewer.sent).includes('/private/runtime'));
      assert.ok(!viewer.sent.some((message: any) => message.type === 'done'));
    }
    assert.ok(!h.outsider.sent.some((message: any) => message.type === 'system_message'));
    assert.equal(h.activeProcesses.get(h.session.id), entry); assert.equal(entry.finalized, false);
    const logged = h.logs.find(log => log.event === 'codex_user_input_stop_failed');
    assert.equal(logged.stack, failure.stack); assert.equal(logged.stage, 'stop-unconfirmed');
    h.proc.emit('close', 0, 'SIGTERM'); await flush();
    assert.equal(h.activeProcesses.size, 0); assert.equal(entry.finalized, true);
    assert.ok(h.first.sent.some((message: any) => message.type === 'done'));
    assert.ok(!JSON.stringify(h.saved).includes('/private/runtime'));
  } finally { h.proc.emit('close', 0, 'SIGTERM'); h.cleanup(); }
});

// 错误示范：旧 state 的 timeout/close 回调仅判断 has(sessionId)，会误收尾新 entry。
test('旧进程延迟失败和退出不得广播或收尾同会话的新业务条目', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness();
  try {
    await h.start(); const original = h.activeProcesses.get(h.session.id);
    h.proc.emitLine({ id: 950, method: 'item/tool/requestUserInput', params: { threadId: 'thread-1', turnId: 'turn-1',
      itemId: 'nonblocking', isBlocking: false, questions: [{ id: 'q', header: '问题', question: '决定？' }] } });
    const replacement = { ...original, finalized: false }; h.activeProcesses.set(h.session.id, replacement);
    const sentBefore = h.first.sent.length;
    t.mock.timers.tick(30_000); await flush();
    assert.equal(h.first.sent.length, sentBefore);
    h.proc.emit('close', 0, 'SIGTERM'); await flush();
    assert.equal(h.activeProcesses.get(h.session.id), replacement); assert.equal(replacement.finalized, false);
    assert.equal(h.first.sent.length, sentBefore);
  } finally { h.proc.emit('close', 0, 'SIGTERM'); h.cleanup(); t.mock.timers.reset(); }
});

// 错误示范：拒绝异步请求后只留下通用错误，用户连刚才被问了什么也看不到。
for (const source of ['async', 'async-null', 'nonblocking']) {
  test(`${source} 不可阻塞提问真实停止后保留只读正文与选项，刷新数据可恢复且不可作答`, async () => {
    const h = harness(true);
    const title = '耗时报告放在哪里？';
    const labels = ['气泡菜单＋命令行', '只提供命令行'];
    try {
      await h.start();
      const params = { threadId: 'thread-1', turnId: 'turn-1' };
      if (source.startsWith('async')) h.proc.emitLine({ method: 'item/started', params: { ...params, item: {
        id: 'unsupported', type: 'agentMessage', delivery: 'async', text: '不重复原正文',
        questions: [{ title, options: source === 'async-null' ? null : labels, answers: ['PRIVATE_ANSWER'], internal: 'PRIVATE_FIELD' }],
      } } });
      else h.proc.emitLine({ id: 977, method: 'item/tool/requestUserInput', params: { ...params,
        itemId: 'unsupported', isBlocking: false, questions: [{ id: 'q', header: '入口', question: title,
          options: labels.map(label => ({ label, description: '说明' })), answers: ['PRIVATE_ANSWER'] }],
      } });
      assert.deepEqual(h.proc.killSignals, ['SIGTERM']);
      assert.equal(h.first.sent.some((message: any) => message.text?.includes('原任务已停止')), false);
      h.proc.emit('close', 0, 'SIGTERM'); await flush();
      const notice = h.first.sent.find((message: any) => message.type === 'text_delta' && message.text?.includes(title));
      assert.ok(notice, '真正退出后，失败问题应通过现有正文链路发给观看页面');
      assert.ok(h.second.sent.some((message: any) => message.type === 'text_delta' && message.text === notice.text));
      assert.ok(!h.outsider.sent.some((message: any) => message.text?.includes(title)));
      assert.match(notice.text, /未进入等待，原任务已停止/);
      for (const label of source === 'async-null' ? [] : labels) assert.ok(notice.text.includes(label));
      const stored = h.session.messages.filter((message: any) => message.role === 'assistant');
      assert.equal(stored.length, 1);
      assert.equal(stored[0].content.split(title).length - 1, 1);
      assert.ok(h.saved.some((session: any) => session.messages.some((message: any) => message.content?.includes(title))));
      assert.deepEqual(h.manager.getUserInputRequests(h.session.id), []);
      assert.ok(!JSON.stringify({ session: h.session, saved: h.saved, sent: h.first.sent, logs: h.logs }).includes('PRIVATE_ANSWER'));
      assert.ok(!JSON.stringify({ session: h.session, sent: h.first.sent }).includes('PRIVATE_FIELD'));
      assert.ok(!JSON.stringify(h.logs).includes(title), '问题原文不进入错误日志');
    } finally { h.cleanup(); }
  });
}

test('异常阻塞提问完整追加在已有气泡末尾，真实终态后可发送普通消息', async () => {
  const h = harness(true);
  const original = '这是任务已有正文。\n\n```txt\n尚未闭合的代码块';
  const outline = '大纲开始\n' + '<路径>/tmp/proposal.md *标点*\n'.repeat(5000) + '大纲结束';
  try {
    await h.start();
    const params = { threadId: 'thread-1', turnId: 'turn-1' };
    h.proc.emitLine({ method: 'item/completed', params: { ...params,
      item: { id: 'body', type: 'agentMessage', text: original } } });
    h.proc.emitLine({ id: 978, method: 'item/tool/call', params: { ...params,
      callId: 'invalid-question', tool: BLOCKING_USER_INPUT_TOOL_NAME, arguments: { questions: [
        { id: 'long', header: '大纲', question: outline, options: [{ label: '继续', description: '按大纲' }] },
        { id: 'missing', header: '缺失' },
        { id: 'wrong', header: '类型', question: { private: 'PRIVATE_ANSWER' } },
      ] } } });
    assert.deepEqual(h.proc.killSignals, ['SIGTERM']);
    assert.deepEqual(h.manager.getUserInputRequests(h.session.id), []);
    assert.ok(!h.first.sent.some(message => message.type === 'done'));
    h.proc.emit('close', 0, 'SIGTERM'); await flush();
    assert.equal(h.activeProcesses.size, 0);

    // 同一正文在两端实时收到，且完整保存在能用于刷新恢复的同一个助手气泡中。
    const bubbles = h.saved.at(-1).messages.filter((message: any) => message.role === 'assistant');
    assert.equal(bubbles.length, 1);
    const body = bubbles[0].content;
    assert.equal(body.slice(0, original.length), original);
    assert.match(body.slice(original.length), /^\n{2,}---\n\n/);
    assert.deepEqual(bubbles[0].segments.map((segment: any) => segment.type), ['text', 'text']);
    assert.equal(bubbles[0].segments[0].text, original);
    assert.equal(bubbles[0].segments[1].format, 'user-input-failure');
    assert.match(bubbles[0].segments[1].text, /^\n+---\n\n/);
    for (const part of ['提问正文超过 8192 的长度上限', '缺少提问正文', '提问正文类型错误',
      outline, '继续：按大纲']) {
      assert.ok(body.includes(part), part.slice(0, 40));
    }
    for (const viewer of [h.first, h.second]) {
      assert.ok(viewer.sent.some(message => message.type === 'text_delta' && message.separateTextSegment === true && message.text?.includes('大纲结束')));
      assert.ok(viewer.sent.some(message => message.type === 'done'));
    }
    assert.ok(!JSON.stringify(h.saved).includes('PRIVATE_ANSWER'));

    h.runner.handleMessage(h.first, { sessionId: h.session.id, text: '我想调整大纲', clientMessageId: 'follow-up' });
    await flush();
    assert.equal(h.proc.turnCount, 2);
    assert.ok(h.session.messages.some((message: any) => message.role === 'user' && message.content === '我想调整大纲'));
  } finally { h.cleanup(); }
});

// 错误示范：exec 让出执行权后，外层 turn 正常完成会取消仍待回答的动态 RPC。
for (const ending of ['turn', 'item', 'resolved']) {
  test(`未作答问题被 ${ending} 提前结束必须失败收尾并保存只读问题，不伪称等待确认`, async () => {
    const h = harness(true);
    try {
      await h.start(); const command = h.ask();
      assert.ok(h.logs.some(log => log.event === 'session_user_input_published' && log.candidateViewerCount === 2
        && log.requests.some((request: any) => request.requestId === command.requestId && request.status === 'pending')));
      const params = { threadId: command.threadId, turnId: command.turnId };
      if (ending === 'turn') h.proc.emitLine({ method: 'turn/completed', params: { turn: { id: command.turnId, status: 'completed' } } });
      if (ending === 'item') h.proc.emitLine({ method: 'item/completed', params: { ...params, item: {
        id: 'question-1', type: 'dynamicToolCall', tool: BLOCKING_USER_INPUT_TOOL_NAME, status: 'failed', contentItems: [],
      } } });
      if (ending === 'resolved') h.proc.emitLine({ method: 'serverRequest/resolved', params: { ...params, requestId: 901 } });
      assert.deepEqual(h.proc.killSignals, ['SIGTERM']);
      assert.ok(!h.first.sent.some((message: any) => message.type === 'done'), '必须等原进程真实退出');
      h.proc.emit('close', 0, 'SIGTERM'); await flush();
      assert.equal(h.activeProcesses.size, 0);
      const text = h.session.messages.filter((message: any) => message.role === 'assistant').map((message: any) => message.content).join('\n');
      assert.match(text, /提问等待被提前结束/); assert.match(text, /如何继续/);
      assert.ok(!text.includes('此次提问未进入等待'));
      assert.ok(h.second.sent.some((message: any) => message.type === 'text_delta' && message.text?.includes('提问等待被提前结束')));
      assert.ok(h.logs.some(log => log.event === 'codex_user_input_wait_ended' && log.stack
        && log.source === ({ turn: 'turn-completed', item: 'tool-completed', resolved: 'rpc-resolved' })[ending]));
      assert.ok(!JSON.stringify(h.logs).includes('如何继续'), '诊断日志不包含问题或答案正文');
    } finally { h.cleanup(); }
  });
}

// 一张卡片的关闭会停止整个原 turn；同轮其它未答问题的取消不是模型擅自结束。
test('多问题关闭其中一张时，同轮其余问题取消不误报提前结束故障', async () => {
  const h = harness(true);
  try {
    await h.start(); const command = h.ask();
    h.proc.emitLine({ id: 991, method: 'item/tool/call', params: { threadId: command.threadId, turnId: command.turnId,
      callId: 'other-question', tool: BLOCKING_USER_INPUT_TOOL_NAME,
      arguments: { questions: [{ id: 'other', header: '另一问题', question: '还需要什么？' }] } } });
    const stopping = h.runner.handleStopUserInput(h.first, command);
    h.proc.emitLine({ id: h.proc.requests.at(-1).id, result: {} }); await stopping;
    h.proc.emitLine({ method: 'serverRequest/resolved', params: { threadId: command.threadId, requestId: 991 } });
    assert.deepEqual(h.proc.killSignals, [], '其它问题取消不能触发故障停机');
    h.proc.emitLine({ method: 'turn/completed', params: { turn: { id: command.turnId, status: 'interrupted' } } });
    await flush();
    assert.equal(h.activeProcesses.size, 0);
    assert.ok(!h.logs.some(log => log.event === 'codex_user_input_wait_ended'));
    assert.ok(!JSON.stringify(h.session.messages).includes('提问等待被提前结束'));
  } finally { h.cleanup(); }
});

// 错误示范：单个 RPC 取消就只保存该题，或将整轮问题截断到单请求的八题上限。
for (const ending of ['turn', 'resolved', 'item']) {
  test(`整轮 ${ending} 失败按请求完整保存九组问题，双页和落盘一致`, async () => {
    const h = harness(true);
    try {
      await h.start();
      for (let index = 0; index < 9; index++) h.proc.emitLine({ id: 1000 + index, method: 'item/tool/call', params: {
        threadId: 'thread-1', turnId: 'turn-1', callId: `many-${index}`, tool: BLOCKING_USER_INPUT_TOOL_NAME,
        arguments: { questions: [{ id: 'choice', header: '选择', question: `独立问题编号${index}？` }] },
      } });
      if (ending === 'turn') h.proc.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
      if (ending === 'resolved') h.proc.emitLine({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: 1000 } });
      if (ending === 'item') h.proc.emitLine({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: {
        id: 'many-0', type: 'dynamicToolCall', tool: BLOCKING_USER_INPUT_TOOL_NAME, status: 'failed', success: false,
      } } });
      assert.deepEqual(h.proc.killSignals, ['SIGTERM']);
      h.proc.emit('close', 0, 'SIGTERM'); await flush();
      const text = h.session.messages.filter((message: any) => message.role === 'assistant').map((message: any) => message.content).join('');
      for (let index = 0; index < 9; index++) assert.equal(text.split(`独立问题编号${index}？`).length - 1, 1);
      for (const viewer of [h.first, h.second]) assert.ok(viewer.sent.some((message: any) => message.text?.includes('独立问题编号8')));
      assert.ok(!JSON.stringify(h.logs).includes('独立问题编号'));
    } finally { h.cleanup(); }
  });
}

for (const resolvedFirst of [false, true]) {
  test(`提交后工具明确失败不会成为已回答，resolved先到=${resolvedFirst}`, async () => {
    const h = harness(true);
    try {
      await h.start(); const command = h.ask();
      h.manager.answerUserInput(h.session.id, command.requestId, { choice: { answers: ['PRIVATE_FAILED_ANSWER'] } });
      if (resolvedFirst) h.proc.emitLine({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: 901 } });
      assert.equal(h.manager.getUserInputRequests(h.session.id)[0].status, 'submitting');
      h.proc.emitLine({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: {
        id: 'question-1', type: 'dynamicToolCall', tool: BLOCKING_USER_INPUT_TOOL_NAME, status: 'failed', success: false,
        contentItems: [{ text: 'PRIVATE_FAILED_ANSWER' }],
      } } });
      assert.deepEqual(h.proc.killSignals, ['SIGTERM']);
      assert.ok(!h.first.sent.some((message: any) => message.requests?.some((request: any) => request.status === 'answered')));
      h.proc.emit('close', 0, 'SIGTERM'); await flush();
      assert.match(JSON.stringify(h.session.messages), /答案提交后执行失败/);
      assert.ok(h.logs.some(log => log.event === 'codex_user_input_answer_failed' && log.stack));
      assert.ok(!JSON.stringify({ logs: h.logs, saved: h.saved, sent: h.first.sent }).includes('PRIVATE_FAILED_ANSWER'));
    } finally { h.cleanup(); }
  });
}

for (const ending of ['unconfirmed-turn', 'late-failure']) {
  test(`提交结果边界 ${ending} 不吞掉异常，也不重试原答案`, async () => {
    const h = harness(true);
    try {
      await h.start(); const command = h.ask();
      h.manager.answerUserInput(h.session.id, command.requestId, { choice: { answers: ['PRIVATE_ONCE'] } });
      const completed = (success: boolean) => h.proc.emitLine({ method: 'item/completed', params: {
        threadId: 'thread-1', turnId: 'turn-1', item: { id: 'question-1', type: 'dynamicToolCall',
          tool: BLOCKING_USER_INPUT_TOOL_NAME, status: success ? 'completed' : 'failed', success },
      } });
      if (ending === 'late-failure') { completed(true); completed(false); }
      else h.proc.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
      assert.deepEqual(h.proc.killSignals, ['SIGTERM']);
      assert.equal(h.proc.requests.filter(message => message.id === 901 && message.result).length, 1);
      h.proc.emit('close', 0, 'SIGTERM'); await flush();
      assert.match(JSON.stringify(h.session.messages), /答案提交后执行失败/);
      assert.ok(!JSON.stringify({ logs: h.logs, saved: h.saved }).includes('PRIVATE_ONCE'));
    } finally { h.cleanup(); }
  });
}
