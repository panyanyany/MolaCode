import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupSessions } from '../../srv/sessions';

type PlogEntry = { level: string; event: string; payload: any };

// 最小会话服务：验证 SQLite 元数据列表、旧 JSON 懒迁移、保存刷新、运行态实时合并与删除清理。
function createHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-session-list-'));
  const sessionsDir = path.join(root, 'sessions');
  const attachmentsDir = path.join(root, 'attachments');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const logs: PlogEntry[] = [];
  const activeProcesses = new Map();
  const handlers = setupSessions({
    attachmentsDir,
    sessionsDir,
    activeProcesses,
    sessionListCache: { sessions: [], expiresAt: 0 },
    wsSessionMap: new Map(),
    loadProjectsConfig: () => ({ projects: [] }),
    sessionListCacheTtlMs: 0,
    initialHistoryCount: 50,
    preloadPreviewMessageCount: 20,
    historyChunkSize: 50,
    historyChunkBufferLimit: 200,
    historyChunkRetryMs: 100,
    normalizeAgent: (agent: unknown) => String(agent || 'claude'),
    normalizeProjectPathKey: (value: unknown) => String(value || ''),
    buildSessionModelMeta: () => ({}),
    resolveSessionDisplayModel: () => '',
    writeJsonAtomic: (filePath: string, value: unknown) => fs.writeFileSync(filePath, JSON.stringify(value, null, 2)),
    wsSend: () => {},
    promoteProjectToFront: () => true,
    plog: (level: string, event: string, payload: any) => logs.push({ level, event, payload }),
  });

  const writeLegacySession = (id: string, extra: Record<string, unknown> = {}) => {
    const filePath = path.join(sessionsDir, `${id}.json`);
    fs.writeFileSync(filePath, JSON.stringify({
      id,
      title: `标题-${id}`,
      agent: 'claude',
      updated: '2026-01-02T03:04:05.000Z',
      // 消息体故意放大：列表查询必须只读 SQLite sessions 元数据表，不反序列化消息正文。
      messages: Array.from({ length: 20 }, (_, index) => ({
        role: 'assistant',
        content: `消息 ${index} ${'x'.repeat(2000)}`,
      })),
      ...extra,
    }, null, 2));
    return filePath;
  };

  return { root, sessionsDir, activeProcesses, handlers, logs, writeLegacySession };
}

function lastBuild(logs: PlogEntry[]) {
  return [...logs].reverse().find((entry) => entry.event === 'session_list_build')?.payload;
}

test('会话列表自动懒迁移遗留 JSON 并从 SQLite 元数据表读取（parsedBytes 为 0）', () => {
  const harness = createHarness();
  try {
    harness.writeLegacySession('session-a');
    harness.writeLegacySession('session-b');

    const first = harness.handlers.getSessionListSnapshot({ forceRefresh: true });
    assert.equal(first.length, 2);
    // 遗留 JSON 应被安全归档到 _migrated-json/，不再留在根目录重复解析。
    assert.equal(fs.existsSync(path.join(harness.sessionsDir, 'session-a.json')), false);
    assert.equal(fs.existsSync(path.join(harness.sessionsDir, '_migrated-json', 'session-a.json')), true);

    const second = harness.handlers.getSessionListSnapshot({ forceRefresh: true });
    assert.equal(second.length, 2);
    const secondBuild = lastBuild(harness.logs);
    assert.equal(secondBuild.storage, 'sqlite');
    assert.equal(secondBuild.parsedBytes, 0);
    assert.deepEqual(
      second.map((session: any) => session.id).sort(),
      ['session-a', 'session-b'],
    );
  } finally {
    harness.handlers.sessionStore.close();
    fs.rmSync(harness.root, { recursive: true, force: true });
  }
});

test('本进程保存会话后列表立即反映最新标题，不依赖文件 mtime/size', () => {
  const harness = createHarness();
  try {
    harness.writeLegacySession('session-a', { title: 'size-AAA' });
    harness.handlers.getSessionListSnapshot({ forceRefresh: true });

    const session = harness.handlers.loadSession('session-a');
    assert.ok(session);
    session.title = 'size-BBB';
    harness.handlers.saveSession(session);

    const sessions = harness.handlers.getSessionListSnapshot({ forceRefresh: true });
    assert.equal(sessions[0].title, 'size-BBB');
  } finally {
    harness.handlers.sessionStore.close();
    fs.rmSync(harness.root, { recursive: true, force: true });
  }
});

test('运行态 isRunning 取实时进程表，不固化在 SQLite 元数据中', () => {
  const harness = createHarness();
  try {
    harness.writeLegacySession('session-a');
    harness.handlers.getSessionListSnapshot({ forceRefresh: true });

    harness.activeProcesses.set('session-a', { sessionId: 'session-a' });
    const sessions = harness.handlers.getSessionListSnapshot({ forceRefresh: true });
    const session = sessions.find((item: any) => item.id === 'session-a');
    assert.equal(session?.isRunning, true);

    harness.activeProcesses.delete('session-a');
    const afterStop = harness.handlers.getSessionListSnapshot({ forceRefresh: true });
    assert.equal(afterStop.find((item: any) => item.id === 'session-a')?.isRunning, false);
  } finally {
    harness.handlers.sessionStore.close();
    fs.rmSync(harness.root, { recursive: true, force: true });
  }
});

test('删除会话后列表立即清理对应条目', () => {
  const harness = createHarness();
  try {
    harness.writeLegacySession('session-a');
    harness.writeLegacySession('session-b');
    harness.handlers.getSessionListSnapshot({ forceRefresh: true });

    harness.handlers.handleDeleteSession({}, 'session-b');
    const sessions = harness.handlers.getSessionListSnapshot({ forceRefresh: true });

    assert.deepEqual(sessions.map((item: any) => item.id), ['session-a']);
    assert.equal(lastBuild(harness.logs).fileCount, 1);
  } finally {
    harness.handlers.sessionStore.close();
    fs.rmSync(harness.root, { recursive: true, force: true });
  }
});
