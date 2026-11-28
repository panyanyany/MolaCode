import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupSessions } from '../../srv/sessions';

type PlogEntry = { level: string; event: string; payload: any };

// 最小会话服务：只为验证会话列表重建是否按 mtime 复用解析结果。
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

  const writeSession = (id: string, extra: Record<string, unknown> = {}) => {
    const filePath = path.join(sessionsDir, `${id}.json`);
    fs.writeFileSync(filePath, JSON.stringify({
      id,
      title: `标题-${id}`,
      agent: 'claude',
      updated: '2026-01-02T03:04:05.000Z',
      // 消息体故意放大：列表只需要元数据，不能因为消息多就重复解析。
      messages: Array.from({ length: 20 }, (_, index) => ({
        role: 'assistant',
        content: `消息 ${index} ${'x'.repeat(2000)}`,
      })),
      ...extra,
    }, null, 2));
    return filePath;
  };

  return { root, sessionsDir, activeProcesses, handlers, logs, writeSession };
}

function lastBuild(logs: PlogEntry[]) {
  return [...logs].reverse().find((entry) => entry.event === 'session_list_build')?.payload;
}

test('会话列表第二次重建复用未变化文件的解析结果', () => {
  const harness = createHarness();
  try {
    harness.writeSession('session-a');
    harness.writeSession('session-b');

    const first = harness.handlers.getSessionListSnapshot({ forceRefresh: true });
    assert.equal(first.length, 2);
    const firstBuild = lastBuild(harness.logs);
    assert.equal(firstBuild.parsedCount, 2);
    assert.equal(firstBuild.reusedCount, 0);

    const second = harness.handlers.getSessionListSnapshot({ forceRefresh: true });
    assert.equal(second.length, 2);
    const secondBuild = lastBuild(harness.logs);
    // 核心断言：没有文件变化时不允许再解析一次消息体。
    assert.equal(secondBuild.parsedCount, 0);
    assert.equal(secondBuild.reusedCount, 2);
    assert.deepEqual(
      second.map((session: any) => session.id).sort(),
      ['session-a', 'session-b'],
    );
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
  }
});

test('文件变化后只重新解析被改动的会话', () => {
  const harness = createHarness();
  try {
    harness.writeSession('session-a');
    harness.writeSession('session-b');
    harness.handlers.getSessionListSnapshot({ forceRefresh: true });

    // 推进 mtime，避免同毫秒写入被判成“未变化”。
    const changedPath = path.join(harness.sessionsDir, 'session-a.json');
    const future = new Date(Date.now() + 5000);
    fs.writeFileSync(changedPath, fs.readFileSync(changedPath, 'utf8'));
    fs.utimesSync(changedPath, future, future);

    harness.handlers.getSessionListSnapshot({ forceRefresh: true });
    const build = lastBuild(harness.logs);
    assert.equal(build.parsedCount, 1);
    assert.equal(build.reusedCount, 1);
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
  }
});

test('本进程保存会话后即使 mtime 和 size 都不变也精确失效列表条目', () => {
  const harness = createHarness();
  try {
    const filePath = harness.writeSession('session-a', { title: 'size-AAA' });
    harness.handlers.getSessionListSnapshot({ forceRefresh: true });

    // 两个 title 的 UTF-8 字节长度相同，明确模拟 mtime+size 判据不变的写入。
    const before = fs.statSync(filePath);
    const content = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    content.title = 'size-BBB';
    fs.writeFileSync(filePath, JSON.stringify(content, null, 2));
    // 用毫秒小数回设，避免 Date 对象在文件系统亚毫秒精度上产生舍入差。
    fs.utimesSync(filePath, before.atimeMs / 1000, before.mtimeMs / 1000);
    const afterExternalWrite = fs.statSync(filePath);
    assert.equal(afterExternalWrite.size, before.size);
    // 不同平台回存亚毫秒时间可能出现浮点尾差；按整毫秒断言已足够模拟缓存判据不变。
    assert.equal(Math.round(afterExternalWrite.mtimeMs), Math.round(before.mtimeMs));

    harness.handlers.saveSession(content);
    const build = lastBuild(harness.logs);
    assert.equal(build.parsedCount, 1);
    const sessions = harness.handlers.getSessionListSnapshot({ forceRefresh: true });
    assert.equal(sessions[0].title, 'size-BBB');
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
  }
});

test('运行态 isRunning 取实时进程表，不跟着文件缓存复用', () => {
  const harness = createHarness();
  try {
    harness.writeSession('session-a');
    harness.handlers.getSessionListSnapshot({ forceRefresh: true });

    harness.activeProcesses.set('session-a', { sessionId: 'session-a' });
    const sessions = harness.handlers.getSessionListSnapshot({ forceRefresh: true });
    const session = sessions.find((item: any) => item.id === 'session-a');

    assert.equal(session.isRunning, true);
    assert.equal(lastBuild(harness.logs).reusedCount, 1);
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
  }
});

test('会话文件被删除后列表与缓存一起清理', () => {
  const harness = createHarness();
  try {
    harness.writeSession('session-a');
    harness.writeSession('session-b');
    harness.handlers.getSessionListSnapshot({ forceRefresh: true });

    fs.rmSync(path.join(harness.sessionsDir, 'session-b.json'));
    const sessions = harness.handlers.getSessionListSnapshot({ forceRefresh: true });

    assert.deepEqual(sessions.map((item: any) => item.id), ['session-a']);
    const build = lastBuild(harness.logs);
    assert.equal(build.fileCount, 1);
    assert.equal(build.reusedCount, 1);
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
  }
});
