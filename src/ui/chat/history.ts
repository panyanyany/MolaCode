import { filterUnrenderedHistoryMessages } from '../../session/history-window-policy';
import { getMessagesDiv, listRenderedMessageIdentities } from './dom';
import { createMessageElementForRender } from './message-renderer';
import { updateScrollbar } from './scrollbar';
import { getActiveVirtualMessageList } from './virtual-list-registry';
import type { ChatMessage, PrependHistoryOptions } from './types';

export interface PrependHistoryResult {
  /** 真正插入视图的历史块消息数。 */
  prependedCount: number;
  /** 因为已经渲染过而跳过的重复消息数。 */
  skippedCount: number;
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
    const result = virtualList.prependMessages(messages, { preserveScroll });
    // 历史块合入后失效旧快照指纹，并更新计数与身份属性供大纲观察器及时刷新。
    if (result.prependedCount > 0) {
      delete messagesDiv.dataset.renderSnapshotKey;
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
  if (!skipScrollbar) updateScrollbar();
  return { prependedCount: filtered.messages.length, skippedCount: filtered.skippedCount };
}
