import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionTurnCoordinator, MAX_FOLLOW_UP_QUEUE_SIZE } from '../../srv/session-turn-coordinator';

function createHarness() {
  const activeProcesses = new Map<string, any>();
  const wsSessionMap = new Map<any, string>();
  const viewerA: any = { readyState: 1, sessionEventAcks: new Map(), sent: [] as any[] };
  const viewerB: any = { readyState: 1, sessionEventAcks: new Map(), sent: [] as any[] };
  wsSessionMap.set(viewerA, 's1');
  const sessions = new Map<string, any>([['s1', { id: 's1', messages: [] }]]);
  const submitted: Array<{ viewer: any; message: any; options: any }> = [];
  const coordinator = createSessionTurnCoordinator({
    activeProcesses,
    wsSessionMap,
    getAuthenticatedClients: () => [viewerA, viewerB],
    wsSend: (ws, packet) => ws.sent.push(packet),
    isSessionClearing: () => false,
    loadSession: (id) => sessions.get(id) ?? null,
    saveSession: (session) => sessions.set(session.id, session),
    broadcastSessionSnapshot() { return true; },
    broadcastSessionListForSession() {},
    submitQueuedMessage: (viewer, message, options) => {
      submitted.push({ viewer, message, options });
      return { accepted: true, sessionId: message.sessionId };
    },
  });
  return { coordinator, activeProcesses, wsSessionMap, viewerA, viewerB, sessions, submitted };
}

test('FIFO 入队、clientMessageId 幂等去重、上限保护与跨端广播', () => {
  const h = createHarness();
  const r1 = h.coordinator.enqueue('s1', {
    clientMessageId: 'q1',
    text: '第一条',
    attachments: [],
    createdAt: '2026-12-25T10:00:00.000Z',
    requesterWs: h.viewerA,
  });
  assert.equal(r1.ok, true);
  if (r1.ok) assert.equal(r1.deduplicated, false);

  const dup = h.coordinator.enqueue('s1', {
    clientMessageId: 'q1',
    text: '第一条',
    attachments: [],
    createdAt: '2026-12-25T10:00:01.000Z',
  });
  assert.equal(dup.ok, true);
  if (dup.ok) assert.equal(dup.deduplicated, true);

  const conflict = h.coordinator.enqueue('s1', {
    clientMessageId: 'q1',
    text: '不同内容',
    attachments: [],
    createdAt: '2026-12-25T10:00:02.000Z',
  });
  assert.equal(conflict.ok, false);

  const attachConflict = h.coordinator.enqueue('s1', {
    clientMessageId: 'q1',
    text: '第一条',
    attachments: [{ id: 'diff-att', kind: 'file', filename: 'x.txt', size: 1 }],
    createdAt: '2026-12-25T10:00:02.000Z',
  });
  assert.equal(attachConflict.ok, false);
  assert.equal(h.coordinator.hasItem('s1', 'q1'), true);
  assert.equal(h.coordinator.hasItem('s1', 'missing'), false);

  for (let i = 2; i <= MAX_FOLLOW_UP_QUEUE_SIZE; i++) {
    const res = h.coordinator.enqueue('s1', {
      clientMessageId: `q${i}`,
      text: `第 ${i} 条`,
      attachments: [],
      createdAt: '2026-12-25T10:00:03.000Z',
    });
    assert.equal(res.ok, true);
  }
  const overflow = h.coordinator.enqueue('s1', {
    clientMessageId: 'overflow',
    text: '溢出',
    attachments: [],
    createdAt: '2026-12-25T10:00:04.000Z',
  });
  assert.equal(overflow.ok, false);
  assert.equal(h.coordinator.getSnapshot('s1').items.length, MAX_FOLLOW_UP_QUEUE_SIZE);
  assert.equal(h.viewerB.sent.at(-1).type, 'session_queue_updated');
});

