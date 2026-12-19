import {
  AUTO_SCROLL_THRESHOLD_PX,
  countRenderedMessages,
  getMessagesDiv,
  getRenderedMessageElementsInOrder,
  getScrollBottomBtn,
  getScrollbarEl,
  getScrollbarThumb,
  isNearBottom,
} from './dom';
import {
  decideHistoryTopVisibleDispatch,
  HISTORY_USER_SCROLL_INTENT_TTL_MS,
} from './history-top-visible';
import { logScrollDebug, logSessionDebug } from '../session-debug';
import { sessionState } from '../../state';
import { recordCompletionScrollStage } from './completion-scroll-debug';
import { ProgressiveScrollFollow } from './progressive-scroll-follow';
import { getRenderEpoch } from './render-epoch';
import { getActiveVirtualMessageList } from './virtual-list-registry';

let autoScrollPinned = true;
let progressiveFollow: ProgressiveScrollFollow | null = null;
let dragStartY = 0;
let dragStartScrollTop = 0;
let isDragging = false;
let historyUserIntentGeneration = 0;
let consumedHistoryUserIntentGeneration = 0;
let latestHistoryUserIntentSource: string | null = null;
let historyUserIntentExpiresAt = 0;
let lastTouchY: number | null = null;
let pendingBottom: { epoch: number; frame: number } | null = null;

/** 取消旧帧时一并撤销它的写入权，防止延迟回调覆盖用户滚动。 */
function cancelPendingBottom(): void {
  if (!pendingBottom) return;
  cancelAnimationFrame(pendingBottom.frame);
  pendingBottom = null;
}

function recordHistoryUserIntent(source: string): void {
  historyUserIntentGeneration += 1;
  latestHistoryUserIntentSource = source;
  historyUserIntentExpiresAt = Date.now() + HISTORY_USER_SCROLL_INTENT_TTL_MS;
}

export function syncAutoScrollPinned(): void {
  autoScrollPinned = getProgressiveScrollFollow()?.following ?? isNearBottom(getMessagesDiv());
}

export function isAutoScrollPinned(): boolean {
  return getProgressiveScrollFollow()?.following ?? autoScrollPinned;
}

/** 明确上滚或显式定位后的视口意图优先于一次性几何近底判定。 */
export function hasUserScrollIntent(): boolean {
  return getProgressiveScrollFollow()?.hasUserScrollIntent() ?? false;
}

/** 前插历史后的程序滚动只校准输入基线，并消费触发本次分页的旧上翻意图。 */
export function onHistoryPrependScrollRestored(): void {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return;
  getProgressiveScrollFollow()?.onBatchScrollRestore(messagesDiv.scrollTop);
  consumedHistoryUserIntentGeneration = historyUserIntentGeneration;
}

/** 首批由重绘决策设定跟随；同一棵消息树的晚到图片也使用该意图。 */
export function beginProgressiveScrollFollow(
  epoch: number,
  followBottom: boolean,
  hasUserScrollIntent = false,
): ProgressiveScrollFollow {
  progressiveFollow = new ProgressiveScrollFollow(epoch, followBottom, hasUserScrollIntent && !followBottom);
  autoScrollPinned = followBottom;
  getActiveVirtualMessageList()?.setFollowBottom(followBottom);
  return progressiveFollow;
}

/** 重绘或离开会话会推进 epoch，迟到的布局更新不能复用旧意图。 */
function getProgressiveScrollFollow(): ProgressiveScrollFollow | null {
  return progressiveFollow?.epoch === getRenderEpoch() ? progressiveFollow : null;
}

/** 仅在晚到图片等异步布局把仍在跟随的视口推离底部时校正。 */
export function restoreProgressiveBottomAfterResize(root: HTMLElement, source: 'image' = 'image'): boolean {
  const follow = getProgressiveScrollFollow();
  if (!follow?.following) return false;
  const distanceBefore = root.scrollHeight - root.clientHeight - root.scrollTop;
  if (distanceBefore > 1) {
    const virtualList = getActiveVirtualMessageList();
    if (virtualList?.isActive()) virtualList.scrollToBottom('auto');
    else root.scrollTop = root.scrollHeight;
    recordCompletionScrollStage(sessionState.currentSessionId, 'async-layout-bottom-restore', {
      epoch: follow.epoch, source, distanceBefore: Math.round(distanceBefore),
      distanceAfter: Math.round(root.scrollHeight - root.clientHeight - root.scrollTop),
      intentSource: follow.intentSource,
    });
  }
  return true;
}

