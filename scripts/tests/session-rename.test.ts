import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupSessions } from '../../srv/sessions';

function createSessionHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-session-rename-'));
  const sessionsDir = path.join(root, 'sessions');
  const attachmentsDir = path.join(root, 'attachments');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const sentMessages: any[] = [];
  const projects = [{ id: 'project-1', name: 'Project 1', path: '/tmp/project-1' }];
  const promotedProjectIds: string[] = [];
  const sessionListCache = { sessions: [], expiresAt: 0 };
  const handlers = setupSessions({
    attachmentsDir,
    sessionsDir,
    activeProcesses: new Map(),
    sessionListCache,
    wsSessionMap: new Map(),
    loadProjectsConfig: () => ({ projects }),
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
    wsSend: (_ws: unknown, message: unknown) => sentMessages.push(message),
    promoteProjectToFront: (projectId: string) => {
      promotedProjectIds.push(projectId);
      return true;
    },
  });

  return { root, sessionsDir, sentMessages, handlers, promotedProjectIds };
}

test('重命名会话只修改标题，不刷新 updated 时间', () => {
  const { root, sessionsDir, handlers } = createSessionHarness();
  try {
    const sessionPath = path.join(sessionsDir, 'session-1.json');
    const originalUpdated = '2026-01-02T03:04:05.000Z';
    fs.writeFileSync(sessionPath, JSON.stringify({
      id: 'session-1',
      title: '旧标题',
      agent: 'claude',
      updated: originalUpdated,
      messages: [],
    }, null, 2));

    handlers.handleRenameSession({}, 'session-1', '新标题');

    const renamed = handlers.loadSession('session-1');
    assert.equal(renamed?.title, '新标题');
    assert.equal(renamed?.updated, originalUpdated);
  } finally {
    handlers.sessionStore.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('从已保存项目新建会话时会自动提升项目排序', () => {
  const { root, handlers, promotedProjectIds } = createSessionHarness();
  try {
    handlers.handleNewSession({}, { projectId: 'project-1', agent: 'claude' });
    assert.deepEqual(promotedProjectIds, ['project-1']);
    assert.equal(handlers.getSessionListSnapshot({ forceRefresh: true }).length, 1);
  } finally {
    handlers.sessionStore.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** 输入修复不能依靠删除空格解决；保存与重命名响应必须逐字保留名称内部空格。 */
test('重命名会话落盘和响应均保留名称内部的连续空格', () => {
  const { root, sessionsDir, sentMessages, handlers } = createSessionHarness();
  try {
    const sessionPath = path.join(sessionsDir, 'rename-spaces.json');
    fs.writeFileSync(sessionPath, JSON.stringify({ id: 'rename-spaces', title: '原名称', agent: 'codex', messages: [] }));
    handlers.handleRenameSession({}, 'rename-spaces', '中文 会话  Alpha B');
    assert.equal(handlers.loadSession('rename-spaces')?.title, '中文 会话  Alpha B');
    assert.equal(sentMessages.find(message => message.type === 'session_renamed')?.title, '中文 会话  Alpha B');
  } finally {
    handlers.sessionStore.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
