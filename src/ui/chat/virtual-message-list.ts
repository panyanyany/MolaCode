/**
 * 基于 @tanstack/virtual-core 的 Keyed 动态高度聊天虚拟列表：
 * - 以逻辑消息数组为唯一真源，仅挂载视口窗口与保活问答活卡，彻底取代 41 批倒序插入与 .msg-deferred 估算占位；
 * - 同一会话收到新快照时按稳定 key 执行 Keyed 增量更新，未变历史节点零销毁、零重排、零滚动漂移；
 * - 常驻 anchorTo:'end' 保持头部变化 Keyed 保锚全程生效，并用 scrollEndThreshold 解耦“保留锚点”与“贴底跟随”。
 */

import {
  Virtualizer,
  defaultRangeExtractor,
  elementScroll,
  measureElement,
  observeElementOffset,
  observeElementRect,
  type Range,
  type Rect,
} from '@tanstack/virtual-core';
import { AUTO_SCROLL_THRESHOLD_PX } from './dom';
import { estimateDeferredMessageHeight } from './deferred-message-policy';
import { createSingleMessageFingerprint } from './render-performance-policy';
import {
  clearLiveTailNodesInContainer,
  createVirtualStageElement,
  findVisibleAnchorRow,
  getMountedElementsInLogicalOrder,
  hasDetachedUserMessageRow,
  reconcileVirtualRows,
  type MountedVirtualRow,
} from './virtual-message-dom';
import {
  buildMessageKeys,
  computeInitialVirtualScrollOffset,
  defaultGapForViewport,
  estimateInitialVirtualTotalHeight,
  filterPrependMessages,
  mergePinnedAssistantIndexes,
  resolveLogicalMessageIdentity,
} from './virtual-message-keys';
import type { ChatMessage } from './types';

export { buildMessageKeys, resolveLogicalMessageIdentity };

export interface VirtualMessageListDeps {
  getScrollElement: () => HTMLElement | null;
  buildMessageElement: (message: ChatMessage) => HTMLElement;
  onLayoutChanged?: () => void;
  /** 可选自定义几何观察器，方便 Node 单测在无真实浏览器布局下驱动虚拟器。 */
  observeRect?: (instance: Virtualizer<HTMLElement, HTMLElement>, cb: (rect: Rect) => void) => void | (() => void);
  observeOffset?: (instance: Virtualizer<HTMLElement, HTMLElement>, cb: (offset: number, isScrolling: boolean) => void) => void | (() => void);
  scrollToFn?: (offset: number, options: { adjustments?: number; behavior?: 'auto' | 'smooth' | 'instant' }, instance: Virtualizer<HTMLElement, HTMLElement>) => void;
  initialRect?: Rect;
  overscan?: number;
  gap?: number;
}

export interface VirtualScrollAnchor {
  key: string;
  offsetTop: number;
}

export interface SetMessagesOptions {
  /** 是否允许在同会话上执行 Keyed 增量更新；切会话时传 false 以清干净测量缓存。 */
  reuseSession?: boolean;
  /** 首次渲染或切换后是否自动定位到末尾。 */
  scrollToEnd?: boolean;
  /** 非贴底时需保留的逻辑消息锚点（Item-Key + 视口内偏移），取代脆弱的 bottomOffset 跨树相减。 */
  preserveAnchor?: VirtualScrollAnchor | null;
  /** 兼容无 Key 锚点时的距底偏移量回退。 */
  preserveBottomOffset?: number | null;
  /** 是否处于贴底跟随态。 */
  followOnAppend?: boolean;
  /** 调用方已预计算好的逐条指纹（与 nextMessages 等长时直接复用，避免重复遍历巨型工具日志）。 */
  itemFingerprints?: readonly string[];
}

export interface PrependMessagesOptions {
  /** 是否保持当前阅读锚点稳定（默认 true）。 */
  preserveScroll?: boolean;
}

