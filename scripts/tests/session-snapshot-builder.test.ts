import assert from 'node:assert/strict';
import test from 'node:test';

import { createSessionSnapshotBuilder } from '../../srv/session-snapshot-builder';

// 用最小依赖验证共享构建器的字段契约，避免 WebSocket 与 HTTP 快照将来漂移。
test('会话快照构建器保持窗口、运行状态与元数据契约', () => {
  const activeProcess = {
    assistantMessageId: 'assistant-live',
    assistantItemId: 'item-live',
    codexTurnId: 'turn-live',
    fullText: '正在生成',
    segments: [{ type: 'text', text: '正在生成' }],
    startedAtMs: Date.parse('2026-09-22T00:00:00.500Z'),
    firstResponseAt: '2026-09-22T00:00:01.000Z',
    lastAppendedAt: '2026-09-22T00:00:02.000Z',
  };
  const builder = createSessionSnapshotBuilder({
    normalizeSession: (session) => session,
    getAgent: (session) => String(session?.agent || 'claude'),
    activeProcesses: new Map([['session-1', activeProcess]]),
    refreshAttachments: (messages) => messages,
    resolveDisplayModel: (session) => String(session?.model || ''),
  });
  const session = {
    id: 'session-1',
    agent: 'claude',
    title: '快照',
    model: 'sonnet',
    permissionMode: 'yolo',
    updated: '2026-09-22T00:00:00.000Z',
    eventSequence: 9,
    messages: Array.from({ length: 15 }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user',
      content: `message-${index}`,
    })),
  };

  const window = builder.buildSessionMessagesForClient(session, 12);
  // 运行中 assistant 是附加到历史尾部的一条网络消息，因此 total 比 stored messages 多 1。
  assert.equal(window.totalCount, 16);
  assert.equal(window.messages.length, 12);
  assert.equal(window.messages.at(-1)?.content, '正在生成');
  // 运行态字段必须和 session-broadcast 的运行投影一致，否则 HTTP 快照显示「完成」、WS 广播显示「更新」。
  assert.equal(window.messages.at(-1)?.status, 'streaming');
  assert.equal(window.messages.at(-1)?.messageId, 'assistant-live');
  assert.equal(window.messages.at(-1)?.assistantItemId, 'item-live');
  assert.equal(window.messages.at(-1)?.turnId, 'turn-live');
  assert.equal(window.messages.at(-1)?.turnStartedAt, '2026-09-22T00:00:00.500Z');

  const payload = builder.buildSessionInfoPayload(session, {
    messages: window.messages,
    historyTotal: window.totalCount,
    historyBuffered: window.messages.length,
    historyPending: window.totalCount > window.messages.length,
    authoritative: true,
    transport: 'http',
  });
  assert.equal(payload.type, 'session_info');
  assert.equal(payload.isRunning, true);
  assert.equal(payload.eventSequence, 9);
  assert.equal(payload.displayModel, 'sonnet');
  assert.equal(payload.historyPending, true);
  assert.equal(payload.messages.at(-1)?.content, '正在生成');
});

test('会话权威快照透传未读版本三字段', () => {
  const builder = createSessionSnapshotBuilder({
    normalizeSession: (session) => session,
    getAgent: () => 'claude',
    activeProcesses: new Map(),
    refreshAttachments: (messages) => messages,
    resolveDisplayModel: () => '',
  });
  const payload = builder.buildSessionInfoPayload({
    id: 'session-read', agent: 'claude', title: '未读', updated: '2026-12-19T00:00:00Z',
    notificationVersion: 4, readVersion: 2,
  });
  assert.equal(payload.notificationVersion, 4);
  assert.equal(payload.readVersion, 2);
  assert.equal(payload.hasUnread, true);
});
