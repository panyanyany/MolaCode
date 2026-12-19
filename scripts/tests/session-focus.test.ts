import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createPrioritizedWsDispatcher } from '../../srv/ws-message-scheduler';
import { createSessionContextReset } from '../../srv/session-context-reset';
import { createSessionEventStore } from '../../srv/session-events';
import { setupSessions } from '../../srv/sessions';

function createSessionFixture(sessionId: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-focus-'));
  const sessionsDir = path.join(root, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'attachments'), { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, `${sessionId}.json`), JSON.stringify({
    id: sessionId,
    agent: 'claude',
    title: 'focus test',
    updated: '2026-11-12T16:28:00Z',
    eventSequence: 7,
    messages: [{ role: 'user', content: 'hello' }],
    hasUnread: true,
  }));
  return root;
}

function createSessions(root: string, activeProcesses = new Map(), overrides = {}) {
  return setupSessions({
    attachmentsDir: path.join(root, 'attachments'),
    sessionsDir: path.join(root, 'sessions'),
    activeProcesses,
    sessionListCache: { sessions: [], expiresAt: 0 },
    wsSessionMap: new Map(),
    loadProjectsConfig: () => ({ projects: [] }),
    sessionListCacheTtlMs: 1000,
    initialHistoryCount: 12,
    preloadPreviewMessageCount: 3,
    historyChunkSize: 24,
    historyChunkBufferLimit: 1024,
    historyChunkRetryMs: 1,
    normalizeAgent: (agent: unknown) => String(agent || 'claude'),
    normalizeProjectPathKey: (value: unknown) => String(value || ''),
    writeJsonAtomic: (file: string, data: unknown) => fs.writeFileSync(file, JSON.stringify(data)),
    wsSend: (_ws: unknown, message: any) => sent.push(message),
    sendConnectionDebug: () => {},
    broadcastResetSnapshot: () => true,
    promoteProjectToFront: () => {},
    ...overrides,
  });
}

const sent: any[] = [];