interface PendingScrollReady {
  key: string;
  onReady: (element: HTMLElement) => void;
}

export class VirtualMessageList {
  private virtualizer: Virtualizer<HTMLElement, HTMLElement> | null = null;
  private unmountVirtualizer: (() => void) | null = null;
  private listEl: HTMLElement | null = null;
  private messages: ChatMessage[] = [];
  private itemKeys: string[] = [];
  private itemFingerprints: string[] = [];
  private readonly mountedRows = new Map<string, MountedVirtualRow>();
  private pinnedAssistantIds = new Set<string>();
  private pendingScrollReady: PendingScrollReady | null = null;
  private sessionId: string | null = null;
  private active = false;
  private followOnAppend = true;
  private syncing = false;

  constructor(private readonly deps: VirtualMessageListDeps) {}

  isActive(): boolean { return this.active && !!this.listEl && !!this.listEl.isConnected; }
  getSessionId(): string | null { return this.sessionId; }
  getMessages(): readonly ChatMessage[] { return this.messages; }
  getMessageCount(): number { return this.messages.length; }
  getMountedItemCount(): number { return this.mountedRows.size; }

  /** 返回当前已挂载消息 DOM 节点（按逻辑索引升序排列）。 */
  getMountedElementsInOrder(): HTMLElement[] {
    return this.active ? getMountedElementsInLogicalOrder(this.mountedRows) : [];
  }

  /** 检查已挂载的用户消息节点是否被外部异常从 DOM 移除（兼容缺口自愈回归）。 */
  hasDetachedMountedUserMessage(userIdentities: Set<string>): boolean {
    return this.active && hasDetachedUserMessageRow(this.mountedRows, this.messages, userIdentities);
  }

  /** 仅将当前会话尾部运行中（status === 'streaming'）的助手消息移出至尾部常规流 #streaming-msg，避免重复气泡。 */
  detachTailAssistantToLiveFlow(expectedSessionId?: string | null): HTMLElement | null {
    if (!this.isActive() || this.messages.length === 0) return null;
    if (expectedSessionId !== undefined && this.sessionId !== (expectedSessionId || null)) return null;
    const lastIndex = this.messages.length - 1;
    const lastMessage = this.messages[lastIndex];
    // 已终态（completed / failed / 无 status）的历史回复绝不能被抽离到新消息后面并接管为 #streaming-msg。
    if (lastMessage?.role !== 'assistant' || lastMessage.status !== 'streaming') return null;
    const lastKey = this.itemKeys[lastIndex];
    const mounted = lastKey ? this.mountedRows.get(lastKey) : undefined;
    const adoptedEl = mounted?.messageEl ?? this.deps.buildMessageElement(lastMessage);
    if (mounted) {
      mounted.wrapper.remove();
      this.mountedRows.delete(lastKey);
      // 先从 DOM 移除再通知虚拟器清理 elementsCache 与 ResizeObserver，防止残留观察引用。
      this.virtualizer?.measureElement(null);
    }
    this.messages = this.messages.slice(0, lastIndex);
    this.itemKeys = this.itemKeys.slice(0, lastIndex);
    this.itemFingerprints = this.itemFingerprints.slice(0, lastIndex);
    if (this.virtualizer) {
      this.updateVirtualizerOptions();
      this.syncDom();
    }
    return adoptedEl;
  }

  /** 返回当前逻辑列表内全部带稳定身份的消息 ID（与原 listRenderedMessageIdentities 语义一致）。 */
  getMessageIdentities(): string[] {
    return this.messages.map(resolveLogicalMessageIdentity).filter(Boolean);
  }

  /** 返回当前逻辑列表最旧一条带稳定身份的消息 ID，供历史分页作为 loadedAnchor。 */
  getOldestMessageIdentity(): string {
    return this.messages.map(resolveLogicalMessageIdentity).find(Boolean) ?? '';
  }

