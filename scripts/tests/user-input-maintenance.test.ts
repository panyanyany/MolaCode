import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyInputCompletion } from '../../srv/codex-user-input-lifecycle';
import { advancesWhileAwaitingInput } from '../user-input-wait-observation';
import { createSessionUserInput } from '../../srv/session-user-input';

test('动态结果区分明确成功、失败与无结果确认，不读取答案正文', () => {
  assert.equal(classifyInputCompletion({ status: 'completed', success: true }), 'success');
  for (const item of [{ status: 'failed' }, { success: false }, { status: 'cancelled', success: true }]) {
    assert.equal(classifyInputCompletion(item), 'failed');
  }
  assert.equal(classifyInputCompletion({ status: 'completed' }), 'resolved');
});

test('等待冒烟覆盖动态/MCP/搜索等业务工具，允许推理与等待消息', () => {
  for (const itemType of ['dynamicToolCall', 'mcpToolCall', 'webSearch', 'commandExecution', 'fileChange', 'futureBusinessTool']) {
    assert.equal(advancesWhileAwaitingInput({ method: 'item/started', itemType }), true);
  }
  for (const itemType of ['reasoning', 'agentMessage']) {
    assert.equal(advancesWhileAwaitingInput({ method: 'item/started', itemType }), false);
  }
  assert.equal(advancesWhileAwaitingInput({ method: 'item/reasoning/summaryTextDelta' }), false);
  assert.equal(advancesWhileAwaitingInput({ method: 'turn/completed' }), true);
});

test('发布日志摘要来自合并后的真实载荷，断开观看页仅计候选和发送尝试', () => {
  const request = (requestId: string) => ({ requestId, sessionId: 'session', threadId: 'thread', turnId: 'turn', itemId: requestId,
    replyMode: 'native' as const, isBlocking: true, status: 'expired' as const, createdAt: new Date().toISOString(),
    questions: [{ id: 'q', header: '决定', question: 'PRIVATE_QUESTION' }] });
  const old = request('old'), live = request('live');
  const session = { id: 'session', userInputRequests: [old] };
  const logs: any[] = [], sent: any[] = [];
  const viewers = [{ readyState: 1, sessionEventAcks: new Map() }, { readyState: 3, sessionEventAcks: new Map() }];
  const service = createSessionUserInput({ manager: { getUserInputRequests: () => [live], answerUserInput() {},
    stopUserInput: async () => ({ accepted: true }) }, loadSession: () => session, saveSession() {},
    viewers: () => viewers, wsSessionMap: new Map(), wsSend: (viewer, message) => { if (viewer.readyState === 1) sent.push(message); },
    onInternalError() {}, diagnose: (event, details) => logs.push({ event, ...details }) });
  service.changed('session', [live]);
  assert.equal(sent.length, 1);
  assert.deepEqual(logs[0].requests.map((value: any) => value.requestId), sent[0].requests.map((value: any) => value.requestId));
  assert.equal(logs[0].candidateViewerCount, 2);
  assert.equal(logs[0].completionScope, 'send_attempted');
  assert.ok(!JSON.stringify(logs).includes('PRIVATE_QUESTION'));
});

test('按请求保留最多十六组各八题，不把单请求上限误用为整轮上限', async () => {
  const { collectInputFailure } = await import('../../srv/codex-user-input-lifecycle');
  const { formatFailedUserInputNotice } = await import('../../srv/codex-user-input-failure');
  const requests = Array.from({ length: 16 }, (_, group) => ({ requestId: `r-${group}`, sessionId: 'session', threadId: 'thread',
    turnId: 'turn', itemId: `item-${group}`, status: 'pending' as const, replyMode: 'native' as const,
    isBlocking: true, createdAt: new Date().toISOString(), questions: Array.from({ length: 8 }, (_, index) => ({
      id: `q-${index}`, header: '问题', question: `组${group}题${index}`, unknown: 'PRIVATE_FIELD',
    })) }));
  const failure = collectInputFailure(requests, [requests[0]], 'turn', 'tool-completed');
  assert.equal(failure?.details.batches.length, 16);
  assert.equal(failure?.details.batches.flatMap(batch => batch.questions).length, 128);
  const notice = formatFailedUserInputNotice(failure!.details, true);
  assert.ok(notice.includes('组15题7'));
  assert.ok(!notice.includes('PRIVATE_FIELD'));
  assert.equal(collectInputFailure([{ ...requests[1], status: 'stopping' }], [requests[0]], 'turn', 'rpc-resolved'), undefined);
});
