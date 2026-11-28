interface ChatOutlineControllerOptions {
  button: HTMLElement | null;
  messages: HTMLElement | null;
}

interface OutlineItem {
  id: string;
  text: string;
  element: HTMLElement;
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
  const targetsByOutlineId = new Map<string, HTMLElement>();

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
    items.forEach((item) => targetsByOutlineId.set(item.id, item.element));

    let activeIndex = items.length - 1;
    if (messages && items.length > 0) {
      const containerRect = messages.getBoundingClientRect();
      activeIndex = resolveOutlineFocusIndex({
        scrollTop: messages.scrollTop,
        scrollHeight: messages.scrollHeight,
        clientHeight: messages.clientHeight,
        containerTop: containerRect.top,
        containerHeight: containerRect.height || messages.clientHeight,
        itemTops: items.map((item) => item.element.getBoundingClientRect().top),
      });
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
      observer.observe(messages, { childList: true });
    }
  }

  function scrollToOutlineId(outlineId: string): void {
    const target = targetsByOutlineId.get(outlineId) || null;
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.classList.remove('msg-outline-highlight');
    window.setTimeout(() => target.classList.add('msg-outline-highlight'), 20);
    window.setTimeout(() => target.classList.remove('msg-outline-highlight'), 1500);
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
