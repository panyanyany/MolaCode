import assert from 'node:assert/strict';
import test from 'node:test';

import { annotateTurnStartedAtMessages, formatReplyTiming } from '../../src/ui/message-meta-bar';

/** 固定时间戳，避免依赖本地时区之外的运行时刻。 */
const START = '2026-09-30T12:53:15.000Z';
const FIRST = '2026-09-30T12:53:20.000Z';
const LAST = '2026-09-30T12:58:09.000Z';

test('流式中的消息用「更新 / 已耗时」，并显示从本轮开始算起的等待时长', () => {
  const text = formatReplyTiming({
    status: 'streaming',
    turnStartedAt: '2026-09-30T12:51:20.000Z',
    timestamp: START,
    firstResponseAt: FIRST,
    lastAppendedAt: LAST,
  });

  assert.match(text, /^首响 \d{2}:\d{2}:\d{2}（等待 2m 0s） · 更新 \d{2}:\d{2}:\d{2}（已耗时 /);
  assert.equal(text.includes('完成'), false);
});

test('已完成的消息保持「完成」文案', () => {
  const text = formatReplyTiming({
    status: 'completed',
    timestamp: START,
    firstResponseAt: FIRST,
    lastAppendedAt: LAST,
  });

  assert.match(text, /完成 \d{2}:\d{2}:\d{2}（/);
  assert.equal(text.includes('已耗时'), false);
});

test('失败的消息标成中断', () => {
  const text = formatReplyTiming({
    status: 'failed',
    timestamp: START,
    firstResponseAt: FIRST,
    lastAppendedAt: LAST,
  });

  assert.match(text, /中断 /);
});

test('等 44 分钟后一次性收到内容：首响与完成同一秒，但等待时长可见且不出现 0s', () => {
  const text = formatReplyTiming({
    status: 'completed',
    turnStartedAt: '2026-09-30T12:53:15.922Z',
    timestamp: '2026-09-30T13:37:16.710Z',
    firstResponseAt: '2026-09-30T13:37:16.710Z',
    lastAppendedAt: '2026-09-30T13:37:16.770Z',
  });

  // 等 44 分钟后一次性收到全部内容：首响与完成同一秒是事实，等待时长必须显式给出。
  assert.match(text, /^首响 \d{2}:\d{2}:\d{2}（等待 44m 1s） · 完成 \d{2}:\d{2}:\d{2}$/);
  assert.equal(text.includes('0s'), false);
});

test('跨秒但不足一秒的跨度也不显示耗时', () => {
  const text = formatReplyTiming({
    status: 'completed',
    timestamp: '2026-09-30T13:37:20.900Z',
    firstResponseAt: '2026-09-30T13:37:20.900Z',
    lastAppendedAt: '2026-09-30T13:37:21.100Z',
  });

  assert.match(text, /^首响 \d{2}:\d{2}:\d{2} · 完成 \d{2}:\d{2}:\d{2}$/);
  assert.equal(text.includes('（'), false);
});

test('首响与最后追加完全同刻时不再重复输出完成段', () => {
  const text = formatReplyTiming({
    status: 'completed',
    timestamp: '2026-09-30T12:53:20.000Z',
    firstResponseAt: '2026-09-30T12:53:20.000Z',
    lastAppendedAt: '2026-09-30T12:53:20.000Z',
  });

  // 两个时刻相同时，「完成 <同刻>」只是重复同一时间戳（旧实现此时不输出完成段）。
  assert.match(text, /^首响 \d{2}:\d{2}:\d{2}$/);
  assert.equal(text.includes('完成'), false);
});

test('还没有首响时显示等待中，而不是空占位', () => {
  const text = formatReplyTiming({
    status: 'streaming',
    turnStartedAt: '2026-09-30T12:53:15.000Z',
    timestamp: null,
    firstResponseAt: null,
    lastAppendedAt: null,
  }, new Date('2026-09-30T12:57:00.000Z').getTime());

  assert.equal(text, '等待中 3m 45s');
});

