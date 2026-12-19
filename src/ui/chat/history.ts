import { filterUnrenderedHistoryMessages } from '../../session/history-window-policy';
import { getDebugSettings, logScrollDebug } from '../session-debug';
import { getMessagesDiv, listRenderedMessageIdentities } from './dom';
import { createMessageElementForRender } from './message-renderer';
import { getRenderEpoch } from './render-epoch';
import { onHistoryPrependScrollRestored, updateScrollbar } from './scrollbar';
import { getActiveVirtualMessageList } from './virtual-list-registry';
import type { VirtualMessageList } from './virtual-message-list';
import type { ChatMessage, PrependHistoryOptions } from './types';

export interface PrependHistoryResult {
  /** 真正插入视图的历史块消息数。 */
  prependedCount: number;
  /** 因为已经渲染过而跳过的重复消息数。 */
  skippedCount: number;
}

/** 分页边界和阅读位置可能不同。仅采样当前可见行，等虚拟列表完成首轮测量后核对同一行。 */
function traceHistoryViewport(root: HTMLElement, list: VirtualMessageList) {
  const settings = getDebugSettings();
  if (!settings.scroll || !settings.sessionReply || typeof requestAnimationFrame !== 'function') return;
  const anchor = list.getVisibleAnchor(root);
  if (!anchor) return;
  const { key, index, offsetTop, element } = anchor;
  const anchorId = element.dataset.messageIdentity || element.dataset.assistantMessageId || null;
  const sessionId = list.getSessionId();
  const epoch = getRenderEpoch();
  const before = { scrollTop: root.scrollTop, scrollHeight: root.scrollHeight, clientHeight: root.clientHeight };
  return (count: number) => requestAnimationFrame(() => requestAnimationFrame(() => {
    if (epoch !== getRenderEpoch() || list !== getActiveVirtualMessageList() || !list.isActive()
      || sessionId !== list.getSessionId() || root !== getMessagesDiv()) return;
    const row = list.getElementByIndex(index + count)?.parentElement;
    const rect = row?.dataset.virtualKey === key ? row.getBoundingClientRect() : null;
    const top = root.getBoundingClientRect().top + root.clientTop;
    logScrollDebug('history:prepend-viewport', {
      sessionId, prependedCount: count, before,
      after: { scrollTop: root.scrollTop, scrollHeight: root.scrollHeight, clientHeight: root.clientHeight },
      anchorId,
      anchorOffsetBefore: offsetTop, anchorOffsetAfter: rect ? Math.round(rect.top - top) : null,
      anchorVisible: !!rect && rect.bottom > top && rect.top < top + root.clientHeight,
    });
  }));
}

export function prependHistoryMessages(
  messages: ChatMessage[],
  options: PrependHistoryOptions = {},
): PrependHistoryResult {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return { prependedCount: 0, skippedCount: 0 };
  if (!Array.isArray(messages) || messages.length === 0) return { prependedCount: 0, skippedCount: 0 };
  const preserveScroll = options.preserveScroll !== false;
  const skipScrollbar = options.skipScrollbar === true;
  const virtualList = getActiveVirtualMessageList();
  if (virtualList?.isActive()) {
    const trace = preserveScroll ? traceHistoryViewport(messagesDiv, virtualList) : undefined;
    const result = virtualList.prependMessages(messages, { preserveScroll });
    // 历史块合入后失效旧快照指纹，并更新计数与身份属性供大纲观察器及时刷新。
    if (result.prependedCount > 0) {
      delete messagesDiv.dataset.renderSnapshotKey;
      if (preserveScroll) onHistoryPrependScrollRestored();
      trace?.(result.prependedCount);
    }
    messagesDiv.dataset.renderMessageCount = String(virtualList.getMessageCount());
    messagesDiv.dataset.renderLastIdentity = virtualList.getLastMessageIdentity();
    if (!skipScrollbar) updateScrollbar();
    return result;
  }
  // 降级路径（无虚拟列表的单测环境）：按稳定身份去重后直接插入 DOM。
  const filtered = filterUnrenderedHistoryMessages(messages, listRenderedMessageIdentities());
  if (filtered.messages.length === 0) {
    return { prependedCount: 0, skippedCount: filtered.skippedCount };
  }
  const welcome = messagesDiv.querySelector('.welcome-msg');
  if (welcome) welcome.remove();
  const historyBanner = messagesDiv.querySelector('.history-banner');
  const insertBeforeNode = historyBanner?.nextSibling || messagesDiv.firstChild;
  const frag = document.createDocumentFragment();
  filtered.messages.forEach((m) => {
    frag.appendChild(createMessageElementForRender(m));
  });
  if (!preserveScroll) {
    messagesDiv.insertBefore(frag, insertBeforeNode);
    if (!skipScrollbar) updateScrollbar();
    return { prependedCount: filtered.messages.length, skippedCount: filtered.skippedCount };
  }
  const prevHeight = messagesDiv.scrollHeight;
  const prevScrollTop = messagesDiv.scrollTop;
  messagesDiv.insertBefore(frag, insertBeforeNode);
  messagesDiv.scrollTop = prevScrollTop + (messagesDiv.scrollHeight - prevHeight);
  onHistoryPrependScrollRestored();
  if (!skipScrollbar) updateScrollbar();
  return { prependedCount: filtered.messages.length, skippedCount: filtered.skippedCount };
}
