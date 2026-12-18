import assert from 'node:assert/strict';
import test from 'node:test';

import { createQuestionHistorySegment } from '../../src/shared/question-history';
import { buildThreadCarryoverPayload } from '../../srv/codex-carryover';
import { buildCodexTurnInput, type CodexTurnRequest } from '../../srv/codex-turn-input';
import { createProcessMessageHandler } from '../../srv/process-message-handler';

const questions = [{ id: 'cover', header: '文件', question: '覆盖还是另存？', options: [
  { label: '覆盖', description: '替换原文件' }, { label: '另存', description: '保留原文件' },
] }];
const stopped = createQuestionHistorySegment({ questionBatchId: 'ask-stop', mode: 'blocking', status: 'stopped', questions });
const questionMessage = { role: 'assistant', content: '', segments: [stopped] };

function createHarness(history: any[], rebuild = false, resolveAttachments: (items: any[]) => any[] = items => items) {
  const viewer: any = { sent: [] };
  const session: any = { id: 'session-1', agent: 'codex', permissionMode: 'yolo', codexThreadId: 'native-1',
    messages: structuredClone(history) };
  const requests: CodexTurnRequest[] = [];
  const deps: any = {
    activeProcesses: new Map(),
    pendingSlashCommands: new Map(),
    pendingCompactRetries: new Map(),
    maxMessageAttachments: 4,
    wsSessionMap: new Map([[viewer, session.id]]),
    loadSession: () => session,
    saveSession: () => {},
    getSessionAgent: () => 'codex',
    getRuntimeSessionId: () => session.codexThreadId,
    wsSend: (target: any, message: unknown) => target.sent.push(message),
    normalizeMessageAttachments: (items: unknown[]) => items,
    resolveMessageAttachments: resolveAttachments,
    broadcastSessionListForSession: () => {},
    logReplyHistoryServer: () => {},
    buildSpawnSpecForAgent: () => rebuild ? { threadReset: { reason: 'manual_rebuild' } } : {},
    runtimeConsumesPreparedInput: () => false,
    startCodexAppServerTurn: (_viewer: unknown, _session: unknown, _spec: unknown, request: CodexTurnRequest) => {
      requests.push(request);
      return true;
    },
  };
  const handler = createProcessMessageHandler(deps).handleMessage;
  const send = (text: string, options = {}, command = false) => handler(viewer, { sessionId: session.id, text, command }, options);
  return { send, requests, session, viewer };
}

function modelInput(harness: ReturnType<typeof createHarness>, index = 0): string {
  const input = buildCodexTurnInput(harness.requests[index]);
  assert.equal(input[0]?.type, 'text');
  return (input[0] as { text: string }).text;
}

function nativeCarryover(harness: ReturnType<typeof createHarness>, index = 0): string {
  return harness.requests[index].carryover?.messages.map(message => message.content).join('\n') || '';
}

test('停止后首次普通发送以持久化题目和原样短回复启动真实 Codex 输入路径，下一次不重复', () => {
  const h = createHarness([
    { role: 'user', content: '核对文件' }, questionMessage,
    { role: 'system', content: '原任务已停止' },
  ]);
  const userText = '  2 \n';
  assert.equal(h.send(userText).accepted, true);
  const sent = modelInput(h);
  assert.ok(sent.includes('覆盖还是另存？'));
  assert.ok(sent.includes('保留原文件'));
  assert.ok(sent.endsWith(userText));
  assert.equal(h.session.messages.at(-1).content, userText);
  assert.deepEqual(h.session.messages[1], questionMessage);

  assert.equal(h.send('再说明原因').accepted, true);
  assert.equal(modelInput(h, 1), '再说明原因');
});

test('多个问题都以原题进入上下文，不匹配数字；清线程携带历史按题目身份去重', () => {
  const alsoStopped = createQuestionHistorySegment({ questionBatchId: 'ask-other', mode: 'blocking', status: 'stopped',
    questions: [{ id: 'path', header: '位置', question: '用哪个目录？' }] });
  const h = createHarness([{ role: 'user', content: '选择设置' }, {
    ...questionMessage, segments: [stopped, alsoStopped, stopped],
  }], true);
  assert.equal(h.send('  2  ').accepted, true);
  const sent = nativeCarryover(h);
  assert.equal(sent.match(/覆盖还是另存？/g)?.length, 1);
  assert.equal(sent.match(/用哪个目录？/g)?.length, 1);
  assert.equal(modelInput(h), '  2  ');
  assert.equal(h.session.messages.at(-1).content, '  2  ');
});

test('显式携带历史窗口遗漏最近题目时仍补传，但系统命令和隐藏消息不消费这道题', () => {
  const h = createHarness([{ role: 'user', content: '选择设置' }, questionMessage], true);
  assert.equal(h.send('/compact', { hideInHistory: true }, true).accepted, true);
  assert.equal(modelInput(h), '/compact');

  assert.equal(h.send('任意普通消息', { carryoverHistoryMessages: [{ role: 'user', content: '另一个历史窗口' }] }).accepted, true);
  const sent = nativeCarryover(h, 1);
  assert.ok(sent.includes('覆盖还是另存？'));
  assert.ok(sent.includes('另一个历史窗口'));
  assert.equal(modelInput(h, 1), '任意普通消息');
});