test('暂停状态拦截自动出队，解除暂停后按原顺序消费；发起端离线时使用无订阅占位 viewer', () => {
  const h = createHarness();
  h.coordinator.enqueue('s1', {
    clientMessageId: 'q1',
    text: '第一条',
    attachments: [{ id: 'a1', kind: 'file', filename: 'a.log', size: 12 }],
    createdAt: '2026-12-25T10:00:00.000Z',
    requesterWs: h.viewerA,
  });
  h.coordinator.enqueue('s1', {
    clientMessageId: 'q2',
    text: '第二条',
    attachments: [],
    createdAt: '2026-12-25T10:00:01.000Z',
  });

  // 暂停后不得自动出队
  assert.equal(h.coordinator.pause('s1', 'user_abort'), true);
  assert.equal(h.coordinator.hasPendingAutoDrain('s1'), false);
  assert.equal(h.coordinator.drainNext('s1'), false);
  assert.equal(h.submitted.length, 0);

  // 模拟发起端已切走会话
  h.wsSessionMap.set(h.viewerA, 'other-session');
  assert.equal(h.coordinator.drainNext('s1', { forceResume: true }), true);
  assert.equal(h.submitted.length, 1);
  assert.equal(h.submitted[0].message.text, '第一条');
  assert.equal(h.submitted[0].options.subscribeToSession, false);
  assert.equal(h.coordinator.getSnapshot('s1').items.length, 1);
  assert.equal(h.coordinator.getSnapshot('s1').items[0].clientMessageId, 'q2');
});

test('取消单条与清空队列同步更新状态并清除暂停标记', () => {
  const h = createHarness();
  h.coordinator.enqueue('s1', {
    clientMessageId: 'q1',
    text: '保留',
    attachments: [],
    createdAt: '2026-12-25T10:00:00.000Z',
  });
  h.coordinator.enqueue('s1', {
    clientMessageId: 'q2',
    text: '删除',
    attachments: [],
    createdAt: '2026-12-25T10:00:01.000Z',
  });
  h.coordinator.pause('s1', 'turn_failed');
  const removed = h.coordinator.cancelItem('s1', 'q2');
  assert.equal(removed?.text, '删除');
  assert.equal(h.coordinator.getSnapshot('s1').items.length, 1);
  h.coordinator.clear('s1');
  assert.deepEqual(h.coordinator.getSnapshot('s1'), { items: [], pausedReason: null });
});

test('出队被拒时把消息放回队首、暂停队列并推进未读通知，清理期间拒绝出队', async () => {
  let clearing = true;
  const sessions = new Map<string, any>([['s1', { id: 's1', messages: [], notificationVersion: 1, readVersion: 1 }]]);
  const activeProcesses = new Map<string, any>();
  const wsSessionMap = new Map<any, string>();
  const viewer: any = { readyState: 1, sessionEventAcks: new Map(), sent: [] as any[] };
  const coordinator = createSessionTurnCoordinator({
    activeProcesses,
    wsSessionMap,
    getAuthenticatedClients: () => [viewer],
    wsSend: (ws, packet) => ws.sent.push(packet),
    isSessionClearing: () => clearing,
    loadSession: (id) => sessions.get(id) ?? null,
    saveSession: (session) => sessions.set(session.id, session),
    broadcastSessionSnapshot() { return true; },
    broadcastSessionListForSession() {},
    submitQueuedMessage: async () => ({ accepted: false, reason: '模型不可用' }),
  });
  coordinator.enqueue('s1', {
    clientMessageId: 'q-fail',
    text: '需要保留',
    attachments: [{ id: 'a1', kind: 'file', filename: 'a.txt', size: 10 }],
    createdAt: '2026-12-25T10:00:00.000Z',
  });
  assert.equal(coordinator.drainNext('s1'), false);
  // 清理互斥期间即使 forceResume 也不得提前清除 pausedReason。
  coordinator.pause('s1', 'user_abort');
  assert.equal(coordinator.drainNext('s1', { forceResume: true }), false);
  assert.equal(coordinator.getSnapshot('s1').pausedReason, 'user_abort');
  clearing = false;
  assert.equal(coordinator.drainNext('s1', { forceResume: true }), true);
  await new Promise((resolve) => setImmediate(resolve));
  const snap = coordinator.getSnapshot('s1');
  assert.equal(snap.pausedReason, 'turn_failed');
  assert.equal(snap.items.length, 1);
  assert.equal(snap.items[0].clientMessageId, 'q-fail');
  assert.equal(sessions.get('s1').notificationVersion, 2);
});
