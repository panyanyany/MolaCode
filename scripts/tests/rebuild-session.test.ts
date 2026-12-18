import test from 'node:test';
import assert from 'node:assert/strict';

import { planRebuildSession } from '../../srv/rebuild-session';

import type { RebuildMessage as MessageLike } from '../../srv/rebuild-session';
import { messageTextForCarryover, stripToolDataForRetry } from '../../srv/codex-carryover';

test('planRebuildSession 按 anchor 截断到被点击的 user turn', () => {
  const messages: MessageLike[] = [
    { role: 'assistant', content: '2', timestamp: '2026-05-21T14:08:50.000Z' },
    { role: 'user', content: '再加一', timestamp: '2026-05-21T14:08:53.206Z' },
    { role: 'assistant', content: '3', timestamp: '2026-05-21T14:08:55.000Z' },
    { role: 'user', content: '再加一', timestamp: '2026-05-21T14:08:58.000Z' },
  ];

  const plan = planRebuildSession({
    messages,
    rebuildAnchor: { clientMessageId: null, timestamp: '2026-05-21T14:08:53.206Z' },
    messageTextForCarryover,
    stripToolDataForRetry,
  });

  assert.equal(plan.retryInput?.content, '再加一');
  assert.equal(plan.modelHistory.length, 2);
  assert.equal(plan.anchoredHistory.length, 2);
  assert.equal(plan.modelHistory.at(-1)?.timestamp, '2026-05-21T14:08:53.206Z');
});

test('planRebuildSession 不会把 anchor user turn 重复放进 carryoverHistory', () => {
  const messages: MessageLike[] = [
    { role: 'assistant', content: '2', timestamp: '2026-05-21T14:08:50.000Z' },
    { role: 'user', content: '再加一', timestamp: '2026-05-21T14:08:53.206Z' },
  ];

  const plan = planRebuildSession({
    messages,
    rebuildAnchor: { clientMessageId: null, timestamp: '2026-05-21T14:08:53.206Z' },
    messageTextForCarryover,
    stripToolDataForRetry,
  });

  assert.equal(plan.retryInput?.content, '再加一');
  assert.deepEqual(
    plan.carryoverHistory.map((message) => message.content),
    ['2'],
  );
});

test('planRebuildSession 优先用 clientMessageId 匹配 anchor', () => {
  const messages: MessageLike[] = [
    { role: 'user', content: 'first', timestamp: '2026-05-21T14:08:53.206Z', clientMessageId: 'msg-1' },
    { role: 'assistant', content: 'ok', timestamp: '2026-05-21T14:08:54.000Z' },
    { role: 'user', content: 'second', timestamp: '2026-05-21T14:08:53.206Z', clientMessageId: 'msg-2' },
  ];

  const plan = planRebuildSession({
    messages,
    rebuildAnchor: { clientMessageId: 'msg-1', timestamp: '2026-05-21T14:08:53.206Z' },
    messageTextForCarryover,
    stripToolDataForRetry,
  });

  assert.equal(plan.retryInput?.content, 'first');
  assert.equal(plan.anchoredHistory.length, 1);
});

test('planRebuildSession 的 anchoredHistory 保留原始回合，不因 carryover 过滤而丢失 assistant 回合', () => {
  const messages: MessageLike[] = [
    { role: 'user', content: 'A', timestamp: '2026-05-21T10:00:00.000Z' },
    { role: 'assistant', content: [{ type: 'tool_call', name: 'x' }], toolCalls: [{ name: 'x' }], timestamp: '2026-05-21T10:00:01.000Z' },
    { role: 'user', content: 'B', timestamp: '2026-05-21T10:00:02.000Z' },
    { role: 'assistant', content: 'ok', timestamp: '2026-05-21T10:00:03.000Z' },
    { role: 'user', content: 'C', timestamp: '2026-05-21T10:00:04.000Z' },
  ];

  const plan = planRebuildSession({
    messages,
    rebuildAnchor: { clientMessageId: null, timestamp: '2026-05-21T10:00:04.000Z' },
    messageTextForCarryover,
    stripToolDataForRetry,
  });

  assert.deepEqual(
    plan.anchoredHistory.map((message) => message.role),
    ['user', 'assistant', 'user', 'assistant', 'user'],
  );
  assert.deepEqual(
    plan.modelHistory.map((message) => message.role),
    ['user', 'user', 'assistant', 'user'],
  );
});

