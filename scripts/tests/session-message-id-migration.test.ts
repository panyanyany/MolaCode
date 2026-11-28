import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { migrateSessionMessageIds } from '../../scripts/migrate-session-message-ids';

function createSessionsDir() {
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'message-id-migration-'));
  return sessionsDir;
}

function readSession(sessionsDir: string, id: string) {
  return JSON.parse(fs.readFileSync(path.join(sessionsDir, `${id}.json`), 'utf8'));
}

test('迁移只为缺失 messageId 的历史消息生成稳定 ID', () => {
  const sessionsDir = createSessionsDir();
  fs.writeFileSync(path.join(sessionsDir, 'session-a.json'), JSON.stringify({
    id: 'session-a',
    messages: [
      { role: 'user', content: 'old user' },
      { role: 'assistant', messageId: 'existing-assistant', content: 'existing' },
    ],
  }));
  fs.writeFileSync(path.join(sessionsDir, 'session-b.json'), JSON.stringify({
    id: 'session-b',
    messages: [{ role: 'system', content: 'old system' }],
  }));

  const result = migrateSessionMessageIds({ sessionsDir });
  const first = readSession(sessionsDir, 'session-a');
  const second = readSession(sessionsDir, 'session-b');

  assert.match(first.messages[0].messageId, /^[0-9a-f-]{36}$/);
  assert.equal(first.messages[1].messageId, 'existing-assistant');
  assert.match(second.messages[0].messageId, /^[0-9a-f-]{36}$/);
  assert.equal(result.changedMessageCount, 2);
  assert.equal(result.changedFileCount, 2);
  assert.equal(result.marker.version, 1);
});

test('迁移命令幂等，第二次运行不再改写消息', () => {
  const sessionsDir = createSessionsDir();
  fs.writeFileSync(path.join(sessionsDir, 'session-a.json'), JSON.stringify({
    id: 'session-a',
    messages: [{ role: 'user', content: 'old user' }],
  }));

  const first = migrateSessionMessageIds({ sessionsDir });
  const before = fs.readFileSync(path.join(sessionsDir, 'session-a.json'), 'utf8');
  const second = migrateSessionMessageIds({ sessionsDir });
  const after = fs.readFileSync(path.join(sessionsDir, 'session-a.json'), 'utf8');

  assert.equal(first.changedMessageCount, 1);
  assert.equal(second.changedMessageCount, 0);
  assert.equal(second.changedFileCount, 0);
  assert.equal(after, before);
});

test('损坏 JSON 输出文件和堆栈并终止迁移', () => {
  const sessionsDir = createSessionsDir();
  const badFile = path.join(sessionsDir, 'broken.json');
  fs.writeFileSync(badFile, '{broken');

  assert.throws(
    () => migrateSessionMessageIds({ sessionsDir }),
    (error: any) => error?.message?.includes(badFile),
  );
});

test('迁移 marker 移出会话扫描范围并清理旧 JSON marker', () => {
  const sessionsDir = createSessionsDir();
  const legacyMarker = path.join(sessionsDir, '.message-id-migration-v1.json');
  fs.writeFileSync(legacyMarker, JSON.stringify({
    version: 1,
    completedAt: '2026-09-14T00:00:00.000Z',
    fileCount: 1,
    changedFileCount: 1,
    changedMessageCount: 1,
    // 模拟生产中被 normalizeSession 污染的字段。
    projectId: 'polluted-project',
    messages: [],
  }));

  const result = migrateSessionMessageIds({ sessionsDir });
  const markerPath = path.join(sessionsDir, '.message-id-migration-v1.marker');

  assert.equal(fs.existsSync(legacyMarker), false);
  assert.equal(fs.existsSync(markerPath), true);
  const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  assert.equal(marker.projectId, undefined);
  assert.equal(marker.messages, undefined);
  assert.equal(result.marker.previous.changedMessageCount, 1);
});
