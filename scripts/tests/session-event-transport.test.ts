import assert from 'node:assert/strict';
import test from 'node:test';

import {
  rememberSessionEventAck,
  shouldSendLegacySessionSnapshot,
} from '../../srv/session-event-transport';

test('仅记录合法会话事件 ack，非法序号不能建立传输凭证', () => {
  const viewer: any = { sessionEventAcks: new Map() };
  assert.equal(rememberSessionEventAck(viewer, { sessionId: 's1', lastAppliedSeq: 9 }), true);
  assert.equal(viewer.sessionEventAcks.get('s1'), 9);

  for (const message of [
    { sessionId: '', lastAppliedSeq: 9 },
    { sessionId: 's1', lastAppliedSeq: 0 },
    { sessionId: 's1', lastAppliedSeq: 1.5 },
    { sessionId: 's1', lastAppliedSeq: Number.NaN },
  ]) {
    assert.equal(rememberSessionEventAck(viewer, message), false);
  }
  assert.equal(viewer.sessionEventAcks.get('s1'), 9);
});

test('已确认权威事件的连接跳过旧式 session_info 回退', () => {
  const orderedEvent = { sessionSeq: 12 };
  const acknowledged: any = { sessionEventAcks: new Map([['s1', 11]]) };
  assert.equal(shouldSendLegacySessionSnapshot(acknowledged, 's1', orderedEvent), false);
});

test('未确认连接、事件缺失或失败时保留旧式兼容回退', () => {
  const orderedEvent = { sessionSeq: 12 };
  const unacknowledged: any = { sessionEventAcks: new Map() };
  assert.equal(shouldSendLegacySessionSnapshot(unacknowledged, 's1', orderedEvent), true);
  assert.equal(shouldSendLegacySessionSnapshot(unacknowledged, 's1', null), true);

  const acknowledged: any = { sessionEventAcks: new Map([['s1', 11]]) };
  assert.equal(shouldSendLegacySessionSnapshot(acknowledged, 's1', null), true);
});
