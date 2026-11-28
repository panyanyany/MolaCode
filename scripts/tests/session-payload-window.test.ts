import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupSessions } from '../../srv/sessions';

function createSessionFile(root: string, messageCount: number): string {
  const sessionsDir = path.join(root, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const id = 'payload-window-session';
  const messages = Array.from({ length: messageCount }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `message-${index}`,
  }));
  fs.writeFileSync(path.join(sessionsDir, `${id}.json`), JSON.stringify({
    id,
    messages,
  }));
  return id;
}

test('权威加载和 preload 返回真实总数与尾部窗口', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-payload-window-'));
  try {
    const sessionsDir = path.join(root, 'sessions');
    fs.mkdirSync(path.join(root, 'attachments'), { recursive: true });
    const sessionId = createSessionFile(root, 15);
    const sent: any[] = [];
    const sessions = setupSessions({
      attachmentsDir: path.join(root, 'attachments'),
      sessionsDir,
      activeProcesses: new Map(),
      sessionListCache: { sessions: [], expiresAt: 0 },
      wsSessionMap: new Map(),
      loadProjectsConfig: () => ({ projects: [] }),
      sessionListCacheTtlMs: 1000,
      initialHistoryCount: 12,
      preloadPreviewMessageCount: 3,
      historyChunkSize: 24,
      historyChunkBufferLimit: 1024,
      historyChunkRetryMs: 1,
      normalizeAgent: (agent: unknown) => String(agent || 'codex'),
      normalizeProjectPathKey: (value: unknown) => String(value || ''),
      writeJsonAtomic: (file: string, data: unknown) => fs.writeFileSync(file, JSON.stringify(data)),
      wsSend: (_ws: unknown, message: any) => sent.push(message),
      sendConnectionDebug: (_ws: unknown, event: string, payload: unknown) => sent.push({
        type: 'session_debug',
        payload: { event, ...payload },
      }),
      promoteProjectToFront: () => {},
    });
    const ws = { readyState: 1 };

    sessions.handleLoadSession(ws, sessionId, {});
    const info = sent.filter((message) => message.type === 'session_info').at(-1);
    assert.equal(info.historyTotal, 15);
    assert.equal(info.historyBuffered, 12);
    assert.equal(info.messages.length, 12);
    assert.equal(info.messages.at(-1).content, 'message-14');

    const loadDebug = sent.filter((message) => message.type === 'session_debug').at(-1);
    assert.deepEqual(loadDebug.payload.returnedRange, { start: 3, end: 15 });

    sent.length = 0;
    sessions.handlePreloadSession(ws, sessionId, {});
    const preview = sent.find((message) => message.type === 'session_info');
    assert.equal(preview.preloadOnly, true);
    assert.equal(preview.historyTotal, 15);
    assert.equal(preview.messages.length, 3);
    assert.equal(preview.messages.at(-1).content, 'message-14');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