  /** 返回逻辑列表最后一条消息的身份，供会话滚动书签与诊断日志使用。 */
  getLastMessageIdentity(): string {
    return this.messages.length > 0 ? resolveLogicalMessageIdentity(this.messages[this.messages.length - 1]) : '';
  }

  /** 同步用户的贴底跟随意图：常驻 anchorTo:'end'，通过 followOnAppend 与 scrollEndThreshold（160 vs -1）解耦吸底。 */
  setFollowBottom(following: boolean): void {
    if (this.followOnAppend === following) return;
    this.followOnAppend = following;
    if (this.virtualizer && this.active) {
      this.updateVirtualizerOptions();
    }
  }

  /** 固定包含活跃阻塞问答卡片的助手消息，防止滚出视口后销毁用户输入中的表单。 */
  setPinnedAssistantMessageIds(ids: Iterable<string>): void {
    const next = new Set<string>();
    for (const id of ids) {
      const normalized = String(id || '').trim();
      if (normalized) next.add(normalized);
    }
    if (next.size === this.pinnedAssistantIds.size && [...next].every(id => this.pinnedAssistantIds.has(id))) {
      return;
    }
    this.pinnedAssistantIds = next;
    if (this.virtualizer && this.active) {
      this.updateVirtualizerOptions();
      this.syncDom();
    }
  }

  /**
   * 按逻辑索引滚动到目标消息（供大纲跳转使用）。
   * 若目标已在窗口内则立即返回 DOM 并触发 onReady；若当前离屏，则在异步 scroll 驱动 syncDom 挂载目标后触发 onReady。
   */
  scrollToIndex(
    index: number,
    align: 'start' | 'center' | 'end' | 'auto' = 'center',
    onReady?: (element: HTMLElement) => void,
  ): HTMLElement | null {
    if (!this.virtualizer || index < 0 || index >= this.messages.length) return null;
    this.pendingScrollReady = null;
    this.virtualizer.scrollToIndex(index, { align, behavior: 'auto' });
    this.syncDom();
    const mountedEl = this.getElementByIndex(index);
    if (mountedEl) {
      onReady?.(mountedEl);
      return mountedEl;
    }
    const targetKey = this.itemKeys[index];
    if (onReady && targetKey) {
      this.pendingScrollReady = { key: targetKey, onReady };
    }
    return null;
  }

  /** 经由虚拟器定位到指定偏移（同时取消任何在途 scrollToEnd 命令，供书签恢复复用）。 */
  scrollToOffset(offset: number, options: { followBottom?: boolean } = {}): void {
    const container = this.deps.getScrollElement();
    if (!container) return;
    if (typeof options.followBottom === 'boolean') {
      this.setFollowBottom(options.followBottom);
    }
    const target = Math.max(0, Math.round(offset));
    if (this.virtualizer && this.active) {
      this.virtualizer.scrollToOffset(target, { align: 'start', behavior: 'auto' });
      container.scrollTop = target;
      this.syncDom();
    } else {
      container.scrollTop = target;
    }
  }

  /** 滚动到底部（优先经由虚拟器同步滚动状态，避免绕过内部偏移缓存）。 */
  scrollToBottom(behavior: 'auto' | 'smooth' = 'auto'): void {
    const container = this.deps.getScrollElement();
    if (!container) return;
    this.pendingScrollReady = null;
    if (this.virtualizer && this.messages.length > 0) {
      this.virtualizer.scrollToEnd({ behavior });
      this.syncDom();
    }
    if (behavior === 'auto') {
      container.scrollTop = container.scrollHeight;
    }
  }

  /** 读取当前逻辑索引已挂载的消息 DOM 节点（未在窗口内时返回 null）。 */
  getElementByIndex(index: number): HTMLElement | null {
    const key = this.itemKeys[index];
    return key ? (this.mountedRows.get(key)?.messageEl ?? null) : null;
  }

