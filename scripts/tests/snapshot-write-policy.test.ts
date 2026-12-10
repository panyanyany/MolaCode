import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveSnapshotWritePolicy } from '../../src/session/snapshot-write-policy';
import { shouldPreserveCachedMessages, shouldReplaceHistoryWindow } from '../../src/session/history-window-policy';

test('authoritative 快照要求整体替换且可认领完整', () => {
  const policy = resolveSnapshotWritePolicy({ authoritative: true, messages: [{}, {}] });
  assert.equal(policy.authority, 'authoritative');
  assert.equal(policy.replaceMessages, true);
  assert.equal(policy.lossyContent, false);
  assert.equal(policy.completeCandidate, true);
});

test('replaceMessages 与 authoritative 等价', () => {
  const policy = resolveSnapshotWritePolicy({ replaceMessages: true });
  assert.equal(policy.authority, 'authoritative');
  assert.equal(policy.replaceMessages, true);
});

test('preview 投影是 lossy，禁止认领完整', () => {
  const policy = resolveSnapshotWritePolicy({ projection: 'preview', messages: [{}, {}] });
  assert.equal(policy.authority, 'lossy');
  assert.equal(policy.lossyContent, true);
  assert.equal(policy.completeCandidate, false);
  assert.equal(policy.replaceMessages, false);
});

test('turn_start_tail 与 turn_terminal_tail 都是窗口投影，正文不裁剪且可认领完整', () => {
  for (const projection of ['turn_start_tail', 'turn_terminal_tail'] as const) {
    const policy = resolveSnapshotWritePolicy({ projection, historyPending: true });
    assert.equal(policy.authority, 'window');
    assert.equal(policy.lossyContent, false);
    assert.equal(policy.completeCandidate, true);
  }
});

test('普通快照与未知 projection 都归为 plain', () => {
  assert.equal(resolveSnapshotWritePolicy({ messages: [] }).authority, 'plain');
  assert.equal(resolveSnapshotWritePolicy({ projection: 'unknown', messages: [] }).authority, 'plain');
  assert.equal(resolveSnapshotWritePolicy(null).authority, 'plain');
});

test('authoritative 优先于 preview：显式替换语义压过低载荷投影', () => {
  const policy = resolveSnapshotWritePolicy({ projection: 'preview', authoritative: true });
  assert.equal(policy.authority, 'authoritative');
  assert.equal(policy.replaceMessages, true);
  assert.equal(policy.lossyContent, true);
});

test('shouldReplaceHistoryWindow 委托给策略的 replaceMessages', () => {
  assert.equal(shouldReplaceHistoryWindow({ authoritative: true }), true);
  assert.equal(shouldReplaceHistoryWindow({ replaceMessages: true }), true);
  assert.equal(shouldReplaceHistoryWindow({ projection: 'preview' }), false);
  assert.equal(shouldReplaceHistoryWindow({}), false);
});

test('preview 投影条数与缓存相同时也必须保留缓存正文', () => {
  const previous = {
    sessionId: 's1',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'A'.repeat(867) },
    ],
    historyBuffered: 2,
    historyTotal: 2,
  };
  // 小会话预览：条数相同，正文被截断，旧逻辑会误判为可替换。
  const incoming = {
    sessionId: 's1',
    projection: 'preview',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: `${'A'.repeat(800)}…` },
    ],
    historyBuffered: 2,
    historyTotal: 2,
  };
  assert.equal(shouldPreserveCachedMessages(previous, incoming), true);
  // 对照：普通投影条数相同才允许替换。
  assert.equal(shouldPreserveCachedMessages(previous, { ...incoming, projection: undefined }), false);
});