test('历史消息的 turnStartedAt 缺失或晚于用户消息时按列表修正', () => {
  const messages = [
    { role: 'user', messageId: 'u1', timestamp: '2026-09-30T12:53:15.922Z' },
    { role: 'assistant', messageId: 'a1', timestamp: '2026-09-30T13:37:16.710Z' },
    { role: 'user', messageId: 'u2', timestamp: '2026-09-30T13:37:35.803Z' },
    {
      role: 'assistant',
      messageId: 'a2',
      timestamp: '2026-09-30T13:46:43.892Z',
      // 服务重启恢复时被写成重启时刻（真实起点是上一条 user 消息）。
      turnStartedAt: '2026-09-30T13:46:43.867Z',
    },
  ];

  annotateTurnStartedAtMessages(messages);

  assert.equal(messages[1].turnStartedAt, '2026-09-30T12:53:15.922Z');
  assert.equal(messages[3].turnStartedAt, '2026-09-30T13:37:35.803Z');

  // 服务端字段正确（不晚于用户消息）时保持原样；窗口从 assistant 开始时也不乱猜。
  const withServerField = [
    { role: 'user', timestamp: '2026-09-30T10:00:00.000Z' },
    { role: 'assistant', turnStartedAt: '2026-09-30T10:00:00.000Z', timestamp: '2026-09-30T10:00:01.000Z' },
  ];
  annotateTurnStartedAtMessages(withServerField);
  assert.equal(withServerField[1].turnStartedAt, '2026-09-30T10:00:00.000Z');
  annotateTurnStartedAtMessages(null);
});

test('流式中存在未完成的 task 时显示「等待子代理」并带出子代理类型', () => {
  const text = formatReplyTiming({
    status: 'streaming',
    turnStartedAt: '2026-09-30T12:53:15.000Z',
    timestamp: '2026-09-30T12:53:20.000Z',
    firstResponseAt: '2026-09-30T12:53:20.000Z',
    lastAppendedAt: '2026-09-30T12:58:09.000Z',
    toolCalls: [
      { name: 'task', done: false, input: { subagent_type: 'explore' }, meta: { title: '查依赖' } },
      { name: 'task', done: false, input: { subagent_type: 'general' }, meta: { title: '实现' } },
      { name: 'task', done: true, input: { subagent_type: 'executor' }, meta: { title: '已完成' } },
      { name: 'bash', done: false, input: { command: 'pnpm test' } },
    ],
  }, new Date('2026-09-30T13:00:00.000Z').getTime());

  assert.match(text, /等待子代理 2 个（explore \/ general） · 已 1m 51s$/);
});

test('没有未完成 task 时不显示等待子代理', () => {
  const text = formatReplyTiming({
    status: 'streaming',
    turnStartedAt: '2026-09-30T12:53:15.000Z',
    firstResponseAt: '2026-09-30T12:53:20.000Z',
    lastAppendedAt: '2026-09-30T12:58:09.000Z',
    toolCalls: [{ name: 'task', done: true, input: { subagent_type: 'explore' } }],
  });

  assert.equal(text.includes('等待子代理'), false);
});

test('静默工具等待按整轮计时，完成后冻结且最后输出时间独立', () => {
  const msg = { turnStartedAt: START, timestamp: FIRST, firstResponseAt: FIRST, lastAppendedAt: LAST };
  const now = Date.parse(START) + 1440000;
  assert.match(formatReplyTiming({ ...msg, status: 'streaming' }, now), /已耗时 24m 0s/);
  const done = { ...msg, status: 'completed', completedAt: new Date(now).toISOString() };
  assert.match(formatReplyTiming(done, now + 60000), /完成 .*（24m 0s）/);
});

test('正负设备偏差和高延迟探针均不改变静默运行时长', async () => {
  const { syncReplyClock, replyIso } = await import('../../src/session/reply-time');
  try {
    for (const skew of [-300000, 300000]) {
      syncReplyClock(100, 150 + skew, 200);
      const start = replyIso();
      syncReplyClock(100, 999999, 5000);
      const first = replyIso();
      const text = formatReplyTiming({ status: 'streaming', turnStartedAt: start,
        firstResponseAt: first, lastAppendedAt: first }, Date.parse(start) + 240000);
      assert.match(text, /已耗时 4m 0s/);
      assert.ok(Math.abs(Date.parse(first) - Date.now() - skew) < 1000);
    }
  } finally { syncReplyClock(0, 0, 0); }
});
