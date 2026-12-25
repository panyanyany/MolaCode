import assert from 'node:assert/strict';
import test from 'node:test';

import { setupWsDispatch } from '../../srv/ws-dispatch';
import { createCodexAppServerManager } from '../../srv/codex-app-server';
import { createSessionUserInput } from '../../srv/session-user-input';
import { FakeProcess } from './codex-app-server-fixture';
import { isSessionWsFrame } from '../../src/diagnostics/recording-ws';
import { isRecordableTrafficFrame } from '../../src/shared/traffic-recording';
import { getHistoryResponseIgnoreReason } from '../../src/session/history-request';

test('清理期间拒绝会话变更和项目删除，仍允许读取快照', () => {
  const calls: string[] = [];
  const dispatch = setupWsDispatch({ isSessionClearing: (id: string) => id === 'busy', isProjectClearing: () => true,
    wsSend: (_ws: unknown, msg: any) => calls.push(msg.message),
    handleMessage: () => assert.fail('不能启动任务'), handleDeleteSession: () => assert.fail('不能并行删除'),
    handleSetMode: () => assert.fail('不能修改设置'), handleDeleteProject: () => assert.fail('不能删除项目'),
    handleLoadSession: () => calls.push('read'),
  });
  for (const type of ['message', 'delete_session', 'set_mode']) dispatch({}, { type, sessionId: 'busy' });
  dispatch({}, { type: 'delete_project', projectId: 'project-1' });
  dispatch({}, { type: 'load_session', sessionId: 'busy' });
  assert.equal(calls.length, 5); assert.equal(calls.at(-1), 'read');
});

test('清理中拒绝带技能的普通发送和追加，回执携带原消息身份以恢复草稿', () => {
  const replies: any[] = [];
  const dispatch = setupWsDispatch({
    isSessionClearing: () => true,
    wsSend: (_ws: unknown, reply: unknown) => replies.push(reply),
    handleMessage: () => assert.fail('不能启动任务'),
    handleSteer: () => assert.fail('不能追加消息'),
  });
  const request = { sessionId: 'busy', text: '$review', skillBindings: [{ id: 'x', start: 0, end: 7 }] };
  dispatch({}, { ...request, type: 'message', clientMessageId: 'm' });
  dispatch({}, { ...request, type: 'steer', clientMessageId: 's' });
  assert.equal(replies.length, 2);
  const [ordinary, steer] = replies;
  assert.equal(ordinary.type, 'error');
  assert.equal(ordinary.code, 'skill_rejected');
  assert.equal(ordinary.clientMessageId, 'm');
  assert.equal(steer.type, 'steer_result');
  assert.equal(steer.accepted, false);
  assert.equal(steer.disposition, 'rejected');
  assert.equal(steer.clientMessageId, 's');
  assert.equal(steer.text, '$review');
  for (const reply of replies) {
    assert.equal(reply.sessionId, 'busy');
    assert.match(reply.message, /清理/);
  }
});

test('清理中普通无技能 steer 与缺省 sessionId 变更同样返回带 disposition 的拒绝回执', () => {
  const replies: any[] = [];
  const ws: any = {};
  const wsSessionMap = new Map([[ws, 'busy']]);
  const dispatch = setupWsDispatch({
    wsSessionMap,
    isSessionClearing: (id: string) => id === 'busy',
    wsSend: (_ws: unknown, reply: unknown) => replies.push(reply),
    handleSteer: () => assert.fail('清理中不能进入 handleSteer'),
  });
  dispatch(ws, { type: 'steer', text: '普通追加', clientMessageId: 'plain-1' });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].type, 'steer_result');
  assert.equal(replies[0].accepted, false);
  assert.equal(replies[0].disposition, 'rejected');
  assert.equal(replies[0].sessionId, 'busy');
  assert.equal(replies[0].clientMessageId, 'plain-1');
  assert.equal(isSessionWsFrame('receive', { type: 'queued_message_cancelled', sessionId: 'busy' }), true);
});

test('preload_session 调用预加载处理器，不退化为完整加载', async () => {
  const calls: string[] = [];
  const dispatch = setupWsDispatch({
    handlePreloadSession: (_ws: unknown, sessionId: string) => calls.push(`preload:${sessionId}`),
    handleLoadSession: (_ws: unknown, sessionId: string) => calls.push(`load:${sessionId}`),
  });

  dispatch({}, { type: 'preload_session', sessionId: 'session-1' });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(calls, ['preload:session-1']);
});

