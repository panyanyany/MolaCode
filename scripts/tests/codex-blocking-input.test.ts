import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexUserInput } from '../../srv/codex-user-input';

const questions = [{ id: 'decision', header: '决定', question: '选择方案', isSecret: true }];
const params = { threadId: 'thread-1', turnId: 'turn-1', callId: 'call-1', namespace: null,
  tool: 'request_user_input_blocking', arguments: { questions } };

/** 外部 RPC 写入与发布边界可观测，身份表、校验和状态流转使用真实实现。 */
function harness(write?: (value: unknown) => void) {
  const writes: unknown[] = []; const states: unknown[] = [];
  const input = createCodexUserInput({ sessionId: 'session-1', write: value => { write?.(value); writes.push(value); },
    changed: state => states.push(state), onPublishError: error => { throw error; } });
  input.receiveBlocking(71, params, 'thread-1', 'turn-1');
  return { input, writes, states, requestId: input.snapshot()[0].requestId };
}

test('动态问题真实等待并只回原 RPC 一次；秘密答案不进入公开状态', () => {
  const { input, writes, states, requestId } = harness();
  assert.equal(writes.length, 0);
  assert.equal(input.snapshot()[0].replyMode, 'native');
  assert.equal(input.snapshot()[0].isBlocking, true);
  const answers = { decision: { answers: ['  PRIVATE_ANSWER  '] } };
  input.answer(requestId, 'thread-1', 'turn-1', answers);
  assert.deepEqual(writes, [{ jsonrpc: '2.0', id: 71, result: {
    contentItems: [{ type: 'inputText', text: JSON.stringify({ answers }) }], success: true,
  } }]);
  assert.equal(input.snapshot()[0].status, 'submitting');
  assert.throws(() => input.answer(requestId, 'thread-1', 'turn-1', answers), /已回答或已失效/);
  input.resolveBlocking('thread-1', 'turn-1', 'call-1', 'success');
  assert.equal(input.snapshot()[0].status, 'answered');
  assert.ok(!JSON.stringify(states).includes('PRIVATE_ANSWER'));
  assert.ok(!JSON.stringify(input.snapshot()).includes('PRIVATE_ANSWER'));
});

test('同一工具调用不能绑定第二个 RPC；真实重复重投保持原公开身份', () => {
  const { input, requestId } = harness();
  input.receiveBlocking(71, params, 'thread-1', 'turn-1');
  assert.equal(input.snapshot().length, 1);
  assert.equal(input.snapshot()[0].requestId, requestId);
  assert.throws(() => input.receiveBlocking(72, params, 'thread-1', 'turn-1'), /身份/);
  assert.throws(() => input.receiveBlocking(71, { ...params, callId: 'call-2' }, 'thread-1', 'turn-1'), /身份/);
});

test('停止先占用原问题；重复停止、另一设备作答和迟到旧身份不能越过占用', () => {
  const { input, requestId, writes } = harness();
  assert.throws(() => input.claimStop(requestId, 'other-thread', 'turn-1'));
  assert.throws(() => input.claimStop(requestId, 'thread-1', 'other-turn'));
  assert.deepEqual(input.claimStop(requestId, 'thread-1', 'turn-1'), {
    sessionId: 'session-1', requestId, threadId: 'thread-1', turnId: 'turn-1', itemId: 'call-1',
  });
  assert.equal(input.snapshot()[0].status, 'stopping');
  assert.throws(() => input.claimStop(requestId, 'thread-1', 'turn-1'));
  assert.throws(() => input.answer(requestId, 'thread-1', 'turn-1', { decision: { answers: ['ignored'] } }));
  assert.equal(writes.length, 0);
  input.resolveBlocking('thread-1', 'old-turn', 'call-1');
  assert.equal(input.snapshot()[0].status, 'stopping');
  input.resolveBlocking('thread-1', 'turn-1', 'call-1', 'success');
  assert.equal(input.snapshot()[0].status, 'stopping');
  input.expire('turn-1');
  assert.equal(input.snapshot()[0].status, 'expired');
  assert.equal(input.releaseStop(requestId, 'thread-1', 'turn-1'), false);
});

