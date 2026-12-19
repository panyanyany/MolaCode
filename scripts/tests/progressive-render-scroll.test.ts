import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decideMessageRender,
  resolveProgressiveRenderScrollTarget,
} from '../../src/ui/chat/render-performance-policy';
import { ProgressiveScrollFollow } from '../../src/ui/chat/progressive-scroll-follow';

test('布局位移不会改变贴底，用户主动上滚才让出当前位置', () => {
  const intent = new ProgressiveScrollFollow(1, true);
  intent.onScroll(2000, false, 10);
  assert.equal(intent.following, true);
  intent.onUserScroll('up', 'wheel_up', 2000, false, 20);
  intent.onBatchScrollRestore(3200);
  intent.onScroll(3200, true, 30);
  assert.equal(intent.following, false);
  assert.equal(intent.intentSource, 'wheel_up');
});

test('用户下滚回到近底区才能恢复跟随，程序化前置位移和过期输入不算', () => {
  const intent = new ProgressiveScrollFollow(1, false);
  intent.onUserScroll('down', 'wheel_down', 2000, false, 10);
  intent.onBatchScrollRestore(3200);
  intent.onScroll(3200, true, 20);
  assert.equal(intent.following, false);
  intent.onScroll(3290, false, 30);
  intent.onScroll(3390, true, 40);
  assert.equal(intent.following, true);
  assert.equal(intent.intentSource, 'wheel_down');

  intent.onUserScroll('up', 'wheel_up', 3390, true, 50);
  intent.onUserScroll('down', 'wheel_down', 2000, false, 60);
  intent.onScroll(3450, true, 2000);
  assert.equal(intent.following, false);
});

test('明确上滚即使仍在几何近底区也保留离底意图，下滚回底后清除', () => {
  const intent = new ProgressiveScrollFollow(1, true);
  intent.onUserScroll('up', 'wheel_up', 1000, true, 10);
  assert.equal(intent.following, false);
  assert.equal(intent.hasUserScrollIntent(), true);

  intent.onUserScroll('down', 'wheel_down', 1000, true, 20);
  assert.equal(intent.following, true);
  assert.equal(intent.hasUserScrollIntent(), false);
});

// 构造决策输入的默认现场：同一会话、同指纹、已渲染完成，用户停在底部。
function renderContext(overrides: Partial<Parameters<typeof decideMessageRender>[0]> = {}) {
  return {
    sameSession: true,
    sameSnapshotKey: true,
    hasChildren: true,
    renderComplete: true,
    preserveViewport: false,
    autoScrollPinned: true,
    nearBottom: true,
    ...overrides,
  };
}

test('发完消息后的重绘仍然视为跟随最新消息', () => {
  // 回归：新消息和流式占位会先把 DOM 撑高，几何位置已经偏离底部，但用户意图仍是跟随最新消息。
  assert.equal(decideMessageRender(renderContext({ autoScrollPinned: true, nearBottom: false })).followBottom, true);
  // 用户主动上滚后自动贴底意图失效，几何位置也不在底部，才允许保留历史阅读位置。
  assert.equal(decideMessageRender(renderContext({ autoScrollPinned: false, nearBottom: false })).followBottom, false);
  assert.equal(decideMessageRender(renderContext({ autoScrollPinned: false, nearBottom: true })).followBottom, true);
  // 几何位置仍在阈值内时，明确上滚意图必须优先于近底兜底。
  assert.equal(decideMessageRender(renderContext({
    autoScrollPinned: false,
    nearBottom: true,
    hasUserScrollIntent: true,
  })).followBottom, false);
});

test('保留视口模式下用户仍在跟随最新消息时首批直接贴底', () => {
  assert.equal(decideMessageRender(renderContext({
    preserveViewport: true,
    autoScrollPinned: true,
    nearBottom: false,
  })).scrollMode, 'follow-bottom');
});

test('保留视口模式下用户停在历史区域时恢复距底偏移', () => {
  assert.equal(decideMessageRender(renderContext({
    preserveViewport: true,
    autoScrollPinned: false,
    nearBottom: false,
  })).scrollMode, 'preserve-bottom-offset');
});

test('未要求保留视口的首批渲染始终贴底', () => {
  assert.equal(decideMessageRender(renderContext({
    preserveViewport: false,
    autoScrollPinned: false,
    nearBottom: false,
  })).scrollMode, 'follow-bottom');
});

test('前置历史批次插入后恢复滚动位置', () => {
  const anchorToBottom = resolveProgressiveRenderScrollTarget({
    followBottom: true,
    prevScrollTop: 20_000,
    prevHeight: 40_000,
    scrollHeight: 41_500,
    clientHeight: 676,
  });
  assert.equal(anchorToBottom.anchorToBottom, true);
  assert.equal(anchorToBottom.scrollTop, 41_500 - 676);

  const keepAnchor = resolveProgressiveRenderScrollTarget({
    followBottom: false,
    prevScrollTop: 20_000,
    prevHeight: 40_000,
    scrollHeight: 41_500,
    clientHeight: 676,
  });
  assert.equal(keepAnchor.anchorToBottom, false);
  assert.equal(keepAnchor.scrollTop, 21_500);
});

test('用户上滚后连续前置批次保持阅读位置不漂移', () => {
  // 回归：曾经按 batchIndex % 10 跳过分批修正，导致视口先向上漂移、下一次修正才被拉回。
  const clientHeight = 676;
  const insertedPerBatch = 1_500;
  let scrollHeight = 40_000;
  let scrollTop = 20_000;
  const initialScrollTop = scrollTop;
  let insertedTotal = 0;

  for (let batchIndex = 1; batchIndex <= 12; batchIndex += 1) {
    const prevHeight = scrollHeight;
    const prevScrollTop = scrollTop;
    scrollHeight += insertedPerBatch;
    insertedTotal += insertedPerBatch;
    const target = resolveProgressiveRenderScrollTarget({
      followBottom: false,
      prevScrollTop,
      prevHeight,
      scrollHeight,
      clientHeight,
    });
    scrollTop = target.scrollTop;
    assert.equal(scrollTop - insertedTotal, initialScrollTop, `batch ${batchIndex} 视口发生漂移`);
  }
});

test('等价快照只有在整棵消息树渲染完成后才允许跳过', () => {
  assert.equal(decideMessageRender(renderContext({ renderComplete: false })).skipRender, false);
  assert.equal(decideMessageRender(renderContext({ renderComplete: true })).skipRender, true);
  assert.equal(decideMessageRender(renderContext({ hasChildren: false, renderComplete: false })).skipRender, false);
  // 跨会话的遗留消息树不能参与跳过判定。
  assert.equal(decideMessageRender(renderContext({ sameSession: false })).skipRender, false);
  // 指纹不同（后台新增消息）必须重绘。
  assert.equal(decideMessageRender(renderContext({ sameSnapshotKey: false })).skipRender, false);
});
