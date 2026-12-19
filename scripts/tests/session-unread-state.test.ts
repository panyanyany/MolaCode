import test from 'node:test';
import { assessSessionCache } from '../../src/session/session-cache-read-policy';
import assert from 'node:assert/strict';
import { createSessionReadConfirmer, mergeUnreadState, resetUnreadState } from '../../src/session/unread-state';

test('未读版本只单调前进，旧列表或快照不能把新版本回退', () => {
  resetUnreadState();
  assert.deepEqual(mergeUnreadState('s', { notificationVersion: 9, readVersion: 6 }), {
    notificationVersion: 9, readVersion: 6, hasUnread: true,
  });
  assert.deepEqual(mergeUnreadState('s', { notificationVersion: 7, readVersion: 8, hasUnread: false }), {
    notificationVersion: 9, readVersion: 8, hasUnread: true,
  });
});

test('旧服务端数据继续采用 hasUnread 布尔字段', () => {
  resetUnreadState();
  assert.equal(mergeUnreadState('s', { hasUnread: true }).hasUnread, true);
  assert.equal(mergeUnreadState('s', { hasUnread: false }).hasUnread, false);
});

test('仅实际可见并呈现的版本发送，合并重复通知，重连补发未确认版本', () => {
  let eligible = false;
  resetUnreadState();
  const sent: number[] = [];
  const reader = createSessionReadConfirmer({ send: (_id, version) => sent.push(version), isEligible: () => eligible });
  reader.presented('s', 3);
  assert.deepEqual(sent, []);
  eligible = true;
  reader.retry('s');
  assert.deepEqual(sent, []);
  reader.presented('s', 3);
  assert.deepEqual(sent, [3]);
  reader.reconnect('s');
  assert.deepEqual(sent, [3, 3]);
  reader.acknowledged('s', 3);
  reader.reconnect('s');
  assert.deepEqual(sent, [3, 3]);
});

test('已上翻时保持候选，不发送；滚到末尾后才确认', () => {
  let atEnd = false;
  resetUnreadState();
  const sent: number[] = [];
  const reader = createSessionReadConfirmer({ send: (_id, version) => sent.push(version), isEligible: () => atEnd });
  reader.presented('s', 11);
  assert.deepEqual(sent, []);
  atEnd = true;
  reader.presented('s', 11);
  assert.deepEqual(sent, [11]);
});

test('断线恢复时不可发送则保留补发标记，回到可见前台后重发', () => {
  let eligible = true;
  resetUnreadState();
  const sent: number[] = [];
  const reader = createSessionReadConfirmer({ send: (_id, version) => sent.push(version), isEligible: () => eligible });
  reader.presented('s', 17);
  eligible = false;
  reader.reconnect('s');
  assert.deepEqual(sent, [17]);
  eligible = true;
  reader.retry('s');
  assert.deepEqual(sent, [17, 17]);
});

test('有未读的同版缓存可以直接复用，旧版缓存不能冒领通知', () => {
  const meta = { id: 's', agent: 'codex', hasUnread: true, updated: 'now', notificationVersion: 3 };
  const entry = { version: 'now', contentAuthority: 'authoritative' as const, weight: 0, lastUsed: 0,
    snapshot: { sessionId: 's', messages: [], authoritative: true, historyPending: true } };
  assert.equal(assessSessionCache(entry, meta).disposition, 'weak');
  assert.equal(assessSessionCache({ ...entry, snapshot: { ...entry.snapshot, notificationVersion: 3 } }, meta).disposition, 'strong');
});