test('缺少预加载处理器时才回退到完整加载处理器', async () => {
  const calls: string[] = [];
  const dispatch = setupWsDispatch({
    handleLoadSession: (_ws: unknown, sessionId: string) => calls.push(`load:${sessionId}`),
  });

  dispatch({}, { type: 'preload_session', sessionId: 'session-2' });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(calls, ['load:session-2']);
});

test('steer 使用独立的 WebSocket 消息分发入口', () => {
  const calls: string[] = [];
  const dispatch = setupWsDispatch({
    handleSteer: (_ws: unknown, message: { sessionId: string; text: string }) => {
      calls.push(`${message.sessionId}:${message.text}`);
    },
  });

  dispatch({}, { type: 'steer', sessionId: 'session-3', text: '追加约束' });

  assert.deepEqual(calls, ['session-3:追加约束']);
});

test('session_read 转发通知版本给服务端确认处理器', () => {
  const calls: unknown[][] = [];
  const dispatch = setupWsDispatch({ handleSessionRead: (...args: unknown[]) => calls.push(args) });
  const socket = {};
  dispatch(socket, { type: 'session_read', sessionId: 'session-9', notificationVersion: 7 });
  assert.deepEqual(calls, [[socket, 'session-9', 7]]);
});

test('历史分页请求透传 requestSeq 以关联迟到响应', () => {
  const calls: unknown[][] = [];
  const dispatch = setupWsDispatch({
    handleRequestSessionHistory: (...args: unknown[]) => calls.push(args),
  });

  dispatch({}, {
    type: 'request_session_history',
    sessionId: 'session-4',
    loadedCount: 12,
    requestSeq: 7,
  });

  assert.deepEqual(calls, [[{}, 'session-4', 12, 7, {
    type: 'request_session_history',
    sessionId: 'session-4',
    loadedCount: 12,
    requestSeq: 7,
  }]]);
});

test('会话事件回放请求透传 afterSeq，避免快照窗口覆盖', () => {
  const calls: unknown[][] = [];
  const dispatch = setupWsDispatch({
    handleReplaySessionEvents: (...args: unknown[]) => calls.push(args),
  });

  dispatch({}, { type: 'replay_session_events', sessionId: 'session-7', afterSeq: 12 });

  assert.deepEqual(calls, [[{}, 'session-7', 12]]);
});

test('历史响应校验拒绝旧请求序号', () => {
  assert.equal(getHistoryResponseIgnoreReason({
    sessionId: 'session-5',
    currentSessionId: 'session-5',
    loadedHistorySessionId: 'session-5',
    activeLoadSessionId: null,
    expectedRequestSeq: 8,
    responseRequestSeq: 7,
  }), 'stale_request_sequence');
});

test('历史响应校验拒绝尚未完成会话切换的响应', () => {
  assert.equal(getHistoryResponseIgnoreReason({
    sessionId: 'session-6',
    currentSessionId: 'session-6',
    loadedHistorySessionId: null,
    activeLoadSessionId: 'session-6',
    expectedRequestSeq: 1,
    responseRequestSeq: 1,
  }), 'history_session_not_loaded');
});

test('调试设置请求和保存使用独立分发入口', () => {
  const calls: string[] = [];
  const dispatch = setupWsDispatch({
    handleGetDebugSettings: () => calls.push('get'),
    handleSaveDebugSettings: () => calls.push('save'),
  });

  dispatch({}, { type: 'get_debug_settings' });
  dispatch({}, { type: 'save_debug_settings', settings: { renderPerformance: true } });

  assert.deepEqual(calls, ['get', 'save']);
});

test('缺少调试设置处理器时返回错误而不终止 WebSocket 回调', () => {
  const messages: unknown[] = [];
  const dispatch = setupWsDispatch({
    wsSend: (_ws: unknown, message: unknown) => messages.push(message),
  });

  assert.doesNotThrow(() => dispatch({}, { type: 'get_debug_settings' }));
  assert.deepEqual(messages, [{
    type: 'error',
    message: 'get_debug_settings handler unavailable',
  }]);
});

test('分发入口暴露连接清理，关闭后不再调用预加载处理器', async () => {
  const calls: string[] = [];
  const dispatch = setupWsDispatch({
    handlePreloadSession: () => calls.push('preload'),
  });
  const ws = {};
  dispatch(ws, { type: 'preload_session', sessionId: 'closed' });
  dispatch.dispose(ws);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, []);
});