  /** 按身份查找当前已挂载的消息 DOM 节点。 */
  getElementByIdentity(identity: string): HTMLElement | null {
    const normalized = String(identity || '').trim();
    if (!normalized) return null;
    for (const row of this.mountedRows.values()) {
      if (row.messageEl.dataset?.messageIdentity === normalized
        || row.messageEl.dataset?.assistantMessageId === normalized) {
        return row.messageEl;
      }
    }
    return null;
  }

  /** 获取当前已挂载虚拟行中按文档逻辑顺序排好的首条可见消息（供终态滚动诊断、大纲高亮与锚点书签使用）。 */
  getVisibleAnchor(container: HTMLElement): { key: string; index: number; element: HTMLElement; message: ChatMessage; offsetTop: number } | null {
    return this.active ? findVisibleAnchorRow(container, this.mountedRows, this.messages) : null;
  }

  /** 采集当前视口顶部可见消息的 Item-Key 逻辑锚点，用于跨会话书签恢复而不依赖脆弱的 scrollHeight。 */
  getScrollAnchor(container: HTMLElement | null = this.deps.getScrollElement()): VirtualScrollAnchor | null {
    const anchor = container ? this.getVisibleAnchor(container) : null;
    return anchor ? { key: anchor.key, offsetTop: anchor.offsetTop } : null;
  }

  /** 按 Item-Key 逻辑锚点恢复阅读位置；若目标消息存在返回 true，否则返回 false 交由调用方回退。 */
  restoreScrollAnchor(anchor: VirtualScrollAnchor | null | undefined, options: { followBottom?: boolean } = {}): boolean {
    if (!anchor?.key || !this.virtualizer || !this.active) return false;
    const index = this.itemKeys.indexOf(anchor.key);
    if (index < 0) return false;
    const offsetInfo = this.virtualizer.getOffsetForIndex(index, 'start');
    if (!offsetInfo) return false;
    const target = Math.max(0, Math.round(offsetInfo[0] - anchor.offsetTop));
    this.scrollToOffset(target, options);
    return true;
  }

  /** 销毁虚拟器与挂载节点，在清空会话或切换欢迎页时调用。 */
  reset(): void {
    this.teardownStageOnly();
    this.messages = [];
    this.itemKeys = [];
    this.itemFingerprints = [];
    this.sessionId = null;
    this.active = false;
  }