/** 显式暂停贴底跟随（如大纲跳转到历史消息时），避免后续异步布局把视口拉回底部。 */
export function pauseFollowBottom(source: string): void {
  const follow = getProgressiveScrollFollow();
  if (follow) {
    const previous = follow.following;
    follow.setFollowing(false, source);
    recordFollowChange(follow, previous);
  } else {
    autoScrollPinned = false;
    getActiveVirtualMessageList()?.setFollowBottom(false);
  }
}

/** 只在明确的视口意图改变跟随状态时记录摘要。 */
function recordFollowChange(follow: ProgressiveScrollFollow, previous: boolean): void {
  if (previous === follow.following) return;
  autoScrollPinned = follow.following;
  getActiveVirtualMessageList()?.setFollowBottom(follow.following);
  recordCompletionScrollStage(sessionState.currentSessionId, 'scroll-follow-intent', {
    epoch: follow.epoch, following: follow.following, source: follow.intentSource,
  }, true);
}

/** 缓存书签是明确的视口恢复，优先按 Item-Key 逻辑锚点经由虚拟器定位并取消在途滚底命令，避免总高度估值差导致回退。 */
export function restoreScrollBookmark(
  root: HTMLElement,
  bottomOffset: number,
  anchor?: { key: string; offsetTop: number } | null,
): void {
  const virtualList = getActiveVirtualMessageList();
  if (virtualList?.isActive()) {
    // 恢复逻辑锚点前先关闭 followBottom（使 scrollEndThreshold=-1），避免定位后的首帧测量被误判为贴底拉回。
    const anchored = anchor?.key
      ? virtualList.restoreScrollAnchor(anchor, { followBottom: false })
      : false;
    if (!anchored) {
      const target = Math.max(0, root.scrollHeight - bottomOffset);
      const nearBottom = (root.scrollHeight - root.clientHeight - target) <= AUTO_SCROLL_THRESHOLD_PX;
      virtualList.scrollToOffset(target, { followBottom: nearBottom });
    } else {
      virtualList.setFollowBottom(isNearBottom(root));
    }
  } else {
    root.scrollTop = Math.max(0, root.scrollHeight - bottomOffset);
  }
  const follow = getProgressiveScrollFollow();
  if (follow) {
    const previous = follow.following;
    follow.setFollowing(isNearBottom(root), 'session_bookmark');
    recordFollowChange(follow, previous);
  }
  updateScrollbar();
}

function recordProgressiveUserScroll(root: HTMLElement, direction: 'up' | 'down', source: string): void {
  if (direction === 'up') cancelPendingBottom();
  const follow = getProgressiveScrollFollow();
  if (!follow) return;
  const previous = follow.following;
  follow.onUserScroll(direction, source, root.scrollTop, isNearBottom(root), performance.now());
  recordFollowChange(follow, previous);
}

/**
 * 延迟复核滚动落点（只观测，不改行为）：虚拟列表中未测量行先以估算高度占位，
 * 滚动进入视口后由 ResizeObserver 实测修正；若写完 scrollTop 后 scrollHeight 继续变化，
 * 可通过 `scrollHeightDelta` 与按逻辑序采样的 `tailHeights` 定位落点偏差来源。
 */
export function logScrollLandingDebug(
  phase: string,
  settleDelayMs = 0,
  beforeOverride?: { scrollTop: number; scrollHeight: number; clientHeight: number },
): void {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return;
  // 对比基准默认在调用瞬间采集；平滑滚动等长过程由调用方传入点击时刻的快照。
  const before = beforeOverride ?? {
    scrollTop: messagesDiv.scrollTop,
    scrollHeight: messagesDiv.scrollHeight,
    clientHeight: messagesDiv.clientHeight,
  };
  const report = () => {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const { scrollTop, scrollHeight, clientHeight } = messagesDiv;
      const tail = getRenderedMessageElementsInOrder(messagesDiv).slice(-5);
      logScrollDebug('scroll-landing:check', {
        sessionId: sessionState.currentSessionId || null,
        phase,
        before,
        after: { scrollTop: Math.round(scrollTop), scrollHeight: Math.round(scrollHeight), clientHeight },
        // 正值说明临近行实测高度大于估算值或晚到媒体撑高了列表。
        scrollHeightDelta: Math.round(scrollHeight - before.scrollHeight),
        distanceFromBottom: Math.max(0, Math.round(scrollHeight - clientHeight - scrollTop)),
        renderedCount: countRenderedMessages(),
        tailHeights: tail.map((el) => el.offsetHeight),
      });
    }));
  };
  if (settleDelayMs > 0) {
    setTimeout(report, settleDelayMs);
  } else {
    report();
  }
}

