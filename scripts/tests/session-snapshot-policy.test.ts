import assert from 'node:assert/strict';
import test from 'node:test';

import { shouldPreserveStreamingSnapshot } from '../../src/session/session-snapshot-policy';

test('完成快照明确 isRunning=false 时清理正在回复状态', () => {
  assert.equal(shouldPreserveStreamingSnapshot({
    isCurrentSession: true,
    isGenerating: true,
    currentSessionRunning: true,
    snapshotIsRunning: false,
  }), false);
});

test('运行中快照继续保留前端流式气泡', () => {
  assert.equal(shouldPreserveStreamingSnapshot({
    isCurrentSession: true,
    isGenerating: true,
    currentSessionRunning: true,
    snapshotIsRunning: true,
  }), true);
});

// 回归：打开「别的设备起的运行中会话」时，本端并没有本地流式气泡
// （isGenerating=false，只有共享的 currentSessionRunning=true）。此时必须不保留，
// 否则会跳过权威快照重渲染 → 新 user 消息不显示、新回复被 adopt 合并进旧 assistant 气泡。
test('本端未在本地生成时，不因共享的运行中标志而保留快照', () => {
  assert.equal(shouldPreserveStreamingSnapshot({
    isCurrentSession: true,
    isGenerating: false,
    currentSessionRunning: true,
    snapshotIsRunning: true,
  }), false);

  assert.equal(shouldPreserveStreamingSnapshot({
    isCurrentSession: true,
    isGenerating: false,
    currentSessionRunning: false,
    snapshotIsRunning: true,
  }), false);
});
