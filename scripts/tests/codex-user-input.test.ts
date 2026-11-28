import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexUserInput } from '../../srv/codex-user-input';
import { createSessionUserInput } from '../../srv/session-user-input';
import { setupWsDispatch } from '../../srv/ws-dispatch';
import { validateUserInputAnswers, userInputRequestSchema } from '../../src/shared/user-input';
import { isRecordableTrafficFrame } from '../../src/shared/traffic-recording';

const params = { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', isBlocking: true,
  questions: [{ id: 'style', header: '风格', question: '选择风格', options: [{ label: '浅色', description: '白天使用' }] }] };
const answers = { style: { answers: ['浅色'] } };

test('共享状态契约拒绝异步原生提交状态及超长问题，去掉非白名单内容', () => {
  const { input } = harness(); const request = input.snapshot()[0];
  assert.deepEqual(userInputRequestSchema.parse({ ...request, answers: 'PRIVATE' }), request);
  assert.throws(() => userInputRequestSchema.parse({ ...request, replyMode: 'message', status: 'submitting', isBlocking: false }));
  assert.throws(() => userInputRequestSchema.parse({ ...request, questions: [{ ...params.questions[0], question: 'x'.repeat(8193) }] }));
});

test('旧磁盘记录仍可读取以前允许的空白题干和身份', () => {
  const { input } = harness();
  const request = input.snapshot()[0];
  const legacy = { ...request, status: 'expired', questions: [{ ...params.questions[0], id: ' ', question: ' ' }] };
  assert.deepEqual(userInputRequestSchema.parse(legacy), legacy);
});

test('内部作答错误保留服务端证据，网页不泄露堆栈和路径', () => {
  const logs: any[] = []; const sent: any[] = []; const viewer: any = {};
  const failure = new Error('/private/path: write failed');
  const service = createSessionUserInput({ manager: { stopUserInput: async () => { throw new Error('unexpected stop'); }, getUserInputRequests: () => [], answerUserInput() { throw failure; } },
    loadSession: () => ({ id: 's' }), saveSession() {}, viewers: () => [], wsSessionMap: new Map([[viewer, 's']]),
    wsSend: (_ws, message) => sent.push(message), onInternalError: (...args) => logs.push(args),
  });
  service.handleAnswerUserInput(viewer, { sessionId: 's', requestId: 'q', answers });
  assert.equal(logs[0][2], failure); assert.equal(sent[0].accepted, false);
  assert.ok(!JSON.stringify(sent).includes('/private/path'));
});

/** 最小协议夹具保留原始 ID、广播和磁盘快照，复用生产校验及回传路径。 */
function harness() {
  const writes: any[] = []; const changes: any[] = [];
  const input = createCodexUserInput({ onPublishError: error => { throw error; }, sessionId: 'session-1', write: message => writes.push(message), changed: state => changes.push(state) });
  input.receive(1, params, 'thread-1', 'turn-1');
  return { input, writes, changes, requestId: input.snapshot()[0].requestId };
}

test('阻塞问题不自动回答；显式提交原始 RPC，resolved 后才显示已回答', () => {
  const { input, writes, requestId } = harness();
  assert.equal(writes.length, 0); assert.equal(input.snapshot()[0].isBlocking, true);
  input.answer(requestId, 'thread-1', 'turn-1', answers);
  assert.deepEqual(writes, [{ jsonrpc: '2.0', id: 1, result: { answers } }]);
  assert.equal(input.snapshot()[0].status, 'submitting');
  assert.throws(() => input.answer(requestId, 'thread-1', 'turn-1', answers), /已回答或已失效/);
  input.resolve(1); assert.equal(input.snapshot()[0].status, 'answered');
});

test('可选提问保留非阻塞属性，不把超时时间当成自动选择授权', () => {
  const { input, writes } = harness();
  input.receive('1', { ...params, isBlocking: false, autoResolutionMs: 1 }, 'thread-1', 'turn-1');
  assert.equal(input.snapshot().at(-1)?.isBlocking, false);
  input.resolve('1'); assert.equal(input.snapshot().at(-1)?.status, 'resolved');
  assert.equal(input.snapshot()[0].status, 'pending'); assert.equal(writes.length, 0);
});

test('旧 turn、未知问题和空回答都不能触发原生回复', () => {
  const { input, writes, requestId } = harness();
  assert.throws(() => input.receive(2, { ...params, turnId: 'old' }, 'thread-1', 'turn-1'));
  for (const value of [{}, { other: { answers: ['浅色'] } }, { style: { answers: [' '] } }]) {
    assert.throws(() => input.answer(requestId, 'thread-1', 'turn-1', value));
  }
  assert.throws(() => input.answer(requestId, 'other-thread', 'turn-1', answers));
  assert.equal(writes.length, 0); assert.equal(input.snapshot()[0].status, 'pending');
});

test('中止、关闭和下一轮之后旧公开身份失效；新进程不能复用原生 ID', () => {
  const { input, requestId, writes } = harness();
  input.expire('turn-1'); assert.equal(input.snapshot()[0].status, 'expired');
  assert.throws(() => input.answer(requestId, 'thread-1', 'turn-1', answers));
  const next = harness(); assert.notEqual(next.requestId, requestId); assert.equal(writes.length, 0);
});

test('写出失败恢复待回答；答案不包含在状态广播中', () => {
  const changes: any[] = [];
  const input = createCodexUserInput({ onPublishError: error => { throw error; }, sessionId: 's', write() { throw new Error('write failed'); }, changed: state => changes.push(state) });
  input.receive(3, { ...params, questions: [{ id: 'secret', header: '凭据', question: '输入', isSecret: true }] }, 'thread-1', 'turn-1');
  assert.throws(() => input.answer(input.snapshot()[0].requestId, 'thread-1', 'turn-1', { secret: { answers: ['PRIVATE_ANSWER'] } }));
  assert.equal(input.snapshot()[0].status, 'pending'); assert.ok(!JSON.stringify(changes).includes('PRIVATE_ANSWER'));
});

