import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveRecoveredTurnStartedAtMs, turnStartedAtIso } from '../../srv/turn-timing';

test('turnStartedAtIso 从 entry.startedAtMs 生成 ISO，缺失时返回 null', () => {
  assert.equal(turnStartedAtIso({ startedAtMs: Date.parse('2026-09-30T12:53:15.922Z') }), '2026-09-30T12:53:15.922Z');
  assert.equal(turnStartedAtIso({}), null);
  assert.equal(turnStartedAtIso(null), null);
  assert.equal(turnStartedAtIso({ startedAtMs: Number.NaN }), null);
});

test('恢复运行中的会话时用最后一条 user 消息当本轮起点', () => {
  const session = {
    messages: [
      { role: 'user', timestamp: '2026-09-30T12:53:15.922Z' },
      { role: 'assistant', timestamp: '2026-09-30T13:37:16.710Z' },
      { role: 'user', timestamp: '2026-09-30T13:37:35.803Z' },
    ],
  };

  assert.equal(
    resolveRecoveredTurnStartedAtMs(session),
    Date.parse('2026-09-30T13:37:35.803Z'),
  );
  // 没有可用时间戳时返回 null，调用方保留原值。
  assert.equal(resolveRecoveredTurnStartedAtMs({ messages: [{ role: 'assistant', timestamp: 'x' }] }), null);
  assert.equal(resolveRecoveredTurnStartedAtMs(null), null);
});