/** 用户发送消息是明确的新内容定位，允许从历史阅读位置切回贴底。 */
export function requestScrollToBottomFromUserAction(): void {
  let follow = getProgressiveScrollFollow();
  // 空白会话可能尚未创建首轮渲染控制器；首次发送时先建立本 epoch 状态，接下来用户上滚才能立即暂停跟随。
  if (!follow) {
    follow = new ProgressiveScrollFollow(getRenderEpoch(), true);
    progressiveFollow = follow;
  }
  if (!follow.following) {
    follow.setFollowing(true, 'user_send');
    recordFollowChange(follow, false);
  } else {
    autoScrollPinned = true;
    getActiveVirtualMessageList()?.setFollowBottom(true);
  }
  scrollToBottom();
}

export function scrollToBottom(force = false): void {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return;
  // force 仅保留旧调用兼容；程序性调用不能覆盖明确上滚/定位意图。
  if (!isAutoScrollPinned()) {
    updateScrollbar();
    return;
  }
  const scheduledEpoch = getRenderEpoch();
  // 同帧同轮次的流式 flush / 工具更新只需一条命令；新渲染轮次要替换旧帧，避免旧 epoch 吞掉新请求。
  if (pendingBottom?.epoch === scheduledEpoch) return;
  cancelPendingBottom();
  const request = { epoch: scheduledEpoch, frame: 0 };
  pendingBottom = request;
  request.frame = requestAnimationFrame(() => {
    if (pendingBottom !== request) return;
    pendingBottom = null;
    if (scheduledEpoch !== getRenderEpoch() || !isAutoScrollPinned()) return;
    const before = messagesDiv.scrollTop;
    const virtualList = getActiveVirtualMessageList();
    if (virtualList?.isActive()) virtualList.scrollToBottom('auto');
    else messagesDiv.scrollTop = messagesDiv.scrollHeight;
    logSessionDebug('scroll-write:auto-bottom', {
      sessionId: sessionState.currentSessionId || null,
      before,
      after: messagesDiv.scrollTop,
      scrollHeight: messagesDiv.scrollHeight,
      force,
    });
    autoScrollPinned = true;
    updateScrollbar();
    // 贴底写入两帧后复核：若临近行实测高度或晚到图片修正了总高度，这里能看到 scrollHeight 增量与残留距底。
    logScrollLandingDebug('auto-bottom');
  });
}

export function updateScrollbar(): void {
  const scrollbarEl = getScrollbarEl();
  const thumbEl = getScrollbarThumb();
  const messagesDiv = getMessagesDiv();
  const scrollBottomBtn = getScrollBottomBtn();
  if (!scrollbarEl || !thumbEl || !messagesDiv) return;
  const { scrollTop, scrollHeight, clientHeight } = messagesDiv;
  const distanceFromBottom = Math.max(0, scrollHeight - clientHeight - scrollTop);
  autoScrollPinned = getProgressiveScrollFollow()?.following ?? (distanceFromBottom <= AUTO_SCROLL_THRESHOLD_PX);
  if (scrollBottomBtn) {
    scrollBottomBtn.hidden = distanceFromBottom < AUTO_SCROLL_THRESHOLD_PX;
  }
  if (scrollHeight <= clientHeight) {
    thumbEl.style.display = 'none';
    return;
  }
  thumbEl.style.display = '';
  const trackH = scrollbarEl.clientHeight;
  const thumbH = Math.max(30, trackH * clientHeight / scrollHeight);
  const thumbTop = (scrollTop / (scrollHeight - clientHeight)) * (trackH - thumbH);
  thumbEl.style.height = `${thumbH}px`;
  thumbEl.style.top = `${thumbTop}px`;
}

function onDragStart(e: MouseEvent | TouchEvent): void {
  const messagesDiv = getMessagesDiv();
  const thumbEl = getScrollbarThumb();
  const scrollbarEl = getScrollbarEl();
  isDragging = true;
  recordHistoryUserIntent(e.type === 'touchstart' ? 'scrollbar_touch_drag' : 'scrollbar_mouse_drag');
  // 点按或在底部继续下拖没有位移。等 onDragMove 确认上移后再取消滚底并暂停跟随。
  dragStartY = e.type === 'touchstart' ? (e as TouchEvent).touches[0].clientY : (e as MouseEvent).clientY;
  dragStartScrollTop = messagesDiv?.scrollTop ?? 0;
  thumbEl?.classList.add('dragging');
  scrollbarEl?.classList.add('active');
  e.preventDefault();
}