test('非法 session_event_ack 记录诊断但不记录客户端原文', () => {
  const logs: unknown[] = [];
  const dispatch = setupWsDispatch({
    plog: (level: string, event: string, data: unknown) => logs.push({ level, event, data }),
  });
  const ws = { sessionEventAcks: new Map() };

  dispatch(ws, { type: 'session_event_ack', sessionId: 'session-8', lastAppliedSeq: 0 });

  assert.deepEqual(logs, [{
    level: 'WARN',
    event: 'session_event_ack_invalid',
    data: {
      hasSessionId: true,
      sessionIdLength: 9,
      lastAppliedSeqType: 'number',
      lastAppliedSeqIsInteger: true,
    },
  }]);
  assert.equal(ws.sessionEventAcks.size, 0);
});

/** 复用真实 service 和 manager，只替换外部 Codex 进程与持久化 I/O。 */
async function questionDispatchHarness() {
  const proc = new FakeProcess(); const viewer: any = { sessionEventAcks: new Map() }; const sent: any[] = [];
  const session: any = { id: 'dispatch-qa', messages: [] }; const errors: unknown[] = []; let clearing = false;
  const manager = createCodexAppServerManager({ spawnProcess: () => proc });
  const wsSend = (_ws: unknown, message: any) => sent.push(message);
  const service = createSessionUserInput({ manager, loadSession: () => session, saveSession() {},
    viewers: () => [viewer], wsSessionMap: new Map([[viewer, session.id]]), wsSend,
    onInternalError: (_id, _stage, error) => errors.push(error) });
  manager.setHandlers({ onUserInputChanged: (_state: any, requests: any[]) => service.changed(session.id, requests) });
  const dispatch = setupWsDispatch({ ...service, wsSend, isSessionClearing: () => clearing });
  await manager.startTurn({ id: session.id, cwd: '/tmp' }, {}, '开始', 'm');
  proc.emitLine({ id: 880, method: 'item/tool/requestUserInput', params: {
    threadId: 'thread-1', turnId: 'turn-1', itemId: 'dispatch-question', isBlocking: true,
    questions: [{ id: 'q', header: '选择', question: '如何继续？' }],
  } });
  const request = manager.getUserInputRequests(session.id)[0];
  const command = { type: 'stop_user_input', sessionId: session.id, requestId: request.requestId,
    threadId: request.threadId, turnId: request.turnId };
  return { proc, viewer, sent, manager, dispatch, command, clear: () => { clearing = true; },
    cleanup() { dispatch.dispose(viewer); manager.close(session.id); proc.emit('close', 0, 'SIGTERM'); } };
}

test('停止命令经真实分发→服务→manager回原任务 RPC，接收中断不伪造终态', async () => {
  const h = await questionDispatchHarness();
  try {
    h.dispatch(h.viewer, h.command);
    const rpc = h.proc.requests.at(-1);
    assert.equal(rpc.method, 'turn/interrupt');
    assert.deepEqual(rpc.params, { threadId: 'thread-1', turnId: 'turn-1' });
    h.proc.emitLine({ id: rpc.id, result: {} }); await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.sent.find(message => message.type === 'user_input_result').accepted, true);
    assert.equal(h.manager.getUserInputRequests(h.command.sessionId)[0].status, 'stopping');
    assert.equal(h.manager.getState(h.command.sessionId).turnState.snapshot.activeTurnId, 'turn-1');
  } finally { h.cleanup(); }
});

// 错误示范：停止命令漏出 mutation 集合，会在 reset 清理期间中断原生维护流程。
test('停止进入现有重置保护，读取问题状态仍可用且不发送中断', async () => {
  const h = await questionDispatchHarness();
  try {
    h.clear(); h.dispatch(h.viewer, h.command);
    assert.equal(h.proc.requests.filter(message => message.method === 'turn/interrupt').length, 0);
    assert.match(h.sent.at(-1).message, /重置或清理/);
    h.dispatch(h.viewer, { type: 'get_user_input', sessionId: h.command.sessionId });
    assert.equal(h.sent.at(-1).type, 'user_input_state');
    assert.equal(h.sent.at(-1).requests[0].status, 'pending');
  } finally { h.cleanup(); }
});

test('录制停止身份命令，原生答案仍通过共享隐私入口排除', () => {
  const stop = { type: 'stop_user_input', sessionId: 'session', requestId: 'request', threadId: 'thread', turnId: 'turn' };
  assert.equal(isRecordableTrafficFrame(stop), true);
  assert.equal(isSessionWsFrame('send', stop), true);
  const answer = { type: 'answer_user_input', sessionId: 'session', requestId: 'request',
    answers: { secret: { answers: ['PRIVATE_USER_INPUT'] } } };
  assert.equal(isRecordableTrafficFrame(answer), false);
  assert.equal(isSessionWsFrame('send', answer), false);
  assert.equal(isSessionWsFrame('receive', answer), false);
});
