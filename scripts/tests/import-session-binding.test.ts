import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupImportHandlers } from '../../srv/import-handlers';

// 会话必绑定项目（D6）：无 cwd 的本地会话不允许导入。
function createImportHarness(overrides: Record<string, any> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'import-bind-'));
  const claudeProjectsDir = path.join(root, '.claude', 'projects');
  fs.mkdirSync(claudeProjectsDir, { recursive: true });
  const saved: any[] = [];
  const sent: any[] = [];
  const api = setupImportHandlers({
    claudeProjectsDir,
    codexSessionsDir: path.join(root, '.codex', 'sessions'),
    sessionsDir: path.join(root, 'sessions'),
    codexRollouts: { getImportedCodexThreadIds: () => new Set(), getCodexRolloutFiles: () => [], parseCodexRolloutFile: () => null },
    loadSession: () => null,
    saveSession: (session: any) => saved.push(session),
    sessionModelLabel: () => '',
    getSessionAgent: () => 'claude',
    buildSessionRuntimeMeta: () => ({}),
    sendSessionList: () => {},
    wsSessionMap: new Map(),
    wsSend: (_ws: any, message: any) => sent.push(message),
    ensureProjectForPath: (rawPath: unknown) => ({ project: { id: `proj:${rawPath}` } }),
    ...overrides,
  });
  return { root, claudeProjectsDir, saved, sent, api };
}

function writeClaudeSession(claudeProjectsDir: string, projectDir: string, sessionId: string, firstUserEntry: Record<string, unknown>) {
  const dir = path.join(claudeProjectsDir, projectDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), `${JSON.stringify(firstUserEntry)}\n`);
}

test('无 cwd 的 Claude 会话导入被拒绝且不落库', () => {
  const h = createImportHarness();
  writeClaudeSession(h.claudeProjectsDir, '-no-cwd', 'sess-nocwd', {
    type: 'user',
    message: { content: 'hello' },
  });

  h.api.handleImportNativeSession({ readyState: 1 }, { sessionId: 'sess-nocwd', projectDir: '-no-cwd' });

  assert.equal(h.saved.length, 0, '无 cwd 不应保存会话');
  assert.ok(h.sent.some((m) => m.type === 'error'), '应返回错误提示');
});

test('带 cwd 的 Claude 会话导入后绑定项目', () => {
  const h = createImportHarness();
  writeClaudeSession(h.claudeProjectsDir, '-with-cwd', 'sess-cwd', {
    type: 'user',
    cwd: '/data/with-cwd',
    message: { content: 'hello' },
  });

  h.api.handleImportNativeSession({ readyState: 1 }, { sessionId: 'sess-cwd', projectDir: '-with-cwd' });

  assert.equal(h.saved.length, 1);
  assert.equal(h.saved[0].cwd, '/data/with-cwd');
  assert.equal(h.saved[0].projectId, 'proj:/data/with-cwd');
});


for (const agent of ['claude', 'codex']) test(`清理互斥按 Webcoding ID 拦截 ${agent} 原生重新导入`, () => {
  const existing = { id: 'web-id', agent, claudeSessionId: agent === 'claude' ? 'native-id' : null,
    codexThreadId: agent === 'codex' ? 'native-id' : null };
  const seen: string[] = [];
  const h = createImportHarness({ loadSession: () => existing,
    isSessionClearing: (id: string) => { seen.push(id); return id === 'web-id'; },
    codexRollouts: { getCodexRolloutFiles: () => ['rollout'],
      parseCodexRolloutFile: () => ({ meta: { threadId: 'native-id', cwd: '/project' }, messages: [] }) },
  });
  try {
    fs.mkdirSync(path.join(h.root, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(h.root, 'sessions', 'web-id.json'), '{}');
    writeClaudeSession(h.claudeProjectsDir, 'project', 'native-id', { type: 'user', cwd: '/project', message: { content: 'old' } });
    if (agent === 'claude') h.api.handleImportNativeSession({}, { sessionId: 'native-id', projectDir: 'project' });
    else h.api.handleImportCodexSession({}, { threadId: 'native-id' });
    assert.deepEqual(seen, ['web-id']); assert.equal(h.saved.length, 0);
    assert.ok(h.sent.some(message => message.sessionId === 'web-id' && /正在清理/.test(message.message)));
  } finally { fs.rmSync(h.root, { recursive: true, force: true }); }
});
