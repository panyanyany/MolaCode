import assert from 'node:assert/strict';
import test from 'node:test';
import { getConnectionDebugGroup, createDebugEntry, formatSessionDebugCopy, getDebugCopyInputDelay } from '../../src/ui/session-debug-model';

test('连接效率隐藏滚动和重复应用细节，保留传输边界与异常', () => {
  for (const event of ['scroll-landing:check', 'history-banner:sync', 'load:apply-snapshot:rendered',
    'running-projection:apply', 'ws:session-list', 'ws:session-info:cache-after-apply', 'session-sync-hint:completed']) {
    assert.equal(getConnectionDebugGroup(event), 'render-performance', event);
  }
  for (const event of ['http-session-snapshot:timeout',
    'http-session-snapshot:fallback-ws', 'ws:force-reconnect', 'session-load-e2e', 'history:request-sent',
    'history:response-received', 'history-banner:request-timeout', 'history-window:mismatch',
    'session-sync-hint:dom-missing', 'session-sync:shown', 'page:hidden', 'page:freeze', 'page:resume', 'page:visible', 'session-sync:hidden',
    'session-load:phase', 'session-cache:focus-complete']) {
    assert.equal(getConnectionDebugGroup(event), 'connection-efficiency', event);
  }
});

test('复制本组和时间筛选日志共用尾部当前会话身份，空日志不伪造正文', () => {
  const entries = [createDebugEntry('connection-efficiency', 'load', { sessionId: 'old-session' })];
  assert.ok(formatSessionDebugCopy(entries, 'current-session').endsWith('\n\n当前会话 ID: current-session'));
  assert.ok(formatSessionDebugCopy(entries, null).endsWith('当前会话 ID: 无'));
  assert.equal(formatSessionDebugCopy([], 'current-session'), '');
  for (const event of ['http-session-snapshot:focus-ack', 'session-previews:queue', 'session-previews:http-received',
    'http-session-snapshot:response-headers', 'ws:session-info:finish-nonactive']) {
    assert.equal(getConnectionDebugGroup(event), 'render-performance');
  }
  for (const event of ['http-session-snapshot:reused', 'http-session-snapshot:cancelled', 'http-session-snapshot:timeout', 'session-previews:complete']) {
    assert.equal(getConnectionDebugGroup(event), 'connection-efficiency');
  }
});

test('复制诊断只比较当前浏览器单调时间，保留有效的点击排队延迟', () => {
  assert.equal(getDebugCopyInputDelay(20, 1020.2), 1000);
  assert.equal(getDebugCopyInputDelay(20, 20), 0);
  assert.equal(getDebugCopyInputDelay(0, 1020), null);
  assert.equal(getDebugCopyInputDelay(1795354532502, 1020), null);
});
