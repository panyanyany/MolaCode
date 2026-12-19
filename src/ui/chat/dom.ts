import { createMessageRenderFingerprint } from './render-performance-policy';
import { getActiveVirtualMessageList } from './virtual-list-registry';
import type { ChatMessage } from './types';

const AUTO_SCROLL_THRESHOLD_PX = 160;

export function getMessagesDiv(): HTMLElement | null {
  return document.getElementById('messages');
}

/** 只统计逻辑消息行，包含乐观用户输入和正在生成的助手回复。 */
export function countRenderedMessages(): number {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return 0;
  const virtualList = getActiveVirtualMessageList();
  if (virtualList?.isActive()) {
    return virtualList.getMessageCount();
  }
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

/** 按逻辑顺序读取消息身份，离屏行也参与缺口核对。 */
export function listRenderedMessageIdentities(): string[] {
  const messagesDiv = getMessagesDiv();
  if (!messagesDiv) return [];
  const virtualList = getActiveVirtualMessageList();
  if (virtualList?.isActive()) return virtualList.getMessageIdentities();
  const elements = Array.from(messagesDiv.querySelectorAll('.msg[data-message-identity]'));
  return elements
    .map((element) => (element.getAttribute('data-message-identity') || '').trim())
    .filter((identity) => !!identity);
}

/** 只用用户稳定身份核对缺口；虚拟化下以逻辑数据源为准，同时识别被外部移除的已挂载用户 DOM 节点。 */
export function hasUnrenderedSnapshotUserMessages(sessionId: string, messages: ChatMessage[]): boolean {
  // 没有可核对用户身份的元数据/工具窗口无需访问消息区。
  const expectedUserIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const identity = String(message.clientMessageId || message.timestamp || '').trim();
    if (identity) expectedUserIds.add(identity);
  }
  if (expectedUserIds.size === 0) return false;

  const virtualList = getActiveVirtualMessageList();
  if (virtualList?.isActive() && virtualList.getSessionId() === sessionId
    && virtualList.hasDetachedMountedUserMessage(expectedUserIds)) {
    return true;
  }

  const rendered = new Set(listRenderedMessageIdentities());
  let missingUser = false;
  for (const identity of expectedUserIds) {
    if (!rendered.has(identity)) {
      missingUser = true;
      break;
    }
  }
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

/** 按逻辑顺序返回已挂载节点，避免虚拟行的挂载顺序误导诊断。 */
export function getRenderedMessageElementsInOrder(messagesDiv: HTMLElement | null = getMessagesDiv()): HTMLElement[] {
  if (!messagesDiv) return [];
  const virtualList = getActiveVirtualMessageList();
  if (virtualList?.isActive()) return virtualList.getMountedElementsInOrder();
  return Array.from(messagesDiv.querySelectorAll<HTMLElement>('.msg'));
}

/** 最新消息身份以列表逻辑顺序为准。 */
export function getLastRenderedMessageIdentity(messagesDiv: HTMLElement | null = getMessagesDiv()): string | null {
  if (!messagesDiv) return null;
  const virtualList = getActiveVirtualMessageList();
  if (virtualList?.isActive()) return virtualList.getLastMessageIdentity() || null;
  const elements = Array.from(messagesDiv.querySelectorAll('.msg'));
  for (let i = elements.length - 1; i >= 0; i -= 1) {
    const id = (elements[i].getAttribute('data-message-identity') || '').trim();
    if (id) return id;
  }
  return null;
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
