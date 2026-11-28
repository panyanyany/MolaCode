import { createMessageRenderFingerprint } from './render-performance-policy';
import type { ChatMessage } from './types';

const AUTO_SCROLL_THRESHOLD_PX = 160;

export function getMessagesDiv(): HTMLElement | null {
  return document.getElementById('messages');
}

/**
 * 消息区当前渲染出来的消息条数。
 * 本地流式占位气泡也算一条，因此“实际条数 ≥ 快照窗口条数”是正常状态，只有反过来才是异常。
 */
export function countRenderedMessages(): number {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return 0;
  return messagesDiv.querySelectorAll('.msg').length;
}

/** 渲染完成标记的 dataset 键；读写都集中在本模块，避免其他文件复制裸字符串。 */
const RENDER_COMPLETE_DATASET_KEY = 'renderComplete';

/**
 * 分批消息树是否已经渲染完成；未完成时消息区条数只是首批，不能当作窗口缺口依据。
 * 传入 `sessionId` 时同时校验消息区归属：另一个会话遗留的消息树对本会话一律视为未完成，
 * 否则上一个会话中途取消的 `false` 标记会把本会话正常的跳过渲染误伤成重复全量重绘。
 */
export function isMessageRenderComplete(sessionId?: string | null): boolean {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return true;
  if (sessionId !== undefined) {
    const renderedSessionId = messagesDiv.dataset.renderSessionId || '';
    if (renderedSessionId !== (sessionId || '')) return false;
  }
  return messagesDiv.dataset[RENDER_COMPLETE_DATASET_KEY] !== 'false';
}

/** 写入分批消息树的渲染完成标记；开始重绘时置 false，最后一批（或同步渲染）完成后置 true。 */
export function setMessageRenderComplete(complete: boolean): void {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return;
  messagesDiv.dataset[RENDER_COMPLETE_DATASET_KEY] = complete ? 'true' : 'false';
}

/** 消息区已渲染消息的稳定身份（文档顺序，从最旧到最新）；本地流式占位气泡没有身份，不参与。 */
export function listRenderedMessageIdentities(): string[] {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return [];
  const elements = Array.from(messagesDiv.querySelectorAll('.msg[data-message-identity]'));
  return elements
    .map((element) => (element.getAttribute('data-message-identity') || '').trim())
    .filter((identity) => !!identity);
}

/** 只用用户稳定身份核对缺口；同指纹分批树仍在绘制时，不因尚未到达的旧批次重复重启。 */
export function hasUnrenderedSnapshotUserMessages(sessionId: string, messages: ChatMessage[]): boolean {
  // 没有可核对用户身份的元数据/工具窗口无需访问消息区。
  if (!messages.some(message => message.role === 'user' && (message.clientMessageId || message.timestamp))) return false;
  const rendered = new Set(listRenderedMessageIdentities());
  const missingUser = messages.some(message => {
    if (message.role !== 'user') return false;
    const identity = String(message.clientMessageId || message.timestamp || '').trim();
    return !!identity && !rendered.has(identity);
  });
  if (!missingUser) return false;
  const container = getMessagesDiv();
  if (!container) return false;
  // 仅异常缺口且分批未结束时才计算指纹，不给正常快照重复遍历大工具正文。
  return isMessageRenderComplete(sessionId)
    || container.dataset.renderSnapshotKey !== createMessageRenderFingerprint(messages);
}

/** 消息区最旧一条消息的稳定身份；分页请求用它让服务端返回与画面相邻的历史块。 */
export function getOldestRenderedMessageIdentity(): string {
  const identities = listRenderedMessageIdentities();
  return identities.length > 0 ? identities[0] : '';
}

export function getSendBtn(): HTMLElement | null {
  return document.getElementById('send-btn');
}

export function getAbortBtn(): HTMLElement | null {
  return document.getElementById('abort-btn');
}

export function getMsgInput(): HTMLTextAreaElement | null {
  return document.getElementById('msg-input') as HTMLTextAreaElement | null;
}

export function getScrollbarEl(): HTMLElement | null {
  return document.getElementById('custom-scrollbar');
}

export function getScrollbarThumb(): HTMLElement | null {
  return document.getElementById('custom-scrollbar-thumb');
}

export function getScrollBottomBtn(): HTMLButtonElement | null {
  return document.getElementById('scroll-bottom-btn') as HTMLButtonElement | null;
}

export function isNearBottom(
  element: HTMLElement | null,
  threshold = AUTO_SCROLL_THRESHOLD_PX,
): boolean {
  if (!element) return true;
  return (element.scrollHeight - element.clientHeight - element.scrollTop) <= threshold;
}

export { AUTO_SCROLL_THRESHOLD_PX };
