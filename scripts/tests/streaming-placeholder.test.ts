import assert from 'node:assert/strict';
import test from 'node:test';

import {
  markStreamingAssistantMessage,
  resolveTurnStartedAtIso,
} from '../../src/session/streaming-placeholder';
import { formatReplyTiming } from '../../src/ui/message-meta-bar';

const USER_AT = '2026-09-30T12:53:15.922Z';

test('本轮起点取最后一条 user 消息时间，没有 user 时退回兜底值', () => {
  const messages = [
    { role: 'user', timestamp: '2026-09-30T12:00:00.922Z' },
    { role: 'assistant', timestamp: '2026-09-30T12:00:05.000Z' },
    { role: 'user', timestamp: USER_AT },
  ];
  assert.equal(resolveTurnStartedAtIso(messages, '2026-09-30T13:00:00.000Z'), USER_AT);
  assert.equal(resolveTurnStartedAtIso([{ role: 'assistant' }], '2026-09-30T13:00:00.000Z'), '2026-09-30T13:00:00.000Z');
  assert.equal(resolveTurnStartedAtIso(null, '2026-09-30T13:00:00.000Z'), '2026-09-30T13:00:00.000Z');
});

test('占位消息补 status 与 turnStartedAt，且起点只往前修正不被推后', () => {
  const message: any = { role: 'assistant' };
  markStreamingAssistantMessage(message, USER_AT);
  assert.equal(message.status, 'streaming');
  assert.equal(message.turnStartedAt, USER_AT);

  // 传入更晚的时间不能把起点推后（否则等待时长会被算短）。
  markStreamingAssistantMessage(message, '2026-09-30T13:00:00.000Z');
  assert.equal(message.turnStartedAt, USER_AT);

  // 传入更早的时间可以修正（恢复路径可能带来更准的用户消息时间）。
  markStreamingAssistantMessage(message, '2026-09-30T12:50:00.000Z');
  assert.equal(message.turnStartedAt, '2026-09-30T12:50:00.000Z');
});

test('已落终态的消息不会被迟到事件改标成 streaming', () => {
  const finished: any = { role: 'assistant', status: 'completed', turnStartedAt: USER_AT };
  markStreamingAssistantMessage(finished, '2026-09-30T13:00:00.000Z');

  // 终态是服务端的权威结论：只补缺失字段，不改 status。
  assert.equal(finished.status, 'completed');
  assert.equal(finished.turnStartedAt, USER_AT);

  // 缺失 status 的历史消息仍然按运行态补齐（本地占位消息的正常路径）。
  const legacy: any = { role: 'assistant' };
  markStreamingAssistantMessage(legacy, USER_AT);
  assert.equal(legacy.status, 'streaming');
});

// 这条是本次缺陷的回归：本页新起的一轮没有服务端投影，占位消息缺 status 时会显示成「完成」，
// 且「等待子代理」永远不出现。
test('本地流式占位消息能渲染出「更新 / 已耗时 / 等待子代理」', () => {
  const placeholder: any = {
    role: 'assistant',
    timestamp: '2026-09-30T12:53:20.000Z',
    firstResponseAt: '2026-09-30T12:53:20.000Z',
    lastAppendedAt: '2026-09-30T12:58:09.000Z',
    toolCalls: [
      { name: 'task', done: false, input: { subagent_type: 'explore' }, meta: { title: '查依赖' } },
    ],
  };
  markStreamingAssistantMessage(placeholder, resolveTurnStartedAtIso([{ role: 'user', timestamp: USER_AT }], USER_AT));

  const text = formatReplyTiming(placeholder, new Date('2026-09-30T13:00:00.000Z').getTime());
  assert.match(text, /首响 \d{2}:\d{2}:\d{2}（等待 4s） · 更新 \d{2}:\d{2}:\d{2}（已耗时 4m 49s） · 等待子代理 1 个（explore） · 已 1m 51s$/);
});