test('Codex 强制隐藏重放从显式原始前缀恢复停止题目，并拒绝损坏题目', () => {
  const h = createHarness([], true);
  const result = h.send('2', {
    hideInHistory: true,
    forceThreadCarryover: true,
    threadResetReason: 'context_compacted_lost_prompt',
    stoppedQuestionHistoryMessages: [questionMessage],
  });
  assert.equal(result.accepted, true);
  assert.match(nativeCarryover(h), /覆盖还是另存？/);
  assert.equal(nativeCarryover(h).match(/覆盖还是另存？/g)?.length, 1);

  const broken = createHarness([], true);
  const rejected = broken.send('2', {
    hideInHistory: true,
    forceThreadCarryover: true,
    threadResetReason: 'context_compacted_lost_prompt',
    stoppedQuestionHistoryMessages: [{ role: 'assistant', segments: [{ ...stopped, questions: [] }] }],
  });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.persisted, false);
  assert.equal(broken.requests.length, 0);
});

test('同线程隐藏压缩重放显式题目前缀后仍传原题一次，损坏题目走正常拒绝', () => {
  const h = createHarness([], false);
  const result = h.send('2', {
    hideInHistory: true,
    stoppedQuestionHistoryMessages: [questionMessage],
  });
  assert.equal(result.accepted, true);
  const sent = modelInput(h);
  assert.equal(sent.match(/覆盖还是另存？/g)?.length, 1);
  assert.ok(sent.endsWith('[本次用户新输入]\n2'));
  assert.equal(h.session.messages.length, 0);

  const broken = createHarness([], false);
  const rejected = broken.send('2', {
    hideInHistory: true,
    stoppedQuestionHistoryMessages: [{ role: 'assistant', segments: [{ ...stopped, questions: [] }] }],
  });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.persisted, false);
  assert.equal(broken.requests.length, 0);
  assert.match(broken.viewer.sent.at(-1).message, /未能读取.*题目/);
});

test('历史附件解析故障在普通输入落库前安全拒绝并记录内部原因链', () => {
  const cause = new Error('private path /srv/private/file');
  const history = [{ role: 'user', content: '看文件', attachments: [{ id: 'file-1' }] }];
  const h = createHarness(history, true, () => { throw cause; });
  const before = structuredClone(h.session.messages);
  const result = h.send('继续');
  assert.equal(result.accepted, false);
  assert.equal(result.persisted, false);
  assert.deepEqual(h.session.messages, before);
  assert.equal(h.requests.length, 0);
  assert.doesNotMatch(JSON.stringify(h.viewer.sent), /private path|\/srv\/private/);
});

test('最近历史带停止标记但题目损坏时，拒绝发送而不假装已带入上下文', () => {
  const h = createHarness([{ role: 'assistant', content: '', segments: [{ ...stopped, questions: [] }] }]);
  const result = h.send('2');
  assert.equal(result.accepted, false);
  assert.equal(result.persisted, false);
  assert.equal(h.requests.length, 0);
  assert.match(h.viewer.sent.at(-1).message, /未能读取.*题目/);
});

test('已回答的历史问答只在新线程历史传递中出现，秘密原文和畸形数据不进入输入', () => {
  const answered = createQuestionHistorySegment({
    questionBatchId: 'ask-answered', mode: 'blocking', status: 'answered',
    questions: [...questions, { id: 'secret', header: '凭据', question: '输入口令', isSecret: true }],
    answers: { cover: { answers: ['另存'] }, secret: { answers: ['private-original-value'] } },
  });
  const history = [{ role: 'assistant', content: '', segments: [answered, {
    ...answered,
    questionBatchId: 'malformed-answer',
    answers: { ...answered.answers, secret: { values: ['private-malformed-value'] } },
  }] }];
  const rebuilt = buildThreadCarryoverPayload({}, '接着处理', [], history, { reason: 'manual_rebuild' });
  assert.ok(rebuilt?.prompt.includes('覆盖还是另存？'));
  assert.ok(rebuilt?.prompt.includes('另存'));
  assert.match(rebuilt!.prompt, /已回答/);
  assert.doesNotMatch(rebuilt!.prompt, /private-original-value|private-malformed-value/);
  assert.equal(rebuilt!.messages.filter(message => message.content.includes('覆盖还是另存？')).length, 1);
  const resumed = createHarness(history);
  assert.equal(resumed.send('接着处理').accepted, true);
  assert.equal(modelInput(resumed), '接着处理');
});

test('预算耗尽时，当前回答对应的停止问题仍完整传递且只出现一次', () => {
  const payload = buildThreadCarryoverPayload({}, '2', [], [questionMessage, questionMessage],
    { reason: 'truncate_edit' }, [stopped, stopped], { maxHistoryTokens: 1 });
  assert.equal(payload?.messages.length, 1);
  assert.equal(payload?.messages[0].role, 'assistant');
  assert.equal(payload?.messages[0].content.match(/覆盖还是另存？/g)?.length, 1);
  assert.ok(payload?.prompt.endsWith('[本次用户新输入]\n2'));
});
