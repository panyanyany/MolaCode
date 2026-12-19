import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { advanceSessionNotification, clearSessionUnread, getSessionReadState, markSessionRead, reconcileSessionReadState } from '../../srv/session-read-state';
import { createSessionSqliteStore } from '../../srv/session-sqlite-store';

test('独立未读版本兼容旧 hasUnread 并拒绝非法、越界及重复回执', () => {
  assert.deepEqual(getSessionReadState({ hasUnread: true }), { notificationVersion: 1, readVersion: 0, hasUnread: true });
  const meta: Record<string, unknown> = { notificationVersion: 3, readVersion: 1 };
  assert.equal(markSessionRead(meta, 2), true);
  assert.deepEqual(getSessionReadState(meta), { notificationVersion: 3, readVersion: 2, hasUnread: true });
  for (const value of [2, 4, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '3', null]) assert.equal(markSessionRead(meta, value), false);
  assert.equal(markSessionRead(meta, 3), true);
  assert.deepEqual(getSessionReadState(meta), { notificationVersion: 3, readVersion: 3, hasUnread: false });
});

test('SQLite 正文迟到回写与读取回执在存储层保留权威版本', t => {
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-read-state-'));
  const store = createSessionSqliteStore({ sessionsDir });
  t.after(() => { store.close(); fs.rmSync(sessionsDir, { recursive: true, force: true }); });
  store.saveSession({ id: 'read-state', messages: [] });
  const stale = store.loadSession('read-state')!;
  const current = store.loadSession('read-state')!;
  advanceSessionNotification(current);
  store.saveSession(current);
  const acknowledged = store.updateSessionMeta('read-state', meta => markSessionRead(meta, 1));
  assert.equal(acknowledged?.hasUnread, false);
  stale.messages.push({ role: 'assistant', content: 'late body' });
  store.saveSession(stale);
  assert.deepEqual(getSessionReadState(store.loadSession('read-state')!), {
    notificationVersion: 1, readVersion: 1, hasUnread: false,
  });
});

test('迟到的旧正文回写不能覆盖新通知或已读回执', () => {
  const stored = { notificationVersion: 5, readVersion: 5, hasUnread: false };
  const stale = { notificationVersion: 4, readVersion: 2, hasUnread: true };
  reconcileSessionReadState(stored, stale);
  assert.deepEqual(getSessionReadState(stale), { notificationVersion: 5, readVersion: 5, hasUnread: false });
  advanceSessionNotification(stale);
  assert.deepEqual(getSessionReadState(stale), { notificationVersion: 6, readVersion: 5, hasUnread: true });
  reconcileSessionReadState(stored, stale);
  assert.deepEqual(getSessionReadState(stale), { notificationVersion: 6, readVersion: 5, hasUnread: true });
});

test('清空提醒后旧回执不能清掉后续提醒', () => {
  const meta: Record<string, unknown> = { notificationVersion: 8, readVersion: 6 };
  clearSessionUnread(meta);
  assert.deepEqual(getSessionReadState(meta), { notificationVersion: 8, readVersion: 8, hasUnread: false });
  advanceSessionNotification(meta);
  assert.equal(markSessionRead(meta, 8), false);
  assert.deepEqual(getSessionReadState(meta), { notificationVersion: 9, readVersion: 8, hasUnread: true });
});
