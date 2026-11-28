import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// server.ts 会在 import 时启动服务，不能直接 import；用静态装配契约防止 handler 漏注入。
test('server 装配层必须注入 focus_session 处理器', () => {
  const source = fs.readFileSync(new URL('../../server.ts', import.meta.url), 'utf8');
  assert.match(source, /handleFocusSession,\s*\n\s*handleLoadSession/);
  assert.match(source, /handleGitCommand,\s*\n\s*handleFocusSession,/);
});
