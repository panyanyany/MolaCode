import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createMessageRenderFingerprint,
  isEquivalentSnapshotRender,
} from '../../src/ui/chat/render-performance-policy';

// 构造判定输入的默认现场：当前会话、DOM 归属一致、指纹一致、非空快照。
function skipContext(overrides: Partial<Parameters<typeof isEquivalentSnapshotRender>[0]> = {}) {
  return {
    isCurrentSession: true,
    sameRenderSession: true,
    sameRenderKey: true,
    messageCount: 288,
    ...overrides,
  };
}

test('同会话同指纹的快照允许跳过重绘，即使分批渲染尚未补齐', () => {
  // 回归：foreground_resync 与 ws session-info 并发落地时，等价快照曾把进行中的
  // 渐进渲染整树作废并重启，日志现场为 288 条消息连续渲染两轮共 57+ 批。
  assert.equal(isEquivalentSnapshotRender(skipContext()), true);
});

test('跨会话、指纹不一致或空快照不允许等价跳过', () => {
  // 跨会话必须走完整渲染，否则欢迎页/新会话内容不会出现。
  assert.equal(isEquivalentSnapshotRender(skipContext({ isCurrentSession: false })), false);
  assert.equal(isEquivalentSnapshotRender(skipContext({ sameRenderSession: false })), false);
  // 指纹不一致说明快照内容有变化，必须重绘。
  assert.equal(isEquivalentSnapshotRender(skipContext({ sameRenderKey: false })), false);
  // 空快照需要走欢迎页与占位逻辑，不能因为“指纹一致”被跳过。
  assert.equal(isEquivalentSnapshotRender(skipContext({ messageCount: 0 })), false);
});

test('消息内容变化会改变指纹，流式追加后的快照不会被误判为等价', () => {
  const before = [{ role: 'user', content: '你好', timestamp: 1 }];
  const appended = [{ role: 'user', content: '你好', timestamp: 1 }, { role: 'assistant', content: '…', timestamp: 2 }];
  const edited = [{ role: 'user', content: '你好？', timestamp: 1 }];
  assert.notEqual(createMessageRenderFingerprint(before), createMessageRenderFingerprint(appended));
  assert.notEqual(createMessageRenderFingerprint(before), createMessageRenderFingerprint(edited));
  assert.equal(createMessageRenderFingerprint(before), createMessageRenderFingerprint(before.map((m) => ({ ...m }))));
});