function onDragMove(e: MouseEvent | TouchEvent): void {
  if (!isDragging) return;
  const messagesDiv = getMessagesDiv();
  const scrollbarEl = getScrollbarEl();
  if (!messagesDiv || !scrollbarEl) return;
  const clientY = e.type === 'touchmove' ? (e as TouchEvent).touches[0].clientY : (e as MouseEvent).clientY;
  const dy = clientY - dragStartY;
  const { scrollHeight, clientHeight } = messagesDiv;
  const trackH = scrollbarEl.clientHeight;
  const thumbH = Math.max(30, trackH * clientHeight / scrollHeight);
  const ratio = (scrollHeight - clientHeight) / (trackH - thumbH);
  const previousScrollTop = messagesDiv.scrollTop;
  messagesDiv.scrollTop = dragStartScrollTop + dy * ratio;
  const scrollTop = messagesDiv.scrollTop;
  if (previousScrollTop !== scrollTop) {
    const direction = scrollTop < previousScrollTop ? 'up' : 'down';
    recordProgressiveUserScroll(messagesDiv, direction, `scrollbar_drag_${direction}`);
  }
  e.preventDefault();
}

function onDragEnd(): void {
  if (!isDragging) return;
  const thumbEl = getScrollbarThumb();
  const scrollbarEl = getScrollbarEl();
  isDragging = false;
  thumbEl?.classList.remove('dragging');
  scrollbarEl?.classList.remove('active');
}

// 用户上滚输入（wheel/touch/keyboard）可能发生在已到顶或未溢出时，此时不触发 scroll 事件，
// 但意图已成立，需立即分发以进入分页判定，避免用户操作无响应。
function dispatchHistoryTopIntent(source: string | null): void {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return;
  const historyTopDecision = decideHistoryTopVisibleDispatch({
    scrollTop: messagesDiv.scrollTop,
    userIntentGeneration: historyUserIntentGeneration,
    consumedIntentGeneration: consumedHistoryUserIntentGeneration,
    userIntentExpiresAt: historyUserIntentExpiresAt,
    now: Date.now(),
  });
  if (!historyTopDecision.dispatch) {
    if (historyTopDecision.reason === 'no_unconsumed_user_intent') {
      logSessionDebug('history-top-visible:ignored', {
        reason: historyTopDecision.reason,
        source,
        userIntentGeneration: historyUserIntentGeneration,
        consumedIntentGeneration: consumedHistoryUserIntentGeneration,
        userIntentExpiresAt: historyUserIntentExpiresAt,
        scrollTop: messagesDiv.scrollTop,
        scrollHeight: messagesDiv.scrollHeight,
        clientHeight: messagesDiv.clientHeight,
      });
    }
    return;
  }

  consumedHistoryUserIntentGeneration = historyUserIntentGeneration;
  logSessionDebug('history-top-visible:dispatch', {
    source,
    userIntentGeneration: historyUserIntentGeneration,
    scrollTop: messagesDiv.scrollTop,
    scrollHeight: messagesDiv.scrollHeight,
    clientHeight: messagesDiv.clientHeight,
  });
  document.dispatchEvent(new CustomEvent('webcoding-history-top-visible', {
    detail: {
      source,
      userIntentGeneration: historyUserIntentGeneration,
      scrollTop: messagesDiv.scrollTop,
      scrollHeight: messagesDiv.scrollHeight,
      clientHeight: messagesDiv.clientHeight,
    },
  }));
}

