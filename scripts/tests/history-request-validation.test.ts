import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { setupSessions } from '../../srv/sessions';

test('非法 loadedCount 直接返回协议错误，不读取会话文件', () => {
  const errors: Array<Record<string, unknown>> = [];
  let loadSessionCalls = 0;
  const handlers = setupSessions({
    sessionsDir: mkdtempSync(join(tmpdir(), 'webcoding-history-test-')),
    promoteProjectToFront: () => undefined,
    wsSend: (_ws: unknown, payload: Record<string, unknown>) => errors.push(payload),
    loadSession: () => {
      loadSessionCalls += 1;
      return { messages: [] };
    },
  });

  for (const loadedCount of [-1, 1.5, Number.NaN, '12']) {
    handlers.handleRequestSessionHistory({}, 'session-1', loadedCount, 1, {});
  }

  assert.equal(errors.length, 4);
  assert.ok(errors.every((payload) => payload.type === 'error'));
  assert.equal(loadSessionCalls, 0);
});
