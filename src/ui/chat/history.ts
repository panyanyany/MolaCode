import { filterUnrenderedHistoryMessages } from '../../session/history-window-policy';
import { countRenderedMessages, getMessagesDiv, listRenderedMessageIdentities } from './dom';
import { createMessageElementForRender } from './message-renderer';
import { updateScrollbar } from './scrollbar';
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
  // 分页锚点失效或会话在请求期间变化时，服务端返回的块可能与当前视口重叠；
  // 按稳定身份去重后再插入，避免同一批历史在画面里出现两次。
  const filtered = filterUnrenderedHistoryMessages(messages, listRenderedMessageIdentities());
  if (filtered.messages.length === 0) {
    return { prependedCount: 0, skippedCount: filtered.skippedCount };
  }
  const preserveScroll = options.preserveScroll !== false;
  const skipScrollbar = options.skipScrollbar === true;
  const welcome = messagesDiv.querySelector('.welcome-msg');
  if (welcome) welcome.remove();
  const historyBanner = messagesDiv.querySelector('.history-banner');
  const insertBeforeNode = historyBanner?.nextSibling || messagesDiv.firstChild;
  const frag = document.createDocumentFragment();
  const existingCount = countRenderedMessages();
  const totalCountAfterPrepend = existingCount + filtered.messages.length;
  // 错误示范：不要用 filtered 内部 index 判断是否靠尾；占位策略必须基于插入后的全局位置。
  filtered.messages.forEach((m, index) => {
    const globalIndex = existingCount + index;
    frag.appendChild(createMessageElementForRender(m, globalIndex, totalCountAfterPrepend));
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
