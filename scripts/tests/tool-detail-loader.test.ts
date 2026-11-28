import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';

/** 只替换 HTTP 外部输入；详情身份与错误处理均走生产 loader。 */
test('详情失败保留 HTTP 状态、业务码和解析失败原因，不把版本变化当网络重试', async () => {
  const harness = await createFrontendTrafficHarness();
  const { connectionState } = harness;
  const { loadToolDetail } = await import('../../src/ui/chat/tool-detail-loader');
  const { ToolDetailRequestError, toolDetailRecovery } = await import('../../src/ui/chat/tool-detail-errors');
  const previousFetch = globalThis.fetch, previousToken = connectionState.authToken;
  connectionState.authToken = 'synthetic-token';
  const tool = { id: 'synthetic-tool', detailRef: { sessionId: 'synthetic-session', messageId: 'synthetic-message', revision: 'a'.repeat(64) } };
  try {
    for (const [status, code] of [[401, 'unauthorized'], [404, 'tool_not_found'], [409, 'tool_changed'], [500, 'tool_details_internal_error']] as const) {
      globalThis.fetch = async () => Response.json({ ok: false, code }, { status });
      await assert.rejects(loadToolDetail(tool), (error: Error & { status?: number; code?: string }) => {
        assert.equal(error.status, status); assert.equal(error.code, code); assert.ok(error.stack); return true;
      });
    }
    globalThis.fetch = async () => new Response('<html>synthetic gateway failure</html>', { status: 502 });
    await assert.rejects(loadToolDetail(tool), (error: Error & { status?: number; cause?: unknown }) => {
      assert.equal(error.status, 502); assert.ok(error.cause instanceof SyntaxError); return true;
    });
    for (const [status, action] of [[401, 'authenticate'], [404, 'none'], [409, 'refresh'], [400, 'none'], [500, 'retry'], [408, 'retry'], [429, 'retry']] as const) {
      assert.equal(toolDetailRecovery(new ToolDetailRequestError(status)).action, action);
    }
    const networkError = new TypeError('synthetic connection failed');
    assert.equal(toolDetailRecovery(networkError).action, 'retry');
    globalThis.fetch = async () => { throw networkError; };
    await assert.rejects(loadToolDetail(tool), error => error === networkError);
  } finally { globalThis.fetch = previousFetch; connectionState.authToken = previousToken; await harness.dispose(); }
});
