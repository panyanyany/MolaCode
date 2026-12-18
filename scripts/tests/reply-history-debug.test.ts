import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeRebuildRequestedPayload, summarizeRuntimeArgs } from '../../srv/reply-history-debug';

test('重建诊断只保留锚点、计数和启动方式，不泄露历史正文或附件路径', () => {
  const retryInput = { role: 'user', clientMessageId: 'anchor', content: '私有文本', attachments: [{ path: '/private/file.xlsx' }] };
  const messages = [retryInput];
  const summary = summarizeRebuildRequestedPayload({
    sessionId: 'test', agent: 'codex', rebuildAnchor: { clientMessageId: 'anchor' },
    sourceHistory: messages, anchoredHistory: messages, modelHistory: messages, retryInput,
  });
  const args = summarizeRuntimeArgs(['--resume', '-', '私有文本', '/private/file.xlsx']);
  assert.deepEqual(summary.retryInput, { clientMessageId: 'anchor', timestamp: null, contentLength: 4, attachmentCount: 1 });
  assert.deepEqual(args, { count: 4, hasResumeFlag: true, hasStdinMarker: true });
  assert.doesNotMatch(JSON.stringify({ summary, args }), /私有文本|private/);
});