export function setupScrollbar(): void {
  const messagesDiv = getMessagesDiv();
  const scrollbarEl = getScrollbarEl();
  const thumbEl = getScrollbarThumb();
  const scrollBottomBtn = getScrollBottomBtn();

  if (!messagesDiv || !scrollbarEl || !thumbEl) return;

  messagesDiv.addEventListener('scroll', () => {
    const follow = getProgressiveScrollFollow();
    if (follow && !follow.following) {
      follow.onScroll(messagesDiv.scrollTop, isNearBottom(messagesDiv), performance.now());
      recordFollowChange(follow, false);
    }
    syncAutoScrollPinned();
    updateScrollbar();
    scrollbarEl.classList.add('scrolling');
    dispatchHistoryTopIntent(latestHistoryUserIntentSource);
    clearTimeout((scrollbarEl as HTMLElement & { _hideTimer?: number })._hideTimer);
    (scrollbarEl as HTMLElement & { _hideTimer?: number })._hideTimer = window.setTimeout(() => {
      if (!isDragging) scrollbarEl.classList.remove('scrolling');
    }, 1200);
  }, { passive: true });

  messagesDiv.addEventListener('wheel', (event) => {
    if (event.deltaY !== 0 && event.isTrusted && !event.ctrlKey && !event.shiftKey && !event.defaultPrevented) {
      const direction = event.deltaY < 0 ? 'up' : 'down';
      recordProgressiveUserScroll(messagesDiv, direction, `wheel_${direction}`);
    }
    if (event.deltaY >= 0) return;
    recordHistoryUserIntent('wheel_up');
    dispatchHistoryTopIntent('wheel_up');
  }, { passive: true });
  messagesDiv.addEventListener('touchstart', (event) => {
    lastTouchY = event.touches[0]?.clientY ?? null;
  }, { passive: true });
  messagesDiv.addEventListener('touchmove', (event) => {
    const touchY = event.touches[0]?.clientY ?? null;
    if (touchY !== null && lastTouchY !== null && touchY !== lastTouchY && event.isTrusted && event.touches.length === 1) {
      const direction = touchY > lastTouchY ? 'up' : 'down';
      recordProgressiveUserScroll(messagesDiv, direction, `touch_scroll_${direction}`);
    }
    if (touchY !== null && lastTouchY !== null && touchY > lastTouchY) {
      recordHistoryUserIntent('touch_scroll_up');
      dispatchHistoryTopIntent('touch_scroll_up');
    }
    lastTouchY = touchY;
  }, { passive: true });
  messagesDiv.addEventListener('touchend', () => {
    lastTouchY = null;
  }, { passive: true });
  messagesDiv.addEventListener('keydown', (event) => {
    const up = ['ArrowUp', 'PageUp', 'Home'].includes(event.key);
    const down = ['ArrowDown', 'PageDown', 'End'].includes(event.key);
    if ((up || down) && event.isTrusted && !event.defaultPrevented
      && !(event.target as HTMLElement | null)?.closest('input, textarea, select, [contenteditable="true"]')) {
      recordProgressiveUserScroll(messagesDiv, up ? 'up' : 'down', `key_${event.key}`);
    }
    if (up) {
      const source = `key_${event.key}`;
      recordHistoryUserIntent(source);
      dispatchHistoryTopIntent(source);
    }
  });

  messagesDiv.addEventListener('load', (event) => {
    if ((event.target as HTMLElement | null)?.tagName === 'IMG' && restoreProgressiveBottomAfterResize(messagesDiv, 'image')) {
      updateScrollbar();
    }
  }, true);

  new ResizeObserver(updateScrollbar).observe(messagesDiv);

  thumbEl.addEventListener('mousedown', onDragStart);
  thumbEl.addEventListener('touchstart', onDragStart, { passive: false });
  scrollBottomBtn?.addEventListener('click', () => {
    const follow = getProgressiveScrollFollow();
    if (follow && !follow.following) {
      follow.setFollowing(true, 'latest_message_button');
      recordFollowChange(follow, false);
    }
    autoScrollPinned = true;
    // 只加观测：虚拟列表中途实测高度变化时由 virtualList.scrollToBottom('smooth') 持续收敛到底部。
    const clickState = {
      scrollTop: messagesDiv.scrollTop,
      scrollHeight: messagesDiv.scrollHeight,
      clientHeight: messagesDiv.clientHeight,
    };
    logScrollDebug('scroll-to-bottom:click', {
      sessionId: sessionState.currentSessionId || null,
      ...clickState,
      distanceFromBottom: Math.max(0, Math.round(clickState.scrollHeight - clickState.clientHeight - clickState.scrollTop)),
    });
    let settledReported = false;
    const reportSettle = () => {
      if (settledReported) return;
      settledReported = true;
      logScrollLandingDebug('scroll-to-bottom', 0, clickState);
    };
    // scrollend 表示平滑滚动真正停止；超时兜底覆盖未支持 scrollend 或滚动时间过长的浏览器。
    messagesDiv.addEventListener('scrollend', reportSettle, { once: true });
    setTimeout(reportSettle, 1500);
    const virtualList = getActiveVirtualMessageList();
    if (virtualList?.isActive()) {
      virtualList.scrollToBottom('smooth');
    } else {
      messagesDiv.scrollTo({ top: messagesDiv.scrollHeight, behavior: 'smooth' });
    }
    updateScrollbar();
  });
  document.addEventListener('mousemove', onDragMove);
  document.addEventListener('touchmove', onDragMove, { passive: false });
  document.addEventListener('mouseup', onDragEnd);
  document.addEventListener('touchend', onDragEnd);

  syncAutoScrollPinned();
  updateScrollbar();
}