test('planRebuildSession 在显式 anchor 未命中时保留历史并停止重放', () => {
  const messages: MessageLike[] = [
    { role: 'user', content: 'A', timestamp: '2026-05-21T10:00:00.000Z' },
    { role: 'assistant', content: 'B', timestamp: '2026-05-21T10:00:01.000Z' },
    { role: 'user', content: 'C', timestamp: '2026-05-21T10:00:02.000Z' },
  ];

  const plan = planRebuildSession({
    messages,
    rebuildAnchor: { clientMessageId: 'missing-id', timestamp: '2026-05-21T10:00:09.000Z' },
    messageTextForCarryover,
    stripToolDataForRetry,
  });

  assert.equal(plan.anchoredHistory.length, 3);
  assert.deepEqual(
    plan.anchoredHistory.map((message) => message.content),
    ['A', 'B', 'C'],
  );
  assert.equal(plan.retryInput, null);
  assert.deepEqual(plan.carryoverHistory, []);
});

test('planRebuildSession 的 carryoverHistory 基于 limit 截断后的 modelHistory 继续派生', () => {
  const messages: MessageLike[] = [
    { role: 'user', content: 'A', timestamp: '2026-05-21T10:00:00.000Z' },
    { role: 'assistant', content: 'B', timestamp: '2026-05-21T10:00:01.000Z' },
    { role: 'user', content: 'C', timestamp: '2026-05-21T10:00:02.000Z' },
    { role: 'assistant', content: 'D', timestamp: '2026-05-21T10:00:03.000Z' },
    { role: 'user', content: 'E', timestamp: '2026-05-21T10:00:04.000Z' },
  ];

  const plan = planRebuildSession({
    messages,
    rebuildAnchor: { clientMessageId: null, timestamp: '2026-05-21T10:00:04.000Z' },
    limit: 3,
    messageTextForCarryover,
    stripToolDataForRetry,
  });

  assert.deepEqual(
    plan.modelHistory.map((message) => message.content),
    ['C', 'D', 'E'],
  );
  assert.equal(plan.retryInput?.content, 'E');
  assert.deepEqual(
    plan.carryoverHistory.map((message) => message.content),
    ['C', 'D'],
  );
});

test('planRebuildSession 保留无文本但带附件的消息进入 modelHistory', () => {
  const messages: MessageLike[] = [
    { role: 'user', content: '上传这个', timestamp: '2026-05-21T10:00:00.000Z' },
    { role: 'user', content: '', attachments: [{ name: 'a.png' }], timestamp: '2026-05-21T10:00:01.000Z' },
  ];

  const plan = planRebuildSession({
    messages,
    rebuildAnchor: { clientMessageId: null, timestamp: '2026-05-21T10:00:01.000Z' },
    messageTextForCarryover,
    stripToolDataForRetry,
  });

  assert.equal(plan.modelHistory.length, 2);
  assert.deepEqual(plan.modelHistory[1]?.attachments, [{ name: 'a.png' }]);
});

test('表格、混合工具的建表方案和短确认按角色保留，排除当前输入及之后的消息', () => {
  const messages = [
    { role: 'user', content: '可', clientMessageId: 'earlier' },
    { role: 'user', content: '导入 Excel', attachments: [{ id: 'sheet' }] },
    { role: 'assistant', content: '网站表 + 发布方式表', toolCalls: [{ name: 'private-tool' }] },
    { role: 'user', content: '可', clientMessageId: 'now' },
    { role: 'assistant', content: '不应恢复' },
  ];
  const plan = planRebuildSession({
    messages, rebuildAnchor: { clientMessageId: 'now', timestamp: null }, messageTextForCarryover, stripToolDataForRetry,
  });
  assert.deepEqual(plan.anchoredHistory, messages.slice(0, 4));
  assert.equal(plan.retryInput?.clientMessageId, 'now');
  assert.deepEqual(plan.carryoverHistory.map(m => m.content), ['可', '导入 Excel', '网站表 + 发布方式表']);
  assert.deepEqual(plan.carryoverHistory[1].attachments, [{ id: 'sheet' }]);
  assert.doesNotMatch(JSON.stringify(plan.carryoverHistory), /private-tool|不应恢复/);
});

test('无时间戳和 ID 的旧记录按位置去重，生产不再提前裁掉第 50 条之前的对话', () => {
  const messages = Array.from({ length: 61 }, () => ({ role: 'user', content: '继续' }));
  const plan = planRebuildSession({ messages, messageTextForCarryover, stripToolDataForRetry });
  assert.equal(plan.carryoverHistory.length, 60);
  assert.equal(plan.retryInput?.content, '继续');
});

test('选中的用户输入无有效内容时不会意外重放上一条请求', () => {
  const plan = planRebuildSession({
    messages: [{ role: 'user', content: '上次操作' }, { role: 'user', content: '', clientMessageId: 'empty' }],
    rebuildAnchor: { clientMessageId: 'empty', timestamp: null }, messageTextForCarryover, stripToolDataForRetry,
  });
  assert.equal(plan.retryInput, null);
});