test('发布失败不把已回传的答案误判为失败，也不允许用户重复回传', () => {
  const writes: unknown[] = []; const failures: unknown[] = [];
  const error = new Error('save failed');
  const input = createCodexUserInput({ sessionId: 's', write: message => { writes.push(message); },
    changed() { throw error; }, onPublishError: failure => failures.push(failure),
  });
  input.receive(1, params, 'thread-1', 'turn-1');
  const requestId = input.snapshot()[0].requestId;
  input.answer(requestId, 'thread-1', 'turn-1', answers);
  assert.equal(input.snapshot()[0].status, 'submitting');
  assert.throws(() => input.answer(requestId, 'thread-1', 'turn-1', answers), /已回答或已失效/);
  input.resolve(1);
  assert.equal(input.snapshot()[0].status, 'answered');
  assert.equal(writes.length, 1); assert.deepEqual(failures, [error, error, error]);
});

test('秘密问题必须显式回答，原始答案帧禁止录制', () => {
  const questions = [...params.questions, { id: 'password', header: '密码', question: '密码', isSecret: true }];
  assert.throws(() => validateUserInputAnswers(questions, answers));
  assert.equal(isRecordableTrafficFrame({ type: 'answer_user_input', answers: { password: { answers: ['SECRET'] } } }), false);
  assert.equal(isRecordableTrafficFrame({ type: 'user_input_state', requests: [] }), true);
});

test('真实 WS 分发贯通双设备、原生回答、状态落库和重启恢复', () => {
  const { input, requestId, writes } = harness();
  let stored: any = { id: 'session-1', messages: [], userInputRequests: input.snapshot() };
  const first: any = { sent: [] }; const second: any = { sent: [] };
  const bindings = new Map([[first, 'session-1'], [second, 'session-1']]);
  const service = createSessionUserInput({ onInternalError: (_id, _stage, error) => { throw error; },
    manager: { stopUserInput: async () => { throw new Error('unexpected stop'); }, getUserInputRequests: () => input.snapshot(), answerUserInput: (_s, id, value) => input.answer(id, 'thread-1', 'turn-1', value) },
    loadSession: () => structuredClone(stored), saveSession: session => { stored = structuredClone(session); },
    viewers: () => [first, second], wsSessionMap: bindings, wsSend: (ws, msg) => ws.sent.push(msg),
  });
  const dispatch = setupWsDispatch({ handleGetUserInput: service.handleGetUserInput, handleAnswerUserInput: service.handleAnswerUserInput });
  dispatch(first, { type: 'get_user_input', sessionId: 'session-1' });
  assert.equal(first.sent.at(-1).requests[0].status, 'pending');
  dispatch(first, { type: 'answer_user_input', sessionId: 'session-1', requestId, answers });
  dispatch(second, { type: 'answer_user_input', sessionId: 'session-1', requestId, answers });
  assert.equal(writes.length, 1); assert.equal(second.sent.find((m: any) => m.type === 'user_input_result').accepted, false);
  input.resolve(1); service.changed('session-1', input.snapshot());
  assert.equal(stored.userInputRequests[0].status, 'answered');
  assert.equal(second.sent.at(-1).requests[0].status, 'answered');
  assert.ok(!JSON.stringify(stored).includes('"answers"'));
  service.reset('session-1');
  assert.deepEqual(second.sent.at(-1), { type: 'user_input_state', sessionId: 'session-1', requests: [] });
  stored.userInputRequests[0].status = 'pending';
  const restarted = createSessionUserInput({ onInternalError: (_id, _stage, error) => { throw error; }, manager: { stopUserInput: async () => { throw new Error('unexpected stop'); }, getUserInputRequests: () => [], answerUserInput() { assert.fail('不能恢复旧原生请求'); } },
    loadSession: () => stored, saveSession() {}, viewers: () => [], wsSessionMap: bindings, wsSend: (ws, msg) => ws.sent.push(msg) });
  restarted.handleGetUserInput(first, { sessionId: 'session-1' });
  assert.equal(first.sent.at(-1).requests[0].status, 'expired');
});

test('会话清理期间拒绝作答，跨会话连接不能提交原生问题', () => {
  const { input, requestId, writes } = harness(); const viewer: any = { sent: [] };
  const service = createSessionUserInput({ onInternalError: (_id, _stage, error) => { throw error; }, manager: { stopUserInput: async () => { throw new Error('unexpected stop'); }, getUserInputRequests: () => input.snapshot(), answerUserInput: () => assert.fail('不得回传') },
    loadSession: () => ({ id: 'session-1' }), saveSession() {}, viewers: () => [], wsSessionMap: new Map([[viewer, 'other']]),
    wsSend: (ws, msg) => ws.sent.push(msg) });
  service.handleAnswerUserInput(viewer, { sessionId: 'session-1', requestId, answers });
  assert.equal(viewer.sent[0].accepted, false); assert.equal(writes.length, 0);
  const dispatch = setupWsDispatch({ isSessionClearing: () => true, handleAnswerUserInput: () => assert.fail('清理中不得回答'),
    wsSend: (ws: any, msg: any) => ws.sent.push(msg) });
  dispatch(viewer, { type: 'answer_user_input', sessionId: 'session-1' });
  assert.match(viewer.sent.at(-1).message, /清理/);
});