  /**
   * 写入当前会话的消息数组：
   * - 同会话且 reuseSession=true：保留既有测量缓存与未变 DOM 节点，仅增量 patch 变更消息；
   * - 切换会话或冷重建：清空旧会话测量缓存后按初始偏移直接挂载目标窗口，避免冷开白渲顶部旧消息。
   */
  setMessages(sessionId: string | null, nextMessages: ChatMessage[], options: SetMessagesOptions = {}): void {
    const container = this.deps.getScrollElement();
    if (!container) return;

    const sameSession = options.reuseSession === true
      && this.active
      && this.sessionId === sessionId
      && !!this.listEl
      && this.listEl.isConnected
      && !!this.virtualizer;

    if (!sameSession) {
      this.teardownStageOnly();
      const banner = container.querySelector('.history-banner');
      container.innerHTML = '';
      if (banner) container.appendChild(banner);
      this.listEl = createVirtualStageElement();
      container.appendChild(this.listEl);
    } else {
      clearLiveTailNodesInContainer(container, this.listEl);
    }

    this.sessionId = sessionId;
    this.messages = nextMessages.slice();
    this.itemKeys = buildMessageKeys(this.messages);
    this.itemFingerprints = options.itemFingerprints && options.itemFingerprints.length === this.messages.length
      ? [...options.itemFingerprints]
      : this.messages.map((message) => createSingleMessageFingerprint(message));
    this.followOnAppend = options.followOnAppend ?? true;
    this.active = true;

    if (!this.virtualizer) {
      const gap = this.deps.gap ?? defaultGapForViewport();
      const estimatedTotal = estimateInitialVirtualTotalHeight(this.messages, gap);
      const viewportHeight = container.clientHeight || this.deps.initialRect?.height || 600;
      const initialOffset = computeInitialVirtualScrollOffset({
        messages: this.messages,
        itemKeys: this.itemKeys,
        gap,
        viewportHeight,
        estimatedTotal,
        preserveAnchor: options.preserveAnchor,
        preserveBottomOffset: options.preserveBottomOffset,
        scrollToEnd: options.scrollToEnd,
      });
      // 先撑开舞台高度并预置 scrollTop 再挂载虚拟器，确保 observeElementOffset 首次回调即落在目标窗口。
      if (this.listEl) this.listEl.style.height = `${Math.max(0, Math.round(estimatedTotal))}px`;
      if (initialOffset > 0) container.scrollTop = initialOffset;
      this.createVirtualizer(initialOffset);
    } else {
      // 同会话增量更新（包括头部突然补齐更早历史）：先 setOptions 触发 virtual-core 的原生 anchorTo:'end' 锚点计算，
      // 再按新总高度撑开舞台 DOM，最后执行 _willUpdate()，防止真实浏览器将补偿后的 scrollTop 夹断回旧高度上限。
      this.virtualizer.setOptions(this.buildVirtualizerOptions());
      if (this.listEl) {
        const prevHeight = Number.parseInt(this.listEl.style.height || '0', 10) || 0;
        const nextHeight = Math.max(0, Math.round(this.virtualizer.getTotalSize()));
        if (nextHeight > prevHeight) this.listEl.style.height = `${nextHeight}px`;
      }
      this.virtualizer._willUpdate();
    }

    this.syncDom();

    if (!sameSession) {
      if (options.preserveAnchor && this.restoreScrollAnchor(options.preserveAnchor, { followBottom: false })) {
        // 已按逻辑消息 Key 精准锚定，无需再按估算总高度反减 bottomOffset。
      } else if (typeof options.preserveBottomOffset === 'number' && Number.isFinite(options.preserveBottomOffset)) {
        const target = Math.max(0, container.scrollHeight - options.preserveBottomOffset);
        this.scrollToOffset(target);
      } else if (options.scrollToEnd !== false && this.messages.length > 0) {
        this.scrollToBottom('auto');
      }
    } else if (options.scrollToEnd === true && this.messages.length > 0) {
      this.scrollToBottom('auto');
    }
  }

  /** 头部前置加载更早历史：先撑开舞台高度再触发 _willUpdate()，防止浏览器把锚点补偿后的 scrollTop 夹断回旧上限。 */
  prependMessages(
    olderMessages: ChatMessage[],
    options: PrependMessagesOptions = {},
  ): { prependedCount: number; skippedCount: number } {
    if (!Array.isArray(olderMessages) || olderMessages.length === 0) {
      return { prependedCount: 0, skippedCount: 0 };
    }
    const { toPrepend, skippedCount } = filterPrependMessages(olderMessages, this.getMessageIdentities());
    if (toPrepend.length === 0) return { prependedCount: 0, skippedCount };

    const preserveScroll = options.preserveScroll !== false;
    this.messages = [...toPrepend, ...this.messages];
    this.itemKeys = buildMessageKeys(this.messages);
    this.itemFingerprints = [
      ...toPrepend.map((message) => createSingleMessageFingerprint(message)),
      ...this.itemFingerprints,
    ];
    if (this.virtualizer) {
      // 前置历史期间同步关闭 followOnAppend 与 scrollEndThreshold（-1），避免短会话测量后被 wasAtEnd 拉回底部。
      this.virtualizer.setOptions({
        ...this.buildVirtualizerOptions(),
        anchorTo: preserveScroll ? 'end' : 'start',
        followOnAppend: false,
        scrollEndThreshold: -1,
      });
      if (this.listEl) {
        this.listEl.style.height = `${Math.max(0, Math.round(this.virtualizer.getTotalSize()))}px`;
      }
      this.virtualizer._willUpdate();
      this.syncDom();
      this.updateVirtualizerOptions();
    }
    return { prependedCount: toPrepend.length, skippedCount };
  }

