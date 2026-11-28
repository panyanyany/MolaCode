import test from 'node:test';
import assert from 'node:assert/strict';

import {
  consumePendingTruncateEditCarryover,
  markPendingTruncateEditCarryover,
  peekPendingTruncateEditCarryover,
  planTruncateSessionForEdit,
  TRUNCATE_EDIT_CARRYOVER_REASON,
} from '../../srv/session-truncate-edit';

type MessageLike = {
  role?: string;
  content?: string;
  timestamp?: string;
  clientMessageId?: string;
  attachments?: unknown[];
};

test('planTruncateSessionForEdit 截断到目标 user 消息之前并返回待编辑文本', () => {
  const messages: MessageLike[] = [
    { role: 'assistant', content: 'Codex1', timestamp: 't1' },
    { role: 'user', content: 'User1', timestamp: 't2', clientMessageId: 'msg-1' },
    { role: 'assistant', content: 'Codex2', timestamp: 't3' },
    { role: 'user', content: 'User2', timestamp: 't4', clientMessageId: 'msg-2', attachments: [{ id: 'img-1' }] },
    { role: 'assistant', content: 'Codex3', timestamp: 't5' },
  ];

  const plan = planTruncateSessionForEdit(messages, { clientMessageId: 'msg-2', timestamp: 'wrong' });

  assert.equal(plan.ok, true);
  assert.equal(plan.editText, 'User2');
  assert.deepEqual(plan.messages.map((message: MessageLike) => message.content), ['Codex1', 'User1', 'Codex2']);
  assert.equal(plan.removedCount, 2);
});

test('planTruncateSessionForEdit 不按文本内容误截断重复 user 消息', () => {
  const messages: MessageLike[] = [
    { role: 'user', content: 'same text', timestamp: 't1', clientMessageId: 'msg-1' },
    { role: 'assistant', content: 'middle', timestamp: 't2' },
    { role: 'user', content: 'same text', timestamp: 't3', clientMessageId: 'msg-2' },
  ];

  const plan = planTruncateSessionForEdit(messages, { clientMessageId: 'missing', timestamp: '' });

  assert.equal(plan.ok, false);
  assert.equal(plan.error, 'anchor_not_found');
});

test('截断编辑会写入并一次性消费 carryover 标记', () => {
  const session: any = { id: 's1' };
  const marker = markPendingTruncateEditCarryover(session, { clientMessageId: 'msg-2' }, '2026-06-27T08:00:00.000Z');

  assert.equal(marker.reason, TRUNCATE_EDIT_CARRYOVER_REASON);
  assert.deepEqual(session.pendingThreadCarryover.anchor, { clientMessageId: 'msg-2', timestamp: '' });
  assert.equal(peekPendingTruncateEditCarryover(session).reason, TRUNCATE_EDIT_CARRYOVER_REASON);
  assert.equal(session.pendingThreadCarryover.reason, TRUNCATE_EDIT_CARRYOVER_REASON);

  const consumed = consumePendingTruncateEditCarryover(session);
  assert.equal(consumed.reason, TRUNCATE_EDIT_CARRYOVER_REASON);
  assert.equal(session.pendingThreadCarryover, undefined);
  assert.equal(consumePendingTruncateEditCarryover(session), null);
});
