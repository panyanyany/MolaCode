import { getActiveVirtualMessageList } from './chat/virtual-list-registry';
import { resolveLogicalMessageIdentity } from './chat/virtual-message-keys';

interface ChatOutlineControllerOptions {
  button: HTMLElement | null;
  messages: HTMLElement | null;
  /** 跳转到历史消息时通知外层暂停贴底跟随（避免反向依赖 state/scrollbar）。 */
  onJumpToMessage?: () => void;
}

interface OutlineItem {
  id: string;
  text: string;
  element: HTMLElement | null;
  messageIndex?: number;
}

export interface OutlineViewportSnapshot {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  containerTop: number;
  containerHeight: number;
  itemTops: number[];
}

const OUTLINE_TEXT_LIMIT = 42;
const OUTLINE_BOTTOM_THRESHOLD_PX = 80;
let generatedOutlineId = 0;

function nextOutlineId(): string {
  generatedOutlineId += 1;
  return `chat-outline-message-${generatedOutlineId}`;
}

/**
 * 计算打开大纲时应高亮并定位到的用户消息索引。
 * 聊天区位于底部时直接定位到最新一条；正在回看历史时定位到当前视口对应的那一条。
 */
export function resolveOutlineFocusIndex(snapshot: OutlineViewportSnapshot): number {
  const count = snapshot.itemTops.length;
  if (count === 0) return -1;
  const distanceFromBottom = snapshot.scrollHeight - snapshot.scrollTop - snapshot.clientHeight;
  if (distanceFromBottom <= OUTLINE_BOTTOM_THRESHOLD_PX) {
    return count - 1;
  }
  const anchorY = snapshot.containerTop + snapshot.containerHeight * 0.45;
  let activeIndex = 0;
  for (let i = 0; i < count; i += 1) {
    if (snapshot.itemTops[i] <= anchorY) {
      activeIndex = i;
    } else {
      break;
    }
  }
  return activeIndex;
}

function getMessageText(element: HTMLElement): string {
  const datasetText = String(element.dataset.outlineText || '').trim();
  if (datasetText) return datasetText;
  const textNode = element.querySelector('.msg-text');
  return String(textNode?.textContent || '').replace(/\s+/g, ' ').trim();
}

function truncateText(text: string): string {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (normalized.length <= OUTLINE_TEXT_LIMIT) return normalized;
  return `${normalized.slice(0, OUTLINE_TEXT_LIMIT)}…`;
}

function ensureOutlineId(element: HTMLElement): string {
  const existing = String(element.dataset.outlineId || '').trim();
  if (existing) return existing;
  const identity = String(element.dataset.messageIdentity || '').trim();
  const id = identity ? `chat-outline-message-${identity}` : nextOutlineId();
  element.dataset.outlineId = id;
  return id;
}

function collectUserMessages(messages: HTMLElement | null): OutlineItem[] {
  if (!messages) return [];
  const virtualList = getActiveVirtualMessageList();
  if (virtualList?.isActive()) {
    const items: OutlineItem[] = [];
    const logicalMessages = virtualList.getMessages();
    logicalMessages.forEach((msg, messageIndex) => {
      if (msg?.role !== 'user') return;
      const text = String(msg.content || '').replace(/\s+/g, ' ').trim();
      if (!text) return;
      const identity = resolveLogicalMessageIdentity(msg);
      const id = identity ? `chat-outline-message-${identity}-${messageIndex}` : `chat-outline-idx-${messageIndex}`;
      items.push({ id, text, element: virtualList.getElementByIndex(messageIndex), messageIndex });
    });
    // 追加尾部常规流中的乐观用户消息（尚未进入虚拟列表快照）。
    for (const child of Array.from(messages.children)) {
      if (!(child instanceof HTMLElement) || !child.classList.contains('msg') || !child.classList.contains('user')) continue;
      const text = getMessageText(child);
      if (!text) continue;
      items.push({ id: ensureOutlineId(child), text, element: child });
    }
    return items;
  }
  return Array.from(messages.querySelectorAll<HTMLElement>('.msg.user'))
    .map((element) => ({ element, text: getMessageText(element), id: ensureOutlineId(element) }))
    .filter((item) => item.text.length > 0);
}

