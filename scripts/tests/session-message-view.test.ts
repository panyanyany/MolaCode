import assert from 'node:assert/strict';
import test from 'node:test';

import { appendRunningAssistantWithoutDuplicate } from '../../srv/session-message-view';

test('运行 assistant 已存在于历史时替换而不是重复追加', () => {
  const history = [{
    role: 'assistant',
    content: '旧内容',
    timestamp: '2026-09-02T08:31:32.302Z',
  }];
  const running = {
    role: 'assistant',
    content: '最新内容',
    timestamp: '2026-09-02T08:31:32.302Z',
  };

  assert.deepEqual(appendRunningAssistantWithoutDuplicate(history, running), [running]);
});

test('运行 assistant 不匹配历史时追加新消息', () => {
  const history = [{ role: 'assistant', content: 'A', timestamp: '2026-09-02T08:00:00.000Z' }];
  const running = { role: 'assistant', content: 'C', timestamp: '2026-09-02T08:01:00.000Z' };

  assert.deepEqual(appendRunningAssistantWithoutDuplicate(history, running), [...history, running]);
});
