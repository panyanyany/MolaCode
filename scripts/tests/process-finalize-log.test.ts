import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { getSessionReadState } from '../../srv/session-read-state';

// 执行实际收尾广播代码，覆盖无客户端的启动恢复和正常任务完成场景。
test('任务收尾广播日志使用实际去重计数，不引用未定义变量', () => {
  const source = readFileSync(new URL('../../srv/process-finalizer.ts', import.meta.url), 'utf8');
  const start = source.indexOf('    const listBuildStartedAt = Date.now();');
  const end = source.indexOf('    if (shouldSendTaskCompletionNotification', start);
  assert.ok(start >= 0 && end > start);
  for (const count of [0, 2]) {
    const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
    runInNewContext(source.slice(start, end), {
      sessionId: 'session-a',
      session: { notificationVersion: 5, readVersion: 4 },
      getSessionReadState,
      entry: {},
      getSessionListSnapshot: () => [],
      collectLiveSessionViewers: () => [],
      getAuthenticatedClients: () => [],
      sendSessionList: () => {},
      broadcastPrebuiltSessionList: () => ({ uniqueClientCount: count }),
      plog: (_level: string, event: string, data: Record<string, unknown>) => logs.push({ event, data }),
    });
    assert.deepEqual(logs.map(({ event }) => event), ['session_list_broadcast', 'unread_debug_finalize_broadcast']);
    assert.ok(logs.every(({ data }) => data.refreshedClientCount === count));
    assert.equal(logs[1].data.notificationVersion, 5);
    assert.equal(logs[1].data.readVersion, 4);
    assert.equal(logs[1].data.hasUnread, true);
  }
});
