import assert from 'node:assert/strict';
import test from 'node:test';

import { SessionSynchronizer } from '../../src/session/session-synchronizer';
import type { SessionEvent } from '../../src/types';

function event(sessionSeq: number, sessionId = 'sync-session'): SessionEvent {
  return {
    eventId: `event-${sessionSeq}`,
    sessionId,
    sessionSeq,
    type: 'session_snapshot',
    timestamp: '2026-09-04T00:00:00.000Z',
    payload: {},
  };
}

test('同步器忽略重复事件且只应用一次', () => {
  const synchronizer = new SessionSynchronizer();
  assert.deepEqual(synchronizer.receive(event(1)).apply.map((item) => item.sessionSeq), [1]);
  assert.equal(synchronizer.receive(event(1)).ignored, true);
  assert.equal(synchronizer.getLastAppliedSeq('sync-session'), 1);
});

test('同步器等待缺口并在补齐后按序应用', () => {
  const synchronizer = new SessionSynchronizer();
  synchronizer.acceptSnapshot('sync-session', 0);
  const gap = synchronizer.receive(event(2));
  assert.equal(gap.status, 'syncing');
  assert.equal(gap.replayAfter, 0);
  assert.deepEqual(gap.apply, []);

  const recovered = synchronizer.receive(event(1));
  assert.deepEqual(recovered.apply.map((item) => item.sessionSeq), [1, 2]);
  assert.equal(recovered.status, 'synced');
});

test('冷打开没有基线时不从零回放，校正后继续应用更晚的事件', () => {
  const synchronizer = new SessionSynchronizer();
  const waiting = synchronizer.receive(event(21));
  assert.equal(waiting.status, 'syncing');
  assert.equal(waiting.replayAfter, undefined);
  assert.equal(synchronizer.needsSnapshot('sync-session'), true);
  assert.deepEqual(synchronizer.receive(event(22)).apply, []);
  assert.equal(synchronizer.getLastAppliedSeq('sync-session'), 0);

  const recovered = synchronizer.recoverFromSnapshot('sync-session', 21);
  assert.deepEqual(recovered.apply.map(item => item.sessionSeq), [22]);
  assert.equal(recovered.status, 'synced');
  assert.equal(synchronizer.getLastAppliedSeq('sync-session'), 22);
});

test('校正失败后实时事件不能重置失败或越过缺口；重试后只补快照之后的缺口', () => {
  const synchronizer = new SessionSynchronizer();
  synchronizer.acceptSnapshot('sync-session', 3);
  assert.equal(synchronizer.receive(event(7)).replayAfter, 3);
  assert.equal(synchronizer.requireSnapshot('sync-session'), 'syncing');
  assert.equal(synchronizer.setSnapshotRecoveryStatus('sync-session', 'retry'), true);
  assert.deepEqual(synchronizer.receive(event(8)), { apply: [], ignored: false, status: 'retry' });
  assert.equal(synchronizer.setSnapshotRecoveryStatus('sync-session', 'syncing'), true);

  assert.equal(synchronizer.recoverFromSnapshot('sync-session', 6).replayAfter, 6);
  assert.deepEqual(synchronizer.receive(event(7)).apply.map(item => item.sessionSeq), [7, 8]);
  assert.equal(synchronizer.getStatus('sync-session'), 'synced');
});

test('完整快照建立基线后忽略旧式尾部事件', () => {
  const synchronizer = new SessionSynchronizer();
  synchronizer.acceptSnapshot('sync-session', 10);
  synchronizer.acceptSnapshot('sync-session', 7);
  assert.equal(synchronizer.receive(event(9)).ignored, true);
  assert.deepEqual(synchronizer.receive(event(11)).apply.map((item) => item.sessionSeq), [11]);
});
