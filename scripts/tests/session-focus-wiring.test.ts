import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// server.ts 会在 import 时启动服务，不能直接 import；用静态装配契约防止 handler 漏注入。
test('server 装配层必须分别注入会话加载、聚焦与阅读回执处理器', () => {
  const source = fs.readFileSync(new URL('../../server.ts', import.meta.url), 'utf8');
  // 只检查装配边界，新增命令和调整参数顺序不会破坏测试。
  const exports = source.match(/const\s*\{([^{}]+)\}\s*=\s*sessionApi;/)?.[1] ?? '';
  const dispatch = source.match(/setupWsDispatch\(\{([\s\S]*?)\n\}\);/)?.[1] ?? '';
  for (const name of ['handleLoadSession', 'handleFocusSession', 'handleSessionRead']) {
    const field = new RegExp(`^\\s*${name},`, 'm');
    assert.match(exports, field);
    assert.match(dispatch, field);
  }
});
