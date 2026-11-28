import assert from 'node:assert/strict';
import test from 'node:test';

import { setupProcessRunner } from '../../srv/process-runner';

test('进程运行器必须注入会话事件存储，避免消息广播退化为校正提示', () => {
  assert.throws(
    () => setupProcessRunner({}),
    /setupProcessRunner requires sessionEventStore\.appendAndCommit/,
  );
});

test('进程运行器接受带 append 的会话事件存储', () => {
  assert.doesNotThrow(() => setupProcessRunner({ sessionEventStore: { appendAndCommit() {} } }));
});
