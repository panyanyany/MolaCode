import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SessionEventLogError, createSessionEventStore } from '../../srv/session-events';

function createTemporarySessionsDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-session-events-'));
}

function createSession(id = 'session-events-1') {
  return { id, eventSequence: 0 };
}

test('会话事件按稳定身份和单调序号追加并可读取', () => {
  const sessionsDir = createTemporarySessionsDir();
  try {
    const store = createSessionEventStore({ sessionsDir });
    const session = createSession();

    const created = store.append(session, {
      type: 'message_created',
      payload: { role: 'user', content: '第一条' },
      commandId: 'command-1',
    });
    const completed = store.append(session, {
      type: 'turn_completed',
      payload: { reason: 'done' },
    });

    assert.equal(created.sessionSeq, 1);
    assert.equal(completed.sessionSeq, 2);
    assert.notEqual(created.eventId, completed.eventId);
    assert.equal(session.eventSequence, 2);
    assert.deepEqual(store.read(session.id), [created, completed]);
  } finally {
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  }
});

test('重新创建存储后从事件日志和会话元数据继续分配序号', () => {
  const sessionsDir = createTemporarySessionsDir();
  try {
    const session = createSession('session-events-restart');
    createSessionEventStore({ sessionsDir }).append(session, {
      type: 'message_created',
      payload: { role: 'user', content: '重启前' },
    });

    const reloadedSession = { ...session };
    const resumedEvent = createSessionEventStore({ sessionsDir }).append(reloadedSession, {
      type: 'message_created',
      payload: { role: 'user', content: '重启后' },
    });

    assert.equal(resumedEvent.sessionSeq, 2);
    assert.equal(reloadedSession.eventSequence, 2);
  } finally {
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  }
});

test('无效事件不会推进会话序号', () => {
  const sessionsDir = createTemporarySessionsDir();
  try {
    const store = createSessionEventStore({ sessionsDir });
    const session = createSession('session-events-invalid');

    assert.throws(() => store.append(session, { type: '', payload: {} }), SessionEventLogError);
    assert.equal(session.eventSequence, 0);
    assert.deepEqual(store.read(session.id), []);
  } finally {
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  }
});

test('非法会话 ID 不会清洗后碰撞到合法会话日志', () => {
  const sessionsDir = createTemporarySessionsDir();
  try {
    const store = createSessionEventStore({ sessionsDir });
    const session = createSession('session-events-valid');
    store.append(session, { type: 'message_created', payload: { role: 'user', content: '合法会话' } });

    assert.throws(
      () => store.read('session-events-valid!'),
      /invalid_session_id/,
    );
    assert.equal(store.getLastSequence('session-events-valid'), 1);
  } finally {
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  }
});

test('会话提交失败时回滚刚追加的事件和序号', () => {
  const sessionsDir = createTemporarySessionsDir();
  try {
    const store = createSessionEventStore({ sessionsDir });
    const session = createSession('session-events-commit-failure');

    assert.throws(
      () => store.appendAndCommit(session, {
        type: 'session_snapshot',
        payload: { snapshot: { messages: ['临时快照'] } },
      }, () => {
        throw new Error('save failed');
      }),
      /session_event_commit_failed/,
    );
    assert.equal(session.eventSequence, 0);
    assert.deepEqual(store.read(session.id), []);
  } finally {
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  }
});

test('损坏事件日志会拒绝读取和继续追加，避免跳过缺口', () => {
  const sessionsDir = createTemporarySessionsDir();
  try {
    const store = createSessionEventStore({ sessionsDir });
    const session = createSession('session-events-corrupt');
    store.append(session, { type: 'message_created', payload: { role: 'user', content: '有效事件' } });
    fs.appendFileSync(path.join(sessionsDir, `${session.id}.events.ndjson`), '{not-json}\n');

    assert.throws(() => store.read(session.id), SessionEventLogError);
    assert.throws(() => store.append(session, { type: 'turn_completed', payload: {} }), SessionEventLogError);
    assert.equal(session.eventSequence, 1);
  } finally {
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  }
});

test('压缩事件日志保留序号，旧序号回放会明确报告缺口', () => {
  const sessionsDir = createTemporarySessionsDir();
  try {
    const store = createSessionEventStore({ sessionsDir, maxEventLogBytes: 200 });
    const session = createSession('session-events-compact');
    store.append(session, { type: 'session_snapshot', payload: { snapshot: { messages: ['x'.repeat(300)] } } });
    assert.equal(store.compact(session), true);
    assert.equal(store.getLastSequence(session.id), 1);
    assert.throws(() => store.read(session.id, 0), /session_event_replay_gap/);
    const next = store.append(session, { type: 'session_snapshot', payload: { snapshot: { messages: [] } } });
    assert.equal(next.sessionSeq, 2);
  } finally {
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  }
});
