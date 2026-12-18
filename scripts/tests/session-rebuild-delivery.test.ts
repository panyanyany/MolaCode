import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionContextReset } from '../../srv/session-context-reset';
import { createProcessSlashCommands } from '../../srv/process-slash-commands';
import { createProcessMessageHandler } from '../../srv/process-message-handler';
import { messageTextForCarryover, stripToolDataForRetry } from '../../srv/codex-carryover';
import type { CodexTurnRequest } from '../../srv/codex-turn-input';
import { createQuestionHistorySegment } from '../../src/shared/question-history';

// 走与网页重建相同的重置及发送入口，仅替换数据库、附件存储和最终运行时。
for (const agent of ['codex', 'opencode']) {
  test(`${agent} 重建保留 Excel 引用及带工具的助手方案，短确认只送一次`, async () => {
    const messages = [
      { role: 'user', content: '分析表格', attachments: [{ id: 'sheet', filename: '示例.xlsx' }] },
      { role: 'assistant', content: '建议建立两张表', toolCalls: [{ name: '旧工具参数' }] },
      { role: 'user', content: '可', clientMessageId: 'anchor' },
      { role: 'assistant', content: '后续内容' },
    ];
    let stored: any = { id: 'test', messages, agent };
    const viewer = {};
    const logs: unknown[] = [];
    const requests: CodexTurnRequest[] = [];
    const deps: any = {
      activeProcesses: new Map(), pendingCompactRetries: new Map(), wsSessionMap: new Map([[viewer, 'test']]),
      maxMessageAttachments: 8, loadSession: () => structuredClone(stored),
      saveSession: (current: unknown) => { stored = structuredClone(current); },
      stopRuntime: async () => {}, clearRuntimeSessionId: () => {}, getRuntimeSessionId: () => null,
      getSessionAgent: () => agent, wsSend: (_viewer: unknown, message: unknown) => logs.push(message),
      broadcastSessionSnapshot: () => {}, broadcastSessionListForSession: () => {},
      logReplyHistoryServer: (_event: string, payload: unknown) => logs.push(payload),
      messageTextForCarryover, stripToolDataForRetry,
      normalizeMessageAttachments: (items: unknown[]) => items,
      resolveMessageAttachments: (items: { id: string }[]) => items.map(item => ({
        ...item, path: '/runtime/sheet.xlsx', storageState: 'available', kind: 'file',
      })),
      runtimeConsumesPreparedInput: () => agent === 'opencode',
      buildSpawnSpecForAgent: (_agent: string, _session: unknown, text: string) => ({ text, args: [text] }),
      startCodexAppServerTurn: (_ws: unknown, _session: unknown, _spec: unknown, request: CodexTurnRequest, ack: () => void) => {
        requests.push(request);
        ack();
        return true;
      },
      startOpenCodeTurn: (_ws: unknown, _session: unknown, spec: CodexTurnRequest, ack: () => void) => {
        requests.push(spec);
        ack();
      },
    };
    deps.contextReset = createSessionContextReset(deps);
    deps.handleMessage = createProcessMessageHandler(deps).handleMessage;
    await createProcessSlashCommands(deps).handleSlashCommand(viewer, '/rebuild', 'test', { rebuildAnchor: { clientMessageId: 'anchor' } });

    assert.equal(requests.length, 1);
    const request = requests[0];
    if (agent === 'codex') {
      assert.equal(request.text, '可');
      assert.deepEqual(request.carryover?.messages.map(m => m.role), ['user', 'assistant']);
      assert.equal(request.carryover?.messages[1].content, '建议建立两张表');
    }
    const delivered = request.carryover?.fallbackText ?? request.text;
    for (const expected of ['分析表格', '/runtime/sheet.xlsx', '建议建立两张表']) {
      assert.equal(delivered.split(expected).length - 1, 1);
    }
    assert.equal(delivered.split('\n可').length, 2);
    assert.ok(delivered.endsWith('[本次用户新输入]\n可'));
    assert.doesNotMatch(delivered, /旧工具参数|后续内容/);
    assert.deepEqual(stored.messages.slice(0, 3), messages.slice(0, 3));
    assert.equal(stored.pendingThreadCarryover, undefined);
    assert.doesNotMatch(JSON.stringify(stored.messages), /后续内容|\/runtime\//);
    assert.doesNotMatch(JSON.stringify(logs), /建议建立两张表|\/runtime\//);
  });
}

test('Codex 重建在极低预算下仍保留原始前缀里的停止题目，损坏题目在重置前拒绝', async () => {
  const question = createQuestionHistorySegment({ questionBatchId: 'rebuild-stop', mode: 'blocking', status: 'stopped', questions: [
    { id: 'choice', header: '文件', question: '覆盖还是另存？', options: [
      { label: '覆盖', description: '替换原文件' }, { label: '另存', description: '保留原文件' },
    ] },
  ] });
  const prior = [
    { role: 'user', content: '分析 Excel' },
    { role: 'assistant', content: '', segments: [question] },
    { role: 'user', content: '2', clientMessageId: 'retry' },
  ];
  let stored: any = { id: 'codex-rebuild', agent: 'codex', messages: prior };
  const viewer = {};
  const requests: CodexTurnRequest[] = [];
  let stopCount = 0;
  const deps: any = {
    activeProcesses: new Map(), pendingCompactRetries: new Map(), wsSessionMap: new Map([[viewer, stored.id]]),
    maxMessageAttachments: 8, loadSession: () => structuredClone(stored),
    saveSession: (current: unknown) => { stored = structuredClone(current); },
    stopRuntime: async () => { stopCount += 1; }, clearRuntimeSessionId: () => {}, getRuntimeSessionId: () => null,
    getSessionAgent: () => 'codex', wsSend: () => {}, broadcastSessionSnapshot: () => {}, broadcastSessionListForSession: () => {},
    logReplyHistoryServer: () => {}, messageTextForCarryover, stripToolDataForRetry,
    normalizeMessageAttachments: (items: unknown[]) => items, resolveMessageAttachments: (items: unknown[]) => items,
    runtimeConsumesPreparedInput: () => false, buildSpawnSpecForAgent: () => ({ threadReset: { reason: 'manual_rebuild' } }),
    startCodexAppServerTurn: (_ws: unknown, _session: unknown, _spec: unknown, request: CodexTurnRequest) => { requests.push(request); return true; },
  };
  deps.contextReset = createSessionContextReset(deps);
  deps.handleMessage = createProcessMessageHandler(deps).handleMessage;
  const slash = createProcessSlashCommands(deps);
  const oldBudget = process.env.CODEX_CARRYOVER_MAX_HISTORY_TOKENS;
  process.env.CODEX_CARRYOVER_MAX_HISTORY_TOKENS = '1';
  try {
    await slash.handleSlashCommand(viewer, '/rebuild', stored.id, { rebuildAnchor: { clientMessageId: 'retry' } });
  } finally {
    if (oldBudget === undefined) delete process.env.CODEX_CARRYOVER_MAX_HISTORY_TOKENS;
    else process.env.CODEX_CARRYOVER_MAX_HISTORY_TOKENS = oldBudget;
  }
  assert.equal(requests.length, 1);
  assert.ok(requests[0].carryover?.messages.some(message => message.content.includes('覆盖还是另存？')));
  assert.equal(requests[0].carryover?.messages.map(message => message.content).join('\n').match(/覆盖还是另存？/g)?.length, 1);
  assert.ok(requests[0].carryover?.fallbackText?.endsWith('[本次用户新输入]\n2'));

  stored = { id: 'codex-rebuild', agent: 'codex', messages: [
    { role: 'assistant', content: '', segments: [{ ...question, questions: [] }] },
    { role: 'user', content: '2', clientMessageId: 'retry' },
  ] };
  stopCount = 0;
  requests.length = 0;
  await slash.handleSlashCommand(viewer, '/rebuild', stored.id, { rebuildAnchor: { clientMessageId: 'retry' } });
  assert.equal(stopCount, 0);
  assert.equal(requests.length, 0);
  assert.deepEqual(stored.messages[0].segments[0].questions, []);
});
