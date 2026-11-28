import assert from 'node:assert/strict';
import test from 'node:test';

import { buildHistoryBannerSnapshot } from '../../src/ui/history-banner';

test('history banner loading snapshot includes progress copy', () => {
  const snapshot = buildHistoryBannerSnapshot('loading', 24, 50);
  assert.equal(snapshot.message, '正在加载更早消息… 已加载 24 / 50 条');
  assert.equal(snapshot.retryVisible, false);
});

test('history banner error snapshot exposes retry affordance', () => {
  const snapshot = buildHistoryBannerSnapshot('error', 24, 50);
  assert.equal(snapshot.message, '加载更早消息失败 · 已加载 24 / 50 条');
  assert.equal(snapshot.retryLabel, '点击重试');
  assert.equal(snapshot.retryVisible, true);
});

test('history banner progress snapshot shows intermediate progress copy', () => {
  const snapshot = buildHistoryBannerSnapshot('progress', 36, 50);
  assert.equal(snapshot.message, '已加载更多历史 · 36 / 50 条');
  assert.equal(snapshot.retryVisible, false);
});

test('history banner complete snapshot uses loaded progress', () => {
  const snapshot = buildHistoryBannerSnapshot('complete', 99, 99);
  assert.equal(snapshot.message, '已加载全部历史 · 99 / 99 条');
});