for (const transport of ['native', 'blocking-tool']) {
  test(`${transport} 问题resolve不能提前宣称原任务停止，普通resolved及answered语义保留`, () => {
    const setup = () => {
      const { input, requestId } = harness();
      if (transport === 'native') input.receive(72, { threadId: 'thread-1', turnId: 'turn-1', itemId: 'native-2',
        isBlocking: true, questions }, 'thread-1', 'turn-1');
      return { input, id: transport === 'native' ? input.snapshot()[1].requestId : requestId,
        resolve: () => transport === 'native' ? input.resolve(72) : input.resolveBlocking('thread-1', 'turn-1', 'call-1', 'success') };
    };
    const { input, id, resolve } = setup();
    input.claimStop(id, 'thread-1', 'turn-1');
    resolve(); resolve();
    assert.equal(input.snapshot().find(request => request.requestId === id)?.status, 'stopping');
    input.expire('turn-1');
    assert.equal(input.snapshot().find(request => request.requestId === id)?.status, 'expired');
    const pending = setup(); pending.resolve();
    assert.equal(pending.input.snapshot().find(request => request.requestId === pending.id)?.status, 'resolved');
    const answered = setup(); answered.input.answer(answered.id, 'thread-1', 'turn-1', { decision: { answers: ['explicit'] } });
    answered.resolve(); assert.equal(answered.input.snapshot().find(request => request.requestId === answered.id)?.status, 'answered');
  });
}

test('回答先占用时停止失败；动态完成事件只解析本工具的原回合', () => {
  const { input, requestId } = harness();
  input.receive(73, { threadId: 'thread-1', turnId: 'turn-1', itemId: 'native-call', isBlocking: true, questions }, 'thread-1', 'turn-1');
  input.answer(requestId, 'thread-1', 'turn-1', { decision: { answers: ['answer'] } });
  assert.throws(() => input.claimStop(requestId, 'thread-1', 'turn-1'));
  input.resolveBlocking('other-thread', 'turn-1', 'call-1');
  input.resolveBlocking('thread-1', 'turn-1', 'native-call');
  assert.equal(input.snapshot()[0].status, 'submitting');
  assert.equal(input.snapshot()[1].status, 'pending');
  input.resolveBlocking('thread-1', 'turn-1', 'call-1', 'success');
  assert.equal(input.snapshot()[0].status, 'answered');
});

test('确定未生效的停止可恢复；旧失败和任务终态不能复活问题或影响新问题', () => {
  const { input, requestId } = harness();
  input.claimStop(requestId, 'thread-1', 'turn-1');
  assert.equal(input.releaseStop(requestId, 'thread-1', 'wrong-turn'), false);
  assert.equal(input.snapshot()[0].status, 'stopping');
  assert.equal(input.releaseStop(requestId, 'thread-1', 'turn-1'), true);
  assert.equal(input.snapshot()[0].status, 'pending');
  input.claimStop(requestId, 'thread-1', 'turn-1'); input.expire('turn-1');
  input.receiveBlocking(72, { ...params, turnId: 'turn-2', callId: 'call-2' }, 'thread-1', 'turn-2');
  assert.equal(input.releaseStop(requestId, 'thread-1', 'turn-1'), false);
  assert.throws(() => input.claimStop(requestId, 'thread-1', 'turn-2'));
  assert.throws(() => input.answer(requestId, 'thread-1', 'turn-2', { decision: { answers: ['old'] } }));
  assert.equal(input.snapshot()[0].status, 'expired');
  assert.equal(input.snapshot()[1].status, 'pending');
});

test('回传写失败保留原错误和待回答；内部传输和答案不进入公开快照', () => {
  const failure = new Error('actual-write-failure'); let fail = true;
  const { input, requestId, states, writes } = harness(() => { if (fail) throw failure; });
  assert.throws(() => input.answer(requestId, 'thread-1', 'turn-1', { decision: { answers: ['SECRET'] } }), error => error === failure);
  assert.equal(input.snapshot()[0].status, 'pending');
  fail = false;
  input.answer(requestId, 'thread-1', 'turn-1', { decision: { answers: ['SECRET'] } });
  assert.equal(writes.length, 1);
  assert.ok(!JSON.stringify(states).includes('SECRET'));
  assert.ok(input.snapshot().every(view => !('transport' in view) && !('nativeId' in view)));
});

test('底层非阻塞原生身份不能伪装为可停止的等待', () => {
  const { input } = harness();
  input.receive(73, { threadId: 'thread-1', turnId: 'turn-1', itemId: 'optional-call', isBlocking: false, questions }, 'thread-1', 'turn-1');
  for (const view of input.snapshot().slice(1)) assert.throws(() => input.claimStop(view.requestId, 'thread-1', 'turn-1'));
});