test('WS 预览成功与不存在的错误都回显请求身份，旧客户端仍可不传 ID', () => {
  const root = createSessionFixture('preview');
  try {
    sent.length = 0;
    const sessions = createSessions(root);
    sessions.handlePreloadSession({}, 'preview', { loadRequestId: 'preview-first' });
    assert.equal(sent[0].loadRequestId, 'preview-first');
    assert.equal(sent[0].preloadOnly, true);
    sent.length = 0;
    sessions.handlePreloadSession({}, 'missing', { loadRequestId: 'preview-second' });
    assert.deepEqual(sent[0], { type: 'error', message: 'Session not found', sessionId: 'missing',
      preloadOnly: true, loadRequestId: 'preview-second' });
    sent.length = 0;
    sessions.handlePreloadSession({}, 'preview');
    assert.equal(sent[0].type, 'session_info'); assert.equal(sent[0].loadRequestId, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('WS 权威加载失败保留会话及请求身份，供前端准确收尾', () => {
  const root = createSessionFixture('existing');
  try {
    sent.length = 0;
    createSessions(root).handleLoadSession({ readyState: 1 }, 'missing', { loadRequestId: 'load-1' });
    assert.deepEqual(sent[0], { type: 'error', message: 'Session not found', sessionId: 'missing',
      loadRequestId: 'load-1', loadScope: 'in_session' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('focus_session 只绑定路由并返回轻量 ack，不携带消息正文且不清未读', () => {
  const sessionId = 'focus-session';
  const root = createSessionFixture(sessionId);
  const viewerCalls: unknown[] = [];
  const activeProcesses = new Map([[sessionId, { addViewer: (ws: unknown) => viewerCalls.push(ws) }]]);
  const sessions = createSessions(root, activeProcesses);
  const ws = { readyState: 1 };
  sent.length = 0;

  sessions.handleFocusSession(ws, sessionId, { loadRequestId: 'request-1' });
  const ack = sent.find((message) => message.type === 'session_focused');
  assert.equal(ack?.sessionId, sessionId);
  assert.equal(ack?.loadRequestId, 'request-1');
  assert.equal(ack?.hadUnread, true);
  assert.equal(ack?.notificationVersion, 1);
  assert.equal(ack?.readVersion, 0);
  assert.equal(ack?.hasUnread, true);
  assert.equal(ack?.isRunning, true);
  assert.equal(ack?.updated, '2026-11-12T16:28:00Z');
  assert.equal(ack?.eventSequence, 7);
  assert.equal('messages' in ack, false);
  assert.equal(viewerCalls.length, 1);

  const session = sessions.loadSession(sessionId);
  assert.equal(session?.hasUnread, true);
  assert.equal(sessions.getSessionListSnapshot()[0]?.hasUnread, true);
  sessions.sessionStore.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('session_read 原子推进版本、双端单次广播且不改时间/正文事件', () => {
  const sessionId = 'read-session';
  const root = createSessionFixture(sessionId);
  const first = { readyState: 1, isAuthenticated: true, wsId: 'page-one' };
  const second = { readyState: 1, isAuthenticated: true, wsId: 'page-two' };
  const clients = [first, second];
  const sessions = createSessions(root, new Map(), { getAuthenticatedClients: () => clients });
  try {
    sent.length = 0;
    const original = sessions.loadSession(sessionId);
    const eventCount = sessions.sessionEventStore.read(sessionId).length;
    sessions.handleSessionRead(first, sessionId, 1);
    const broadcasts = sent.filter(message => message.type === 'session_read_state');
    assert.equal(broadcasts.length, 2);
    assert.deepEqual(broadcasts[0], { type: 'session_read_state', sessionId, notificationVersion: 1, readVersion: 1, hasUnread: false });
    assert.equal(sessions.loadSession(sessionId)?.updated, original?.updated);
    assert.equal(sessions.sessionEventStore.read(sessionId).length, eventCount);
    assert.equal(sessions.loadSession(sessionId)?.hasUnread, false);

    sent.length = 0;
    sessions.handleSessionRead(first, sessionId, 1);
    assert.deepEqual(sent, [{ type: 'session_read_state', sessionId, notificationVersion: 1, readVersion: 1, hasUnread: false }]);
    assert.equal(sessions.loadSession(sessionId)?.updated, original?.updated);
    assert.equal(sessions.sessionEventStore.read(sessionId).length, eventCount);
  } finally { sessions.sessionStore.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('focus_session 是高优先级命令并可取消同会话排队 preload', () => {
  const calls: string[] = [];
  const dispatch = createPrioritizedWsDispatcher((_, message: any) => {
    calls.push(`${message.type}:${message.sessionId}`);
  });
  const preload = { readyState: 1 };
  const focus = { readyState: 1 };
  dispatch.dispatch(preload, { type: 'preload_session', sessionId: 'session-a' });
  dispatch.dispatch(focus, { type: 'focus_session', sessionId: 'session-a' });
  assert.deepEqual(calls, ['focus_session:session-a']);
  dispatch.dispose(preload);
});

test('focus_session 对无 addViewer 的 active process 仍绑定 ws', () => {
  const sessionId = 'legacy-focus-session';
  const root = createSessionFixture(sessionId);
  const activeProcess: any = {};
  const activeProcesses = new Map([[sessionId, activeProcess]]);
  const sessions = createSessions(root, activeProcesses);
  const ws = { readyState: 1 };
  sent.length = 0;

  sessions.handleFocusSession(ws, sessionId, {});
  assert.equal(activeProcess.ws, ws);
  fs.rmSync(root, { recursive: true, force: true });
});

// 截断必须同时淘汰内存线程；只验证 JSON 里的 ID 会漏掉旧上下文复用。
test('截断编辑在保存新历史前关闭旧运行时，并保留续接标记', async () => {
  const root = createSessionFixture('truncate-runtime');
  const file = path.join(root, 'sessions', 'truncate-runtime.json');
  try {
    const original = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(original, { agent: 'codex', codexThreadId: 'old-thread', messages: [
      { role: 'user', content: '保留', clientMessageId: 'keep' },
      { role: 'user', content: '删除的秘密', clientMessageId: 'remove' },
    ] });
    fs.writeFileSync(file, JSON.stringify(original));
    const closed: string[] = [];
    const peer = { readyState: 1, isAuthenticated: true, wsId: 'truncate-peer' };
    let api: ReturnType<typeof createSessions>;
    api = createSessions(root, new Map(), {
      getAuthenticatedClients: () => [peer],
      contextReset: createSessionContextReset({
        activeProcesses: new Map(),
        loadSession: (id: string) => api.loadSession(id),
        saveSession: (session: any) => api.saveSession(session),
        stopRuntime: async (session: any) => {
          closed.push(session.id);
          assert.equal(api.loadSession(session.id)?.codexThreadId, 'old-thread');
        },
        clearRuntimeSessionId: (session: any) => { session.codexThreadId = null; session.runtimeContexts = {}; },
      }),
    });
    sent.length = 0;
    await api.handleTruncateSessionForEdit({}, { sessionId: original.id, anchor: { clientMessageId: 'remove' } });
    assert.deepEqual(closed, [original.id]);
    const saved = api.loadSession(original.id);
    assert.equal(saved?.codexThreadId, null);
    assert.deepEqual(saved?.messages.map((m: any) => m.content), ['保留']);
    assert.equal(saved?.pendingThreadCarryover.reason, 'truncate_edit');
    assert.equal(saved?.notificationVersion, 1);
    assert.equal(saved?.readVersion, 1);
    assert.deepEqual(sent.find(message => message.type === 'session_read_state'), {
      type: 'session_read_state', sessionId: original.id, notificationVersion: 1, readVersion: 1, hasUnread: false,
    });
    api.sessionStore.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('回放区分 checkpoint 游标过期与损坏日志，两个路径都通知客户端校正', () => {
  const sessionId = 'replay-cursor';
  const root = createSessionFixture(sessionId);
  const logs: { level: string; event: string; fields: Record<string, unknown> }[] = [];
  try {
    sent.length = 0;
    const sessionsDir = path.join(root, 'sessions');
    const store = createSessionEventStore({ sessionsDir, maxEventLogBytes: 200 });
    const session = { id: sessionId, eventSequence: 0 };
    store.append(session, { type: 'session_snapshot', payload: { data: 'x'.repeat(300) } });
    assert.equal(store.compact(session), true);
    const sessions = createSessions(root, new Map(), {
      plog: (level: string, event: string, fields: Record<string, unknown>) => logs.push({ level, event, fields }),
    });
    sessions.handleReplaySessionEvents({}, sessionId, 0);
    assert.equal(sent.at(-1)?.type, 'session_event_correction');
    assert.deepEqual(logs.at(-1), { level: 'INFO', event: 'session_event_replay_cursor_expired',
      fields: { sessionId, afterSeq: 0, checkpointSeq: 1 } });

    fs.appendFileSync(path.join(sessionsDir, `${sessionId}.events.ndjson`), 'malformed\n');
    sessions.handleReplaySessionEvents({}, sessionId, 0);
    assert.equal(sent.at(-1)?.type, 'session_event_correction');
    assert.equal(logs.at(-1)?.level, 'ERROR');
    assert.equal(logs.at(-1)?.event, 'session_event_replay_failed');
    assert.match(String(logs.at(-1)?.fields.stack), /corrupt_session_event_log/);
    assert.match(String((logs.at(-1)?.fields.cause as { stack?: string } | undefined)?.stack), /SyntaxError/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
