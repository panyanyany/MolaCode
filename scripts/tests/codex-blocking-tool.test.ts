import assert from 'node:assert/strict';
import test from 'node:test';
import { BLOCKING_USER_INPUT_TOOL_NAME, blockingUserInputTool, parseBlockingUserInputCall, createCodexUserInputResponse } from '../../srv/codex-blocking-tool';
import { isUserInputActive, stopUserInputCommandSchema, userInputRequestSchema } from '../../src/shared/user-input';

const questions = [{ id: 'color', header: '颜色', question: '选择颜色', options: [{ label: '紫色', description: '主题颜色' }] }];
const call = { threadId: 'thread-1', turnId: 'turn-1', callId: 'call-1', namespace: null,
  tool: 'request_user_input_blocking', arguments: { questions } };

test('动态阻塞 RPC 保留原身份；仅显式答案转为工具结果，不复制到普通消息', () => {
  assert.equal(BLOCKING_USER_INPUT_TOOL_NAME, call.tool);
  const request = parseBlockingUserInputCall(7, call, 'thread-1', 'turn-1');
  assert.deepEqual(request, { nativeId: 7, params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'call-1',
    isBlocking: true, questions } });
  const answers = { color: { answers: ['  PRIVATE_COLOR  '] } };
  assert.deepEqual(createCodexUserInputResponse('blocking-tool', questions, answers), {
    contentItems: [{ type: 'inputText', text: JSON.stringify({ answers }) }], success: true,
  });
  assert.deepEqual(createCodexUserInputResponse('native', questions, answers), { answers });
  assert.throws(() => createCodexUserInputResponse('blocking-tool', questions, {}));
  assert.throws(() => parseBlockingUserInputCall(7, call, 'thread-1', 'new-turn'));
});

test('工具只声明阻塞入口；不携带线程指令或权限覆盖', () => {
  assert.equal(blockingUserInputTool.type, 'function');
  assert.equal(blockingUserInputTool.name, BLOCKING_USER_INPUT_TOOL_NAME);
  assert.match(blockingUserInputTool.description, /asynchronous questions are rejected and stop the task/);
  assert.deepEqual(Object.keys(blockingUserInputTool).sort(), ['description', 'inputSchema', 'name', 'type']);
});

test('未知工具、命名空间、伪造或迟到身份均拒绝，不猜测 RPC 归属', () => {
  const stringId = parseBlockingUserInputCall('7', call, 'thread-1', 'turn-1').nativeId;
  assert.equal(typeof stringId, 'string');
  for (const value of [null, undefined, '', true, NaN, Infinity, 1.5]) {
    assert.throws(() => parseBlockingUserInputCall(value, call, 'thread-1', 'turn-1'));
  }
  for (const patch of [{ tool: 'request_user_input_async' }, { namespace: 'other' }, { callId: '' },
    { turnId: 'old-turn' }, { threadId: 'other-thread' }]) {
    assert.throws(() => parseBlockingUserInputCall(7, { ...call, ...patch }, 'thread-1', 'turn-1'));
  }
});

test('无效问题及不完整答案不会产生成功回执；原始秘密答案只出现在 RPC 结果中', () => {
  for (const value of [[], [...questions, ...questions], [{ ...questions[0], question: '  ' }],
    [{ ...questions[0], question: 'x'.repeat(8193) }]]) {
    assert.throws(() => parseBlockingUserInputCall(7, { ...call, arguments: { questions: value } }, 'thread-1', 'turn-1'));
  }
  for (const value of [{}, { other: { answers: ['紫色'] } }, { color: { answers: [] } }, { color: { answers: ['  '] } }]) {
    assert.throws(() => createCodexUserInputResponse('blocking-tool', questions, value));
  }
  const secretQuestions = [{ ...questions[0], isSecret: true }];
  const response = createCodexUserInputResponse('blocking-tool', secretQuestions, { color: { answers: ['PRIVATE_ANSWER'] } });
  assert.ok(JSON.stringify(response).includes('PRIVATE_ANSWER'));
  assert.ok(!JSON.stringify(secretQuestions).includes('PRIVATE_ANSWER'));
});

test('停止命令必须携带完整原身份；停止中仍属于活动状态，不伪装为已回答', () => {
  const command = { type: 'stop_user_input', sessionId: 'session-1', requestId: 'request-1', threadId: 'thread-1', turnId: 'turn-1' };
  assert.deepEqual(stopUserInputCommandSchema.parse(command), command);
  for (const field of ['sessionId', 'requestId', 'threadId', 'turnId']) {
    assert.throws(() => stopUserInputCommandSchema.parse({ ...command, [field]: '' }));
  }
  assert.throws(() => stopUserInputCommandSchema.parse({ ...command, answers: 'NOT_A_STOP_ARGUMENT' }));
  const stopping = userInputRequestSchema.parse({ ...command, itemId: 'call-1', replyMode: 'native', isBlocking: true,
    status: 'stopping', questions, createdAt: '2026-11-15T00:00:00.000Z' });
  assert.equal(isUserInputActive(stopping), true);
  assert.equal(isUserInputActive(userInputRequestSchema.parse({ ...stopping, status: 'resolved' })), false);
  assert.throws(() => userInputRequestSchema.parse({ ...stopping, replyMode: 'message', isBlocking: false }));
});