export function createChatOutlineController(options: ChatOutlineControllerOptions): { close: () => void; refresh: () => void } {
  const button = options.button;
  const messages = options.messages;
  const panel = document.createElement('div');
  panel.id = 'chat-outline-panel';
  panel.className = 'chat-outline-panel';
  panel.hidden = true;
  panel.setAttribute('role', 'menu');
  panel.setAttribute('aria-label', '用户消息大纲');
  button?.insertAdjacentElement('afterend', panel);

  let observer: MutationObserver | null = null;
  let pendingMutationFrame: number | null = null;
  let lastRenderedSignature = '';
  const targetsByOutlineId = new Map<string, OutlineItem>();

  function isOpen(): boolean {
    return !panel.hidden;
  }

  /** 计算用户消息列表的内容签名，用于过滤流式助手消息变更导致的无效重绘。 */
  function buildItemsSignature(items: OutlineItem[]): string {
    return items.map((item) => `${item.id}\u0000${item.text}`).join('\u0001');
  }

  /** 根据当前聊天区滚动位置定位大纲列表，避免每次都停在第 1 条。 */
  function syncListScroll(list: HTMLElement, activeIndex: number, preserveScrollTop: number | null): void {
    if (preserveScrollTop !== null) {
      list.scrollTop = preserveScrollTop;
      return;
    }
    if (activeIndex < 0) return;
    const rows = list.querySelectorAll<HTMLElement>('.chat-outline-item');
    const activeRow = rows[activeIndex];
    if (!activeRow) return;
    if (activeIndex >= rows.length - 1) {
      list.scrollTop = list.scrollHeight;
      return;
    }
    // 使用相对 list 的偏移量，避免 offsetParent 落在外层 panel 时多计入标题栏高度。
    const rowTopInList = activeRow.offsetParent === list
      ? activeRow.offsetTop
      : activeRow.offsetTop - list.offsetTop;
    const targetTop = rowTopInList - Math.max(0, (list.clientHeight - activeRow.offsetHeight) / 2);
    list.scrollTop = Math.max(0, targetTop);
  }

  function render(options: { preserveScroll?: boolean; skipIfUnchanged?: boolean } = {}): { list: HTMLElement | null; activeIndex: number; previousScrollTop: number | null; rendered: boolean } {
    const previousList = panel.querySelector<HTMLElement>('.chat-outline-list');
    const previousScrollTop = options.preserveScroll && previousList ? previousList.scrollTop : null;
    const items = collectUserMessages(messages);
    const nextSignature = buildItemsSignature(items);
    if (options.skipIfUnchanged && nextSignature === lastRenderedSignature) {
      return { list: previousList, activeIndex: -1, previousScrollTop, rendered: false };
    }
    lastRenderedSignature = nextSignature;
    targetsByOutlineId.clear();
    items.forEach((item) => targetsByOutlineId.set(item.id, item));

    let activeIndex = items.length - 1;
    if (messages && items.length > 0) {
      const virtualList = getActiveVirtualMessageList();
      if (virtualList?.isActive()) {
        const distanceFromBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight;
        if (distanceFromBottom <= OUTLINE_BOTTOM_THRESHOLD_PX) {
          activeIndex = items.length - 1;
        } else {
          const anchor = virtualList.getVisibleAnchor(messages);
          const anchorMessageIndex = anchor?.index ?? 0;
          activeIndex = 0;
          for (let i = 0; i < items.length; i += 1) {
            const msgIdx = items[i].messageIndex;
            if (typeof msgIdx === 'number' && msgIdx <= anchorMessageIndex) {
              activeIndex = i;
            } else if (typeof msgIdx === 'number') {
              break;
            }
          }
        }
      } else {
        const containerRect = messages.getBoundingClientRect();
        activeIndex = resolveOutlineFocusIndex({
          scrollTop: messages.scrollTop,
          scrollHeight: messages.scrollHeight,
          clientHeight: messages.clientHeight,
          containerTop: containerRect.top,
          containerHeight: containerRect.height || messages.clientHeight,
          itemTops: items.map((item) => item.element?.getBoundingClientRect().top ?? 0),
        });
      }
    }

    panel.innerHTML = '';
    const header = document.createElement('div');
    header.className = 'chat-outline-header';
    header.textContent = '用户消息大纲';
    panel.appendChild(header);

    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'chat-outline-empty';
      empty.textContent = '暂无用户消息';
      panel.appendChild(empty);
      return { list: null, activeIndex: -1, previousScrollTop, rendered: true };
    }

    const list = document.createElement('div');
    list.className = 'chat-outline-list';
    items.forEach((item, index) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'chat-outline-item' + (index === activeIndex ? ' active' : '');
      row.setAttribute('role', 'menuitem');
      if (index === activeIndex) row.setAttribute('aria-current', 'true');
      row.dataset.targetOutlineId = item.id;
      row.title = item.text;

      const number = document.createElement('span');
      number.className = 'chat-outline-index';
      number.textContent = String(index + 1).padStart(2, '0');
      const label = document.createElement('span');
      label.className = 'chat-outline-text';
      label.textContent = truncateText(item.text);
      row.append(number, label);
      list.appendChild(row);
    });
    panel.appendChild(list);
    return { list, activeIndex, previousScrollTop, rendered: true };
  }

  function close(): void {
    panel.hidden = true;
    button?.setAttribute('aria-expanded', 'false');
    if (pendingMutationFrame !== null) {
      cancelAnimationFrame(pendingMutationFrame);
      pendingMutationFrame = null;
    }
    observer?.disconnect();
    observer = null;
  }

  function open(): void {
    const { list, activeIndex } = render();
    panel.hidden = false;
    button?.setAttribute('aria-expanded', 'true');
    if (list) syncListScroll(list, activeIndex, null);
    if (messages && !observer) {
      observer = new MutationObserver(() => {
        if (!isOpen() || pendingMutationFrame !== null) return;
        pendingMutationFrame = requestAnimationFrame(() => {
          pendingMutationFrame = null;
          if (!isOpen()) return;
          const result = render({ preserveScroll: true, skipIfUnchanged: true });
          if (result.rendered && result.list) {
            syncListScroll(result.list, result.activeIndex, result.previousScrollTop);
          }
        });
      });
      // 虚拟化模式下增量快照与历史分页仅变更舞台内部子节点及 #messages 的 data-render-* 属性，因此需同时监听属性。
      observer.observe(messages, {
        childList: true,
        attributes: true,
        attributeFilter: ['data-render-snapshot-key', 'data-render-message-count', 'data-render-last-identity'],
      });
    }
  }

  function highlightOutlineTarget(target: HTMLElement): void {
    target.classList.remove('msg-outline-highlight');
    window.setTimeout(() => target.classList.add('msg-outline-highlight'), 20);
    window.setTimeout(() => target.classList.remove('msg-outline-highlight'), 1500);
  }

  function scrollToOutlineId(outlineId: string): void {
    const item = targetsByOutlineId.get(outlineId) || null;
    if (!item) return;
    // 大纲显式跳转到指定历史消息时暂停贴底跟随，防止后续图片加载或快照把视口拽回末尾。
    options.onJumpToMessage?.();
    const virtualList = getActiveVirtualMessageList();
    if (typeof item.messageIndex === 'number' && virtualList?.isActive()) {
      virtualList.setFollowBottom(false);
      virtualList.scrollToIndex(item.messageIndex, 'center', highlightOutlineTarget);
    } else if (item.element) {
      item.element.scrollIntoView({ behavior: 'smooth', block: 'center' });
      highlightOutlineTarget(item.element);
    }
    close();
  }

  button?.addEventListener('click', (event) => {
    event.stopPropagation();
    if (isOpen()) close();
    else open();
  });

  panel.addEventListener('click', (event) => {
    event.stopPropagation();
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>('.chat-outline-item');
    const outlineId = String(row?.dataset.targetOutlineId || '').trim();
    if (outlineId) scrollToOutlineId(outlineId);
  });

  document.addEventListener('click', (event) => {
    if (!isOpen()) return;
    const target = event.target as Node | null;
    if (target && (panel.contains(target) || button?.contains(target))) return;
    close();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isOpen()) close();
  });

  return {
    close,
    refresh: () => {
      const result = render({ preserveScroll: isOpen() });
      if (isOpen() && result.list) {
        syncListScroll(result.list, result.activeIndex, result.previousScrollTop);
      }
    },
  };
}