  private teardownStageOnly(): void {
    this.pendingScrollReady = null;
    this.unmountVirtualizer?.();
    this.unmountVirtualizer = null;
    this.virtualizer = null;
    for (const row of this.mountedRows.values()) {
      row.wrapper.remove();
    }
    this.mountedRows.clear();
    this.listEl?.remove();
    this.listEl = null;
  }

  private buildVirtualizerOptions(initialOffset?: number) {
    const canMeasureDom = typeof ResizeObserver !== 'undefined';
    const gap = this.deps.gap ?? defaultGapForViewport();
    const overscan = this.deps.overscan ?? 6;
    return {
      count: this.messages.length,
      getScrollElement: this.deps.getScrollElement,
      estimateSize: (index: number) => estimateDeferredMessageHeight(this.messages[index]),
      getItemKey: (index: number) => this.itemKeys[index] ?? index,
      scrollToFn: this.deps.scrollToFn ?? elementScroll,
      observeElementRect: this.deps.observeRect ?? observeElementRect,
      observeElementOffset: this.deps.observeOffset ?? observeElementOffset,
      measureElement: canMeasureDom ? measureElement : undefined,
      initialRect: this.deps.initialRect ?? { width: 800, height: 600 },
      ...(typeof initialOffset === 'number' ? { initialOffset } : {}),
      overscan,
      gap,
      // 聊天列表常驻 anchorTo:'end' 以保持 @tanstack/virtual-core 原生头部变化 Keyed 保锚引擎全程生效；
      // 非贴底跟随时将 scrollEndThreshold 置 -1（使 wasAtEnd 恒为 false），彻底解耦「保锚」与「底部吸底」。
      anchorTo: 'end' as const,
      followOnAppend: this.followOnAppend,
      scrollEndThreshold: this.followOnAppend ? AUTO_SCROLL_THRESHOLD_PX : -1,
      rangeExtractor: (range: Range) => mergePinnedAssistantIndexes(
        defaultRangeExtractor(range),
        this.messages,
        this.pinnedAssistantIds,
      ),
      onChange: () => {
        if (!this.syncing) this.syncDom();
      },
    };
  }

  private createVirtualizer(initialOffset = 0): void {
    this.virtualizer = new Virtualizer<HTMLElement, HTMLElement>(this.buildVirtualizerOptions(initialOffset));
    this.unmountVirtualizer = this.virtualizer._didMount();
    this.virtualizer._willUpdate();
  }

  private updateVirtualizerOptions(): void {
    if (!this.virtualizer) return;
    this.virtualizer.setOptions(this.buildVirtualizerOptions());
    this.virtualizer._willUpdate();
  }

  /** 将虚拟器当前可见窗口同步到 DOM：委托 virtual-message-dom 执行批量卸载、原位替换与新增挂载。 */
  syncDom(): void {
    if (!this.virtualizer || !this.listEl || !this.active) return;
    this.syncing = true;
    try {
      reconcileVirtualRows({
        virtualizer: this.virtualizer,
        listEl: this.listEl,
        virtualItems: this.virtualizer.getVirtualItems(),
        messages: this.messages,
        itemFingerprints: this.itemFingerprints,
        mountedRows: this.mountedRows,
        buildMessageElement: this.deps.buildMessageElement,
      });
    } finally {
      this.syncing = false;
    }

    if (this.pendingScrollReady) {
      const targetRow = this.mountedRows.get(this.pendingScrollReady.key);
      if (targetRow) {
        const { onReady } = this.pendingScrollReady;
        this.pendingScrollReady = null;
        onReady(targetRow.messageEl);
      }
    }

    this.deps.onLayoutChanged?.();
  }
}
