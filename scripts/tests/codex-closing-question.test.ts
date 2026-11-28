import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexAppServerManager } from '../../srv/codex-app-server';
import { createCodexClosingQuestionRecorder } from '../../srv/codex-user-input-protocol';
import type { QuestionHistorySegment } from '../../src/shared/question-history';
import { FakeProcess } from './codex-app-server-fixture';

const closingTool = 'publish_closing_question';
const questions = [{ id: 'next', header: '下一步', question: '要继续优化界面吗？', options: [
  { label: '继续', description: '下轮优化界面' },
] }];
const baseCall = {
  id: 713,
  method: 'item/tool/call',
  params: {
    threadId: 'thread-1', turnId: 'turn-1', callId: 'closing-call',
    namespace: null, tool: closingTool, arguments: { questions },
  },
};

test('收尾工具确认原 RPC、保存共享分段，允许原回合正常结束', async () => {
  const proc = new FakeProcess();
  const entry: { closingQuestionHistory?: QuestionHistorySegment[] } = {};
  const runtimeEvents: Record<string, unknown>[] = [];
  const completed: string[] = [];
  const manager = createCodexAppServerManager({ spawnProcess: () => proc,
    onRuntimeEvent: (_state: unknown, event: Record<string, unknown>) => runtimeEvents.push(event),
    onTurnCompleted: (_state: unknown, event: { status: string }) => completed.push(event.status),
  });
  try {
    await manager.startRequest({ id: 'closing', cwd: '/tmp' }, {}, { text: '开始', clientMessageId: 'm', attachments: [] },
      (state: { entry: typeof entry }) => { state.entry = entry; });
    assert.ok(proc.requests.find(request => request.method === 'thread/start').params.dynamicTools.some(
      (tool: { name: string }) => tool.name === closingTool,
    ));

    proc.emitLine(baseCall);
    const first = proc.requests.find(request => request.id === 713);
    assert.equal(first.result.success, true);
    assert.equal(entry.closingQuestionHistory?.length, 1);
    assert.deepEqual(entry.closingQuestionHistory?.[0], {
      type: 'question_history', mode: 'closing', status: 'unanswered',
      questionBatchId: entry.closingQuestionHistory?.[0]?.questionBatchId, questions,
    });
    assert.ok(entry.closingQuestionHistory?.[0]?.questionBatchId);
    assert.notEqual(entry.closingQuestionHistory?.[0]?.questionBatchId, baseCall.params.callId);
    assert.deepEqual(manager.getUserInputRequests('closing'), []);

    proc.emitLine(baseCall);
    assert.deepEqual(proc.requests.filter(request => request.id === 713), [first, first]);
    assert.equal(entry.closingQuestionHistory?.length, 1);

    const item = { id: baseCall.params.callId, type: 'dynamicToolCall', namespace: null, tool: closingTool,
      arguments: baseCall.params.arguments, contentItems: [{ type: 'inputText', text: 'tool output' }] };
    proc.emitLine({ method: 'item/started', params: { threadId: 'thread-1', turnId: 'turn-1', item } });
    proc.emitLine({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item } });
    proc.emitLine({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'plain', text: '普通问句也照常发送？' } } });
    proc.emitLine({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
    assert.deepEqual(completed, ['completed']);
    assert.ok(!JSON.stringify(runtimeEvents).includes(closingTool));
    assert.ok(JSON.stringify(runtimeEvents).includes('普通问句也照常发送？'));
    assert.deepEqual(proc.killSignals, []);
  } finally { manager.close('closing'); }
});

test('收尾 RPC 拒绝旧任务和冲突身份，不把密问或参数泄露为工具轨迹', async () => {
  const proc = new FakeProcess();
  const entry: { closingQuestionHistory?: QuestionHistorySegment[] } = {};
  const logs: unknown[][] = [];
  const manager = createCodexAppServerManager({ spawnProcess: () => proc, plog: (...args: unknown[]) => logs.push(args) });
  try {
    await manager.startRequest({ id: 'closing-invalid', cwd: '/tmp' }, {}, { text: '开始', clientMessageId: 'm', attachments: [] },
      (state: { entry: typeof entry }) => { state.entry = entry; });
    proc.emitLine({ ...baseCall, id: 714, params: { ...baseCall.params, turnId: 'old-turn' } });
    proc.emitLine({ ...baseCall, id: 715, params: { ...baseCall.params, arguments: { questions: [
      { id: 'secret', header: '', question: 'PRIVATE_CLOSING_QUESTION', isSecret: true },
    ] } } });
    assert.equal(proc.requests.find(request => request.id === 714).error.code, -32000);
    assert.equal(proc.requests.find(request => request.id === 715).error.code, -32602);
    assert.equal(entry.closingQuestionHistory, undefined);

    proc.emitLine(baseCall);
    proc.emitLine({ ...baseCall, id: 716 });
    proc.emitLine({ ...baseCall, params: { ...baseCall.params, callId: 'new-call' } });
    assert.equal(proc.requests.find(request => request.id === 716).error.code, -32000);
    assert.equal(proc.requests.at(-1).error.code, -32000);
    assert.equal(entry.closingQuestionHistory?.length, 1);
    assert.ok(!JSON.stringify(logs).includes('PRIVATE_CLOSING_QUESTION'));
    assert.equal(manager.getState('closing-invalid').turnState.snapshot.activeTurnId, 'turn-1');
  } finally { manager.close('closing-invalid'); }
});

test('确认写出失败时不留历史，收尾登记受运行条目容量限制', () => {
  const entry: { closingQuestionHistory?: QuestionHistorySegment[] } = {};
  const replies: { id?: string | number; result?: { success: boolean }; error?: { code: number } }[] = [];
  const recorder = createCodexClosingQuestionRecorder();
  const context = { entry, sessionId: 'bounded', threadId: 'thread-1', turnId: 'turn-1',
    write: (reply: unknown) => replies.push(reply as typeof replies[number]), log: () => {} };
  const failedWrite = { ...context, write: () => { throw new Error('test pipe is closed'); } };
  assert.throws(() => recorder({ ...baseCall, id: 'same-id' }, failedWrite), /pipe is closed/);
  assert.equal(entry.closingQuestionHistory, undefined);

  recorder({ ...baseCall, id: 'same-id' }, context);
  assert.equal(replies[0].id, 'same-id');
  assert.equal(replies[0].result?.success, true);
  for (let index = 1; index <= 16; index++) {
    recorder({ ...baseCall, id: index, params: { ...baseCall.params, callId: 'closing-' + index } }, context);
  }
  assert.equal(entry.closingQuestionHistory?.length, 16);
  assert.equal(replies.at(-1)?.error?.code, -32000);
  // 容量满时，同一回包的重试仍幂等。错误示范：把容量判断放在重复校验之前。
  recorder({ ...baseCall, id: 'same-id' }, context);
  assert.equal(replies.at(-1)?.result?.success, true);
  assert.equal(entry.closingQuestionHistory?.length, 16);
});
