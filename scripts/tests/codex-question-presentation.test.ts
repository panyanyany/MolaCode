import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentRuntime } from '../../lib/agent-runtime.js';
import { createCodexAppServerManager } from '../../srv/codex-app-server';
import { FakeProcess } from './codex-app-server-fixture';
import { BLOCKING_USER_INPUT_TOOL_NAME } from '../../srv/codex-blocking-tool';
import { userInputQuestionTitle } from '../../src/shared/user-input';

const title = '问题 4：首次打开对比页时，默认显示哪个版本？推荐先显示本次新增结果。';

test('真实 manager→runtime→正文链路保留普通 Markdown，阻塞工具答案不进入正文轨迹', async () => {
  const proc = new FakeProcess(); const sent: any[] = [];
  const entry: any = { agent: 'codex', fullText: '', segments: [], toolCalls: [], ws: {} };
  const runtime = createAgentRuntime({ wsSend: (_ws: any, message: any) => sent.push(message) });
  const manager = createCodexAppServerManager({ spawnProcess: () => proc,
    onRuntimeEvent: (_state: any, event: any) => runtime.processRuntimeEvent(entry, event, 'presentation'),
  });
  try {
    await manager.startTurn({ id: 'presentation', cwd: '/tmp' }, {}, '开始', 'm');
    proc.emitLine({ method: 'item/completed', params: { turnId: 'turn-1', item: {
      id: 'intro', type: 'agentMessage', text: '已记录本次选择。',
    } } });
    const args = { questions: [{ id: 'version', header: '展示版本', question: title }] };
    proc.emitLine({ id: 801, method: 'item/tool/call', params: { threadId: 'thread-1', turnId: 'turn-1',
      callId: 'ask-four', tool: BLOCKING_USER_INPUT_TOOL_NAME, arguments: args } });
    const question = manager.getUserInputRequests('presentation')[0];
    assert.equal(question.isBlocking, true);
    manager.answerUserInput('presentation', question.requestId, { version: { answers: ['PRIVATE_SELECTED_VERSION'] } });
    proc.emitLine({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: {
      id: 'ask-four', type: 'dynamicToolCall', tool: BLOCKING_USER_INPUT_TOOL_NAME, arguments: args,
      status: 'completed', contentItems: [{ type: 'inputText', text: 'PRIVATE_SELECTED_VERSION' }], success: true,
    } } });
    for (const delta of ['问题 4：首次打开对比页时默认显示哪版？\n\n', '1. **新版本**\n2. 旧版本']) {
      proc.emitLine({ method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: 'final', delta } });
    }
    const expected = '已记录本次选择。\n\n问题 4：首次打开对比页时默认显示哪版？\n\n1. **新版本**\n2. 旧版本';
    assert.equal(entry.fullText, expected);
    assert.equal(entry.segments.filter((segment: any) => segment.type === 'text').map((segment: any) => segment.text).join(''), expected);
    assert.equal(sent.filter(message => message.type === 'text_delta').map(message => message.text).join(''), expected);
    assert.equal(manager.getUserInputRequests('presentation')[0].status, 'answered');
    assert.ok(!JSON.stringify({ entry, sent }).includes('PRIVATE_SELECTED_VERSION'));
    assert.equal(entry.toolCalls.length, 0);
  } finally { manager.close('presentation'); }
});

test('历史异步问题的固定问题1标题改为实际问题内容，保留原生有意义的标题', () => {
  const question = { id: 'q', header: '问题 1', question: title };
  assert.equal(userInputQuestionTitle(question, 'message'), '问题 4：首次打开对比页时，默认显示哪个版本？');
  assert.equal(userInputQuestionTitle({ ...question, header: '展示版本' }, 'native'), '展示版本');
});

test('异步问题无论元数据有效与否都停止，不能作为正文或可答卡片继续运行', async () => {
  for (const questions of [[{ title }], [{ title: 123 }]]) {
    const proc = new FakeProcess(); const events: any[] = []; let finished = 0;
    const manager = createCodexAppServerManager({ spawnProcess: () => proc,
      onRuntimeEvent: (_state: any, event: any) => events.push(event), onProcessError: () => finished++,
    });
    try {
      await manager.startTurn({ id: 'known-async', cwd: '/tmp' }, {}, '开始', 'm');
      const item = { id: 'known-question', type: 'agentMessage', delivery: 'async', text: title, questions };
      proc.emitLine({ method: 'item/started', params: { turnId: 'turn-1', item } });
      proc.emitLine({ method: 'item/agentMessage/delta', params: { turnId: 'turn-1', itemId: item.id, delta: title } });
      proc.emitLine({ method: 'item/completed', params: { turnId: 'turn-1', item } });
      assert.deepEqual(manager.getUserInputRequests('known-async'), []);
      assert.ok(!events.some(event => event.item?.id === item.id));
      assert.deepEqual(proc.killSignals, ['SIGTERM']); assert.equal(finished, 0);
      proc.emit('close', 0, 'SIGTERM'); await Promise.resolve(); assert.equal(finished, 1);
    } finally { proc.emit('close', 0, 'SIGTERM'); manager.close('known-async'); }
  }
});
