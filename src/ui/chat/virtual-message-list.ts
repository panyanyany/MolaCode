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
import { VirtualLiveRows } from './virtual-live-rows';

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
  private measureAgain = false;
  private readonly live = new VirtualLiveRows();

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

  /** 新输入、追加、流式占位均进入已有舞台；首次发送也从空列表开始。 */
  appendLiveMessage(
    sessionId: string | null, message: ChatMessage, element: HTMLElement,
    options: { beforeStreaming?: boolean; followBottom?: boolean } = {},
  ): void {
    const root = this.deps.getScrollElement();
    if (!root) return;
    if (!this.isActive() || (this.sessionId && this.sessionId !== sessionId)) {
      this.setMessages(sessionId, [], { scrollToEnd: false, followOnAppend: options.followBottom ?? true });
    }
    this.sessionId = sessionId;
    root.dataset.renderSessionId = sessionId || '';
    this.followOnAppend = options.followBottom ?? this.followOnAppend;
    const before = options.beforeStreaming
      ? this.itemKeys.findIndex(key => this.live.get(key)?.id === 'streaming-msg') : -1;
    const index = before < 0 ? this.messages.length : before;
    const key = this.live.insert(element);
    // 结构变化必须换数组快照，旧版 virtualizer 回调仍会读取旧版消息与 key。
    this.messages = [...this.messages.slice(0, index), { ...message }, ...this.messages.slice(index)];
    this.itemKeys = [...this.itemKeys.slice(0, index), key, ...this.itemKeys.slice(index)];
    this.itemFingerprints = [...this.itemFingerprints.slice(0, index), key, ...this.itemFingerprints.slice(index)];
    this.commitLiveRows();
  }

  /** 已恢复的流式行仍由虚拟列表负责测量，只切换内容写入方。 */
  adoptStreamingTail(sessionId: string | null): HTMLElement | null {
    if (!this.isActive() || this.sessionId !== sessionId) return null;
    const index = this.messages.length - 1;
    const message = this.messages[index];
    if (message?.role !== 'assistant' || message.status !== 'streaming') return null;
    const key = this.itemKeys[index];
    const element = this.getElementByIndex(index) ?? this.deps.buildMessageElement(message);
    this.live.adopt(key, element);
    this.commitLiveRows();
    return element;
  }

  /** 封存时保留当前内容直到权威快照接管；空占位和可关闭的错误按实际节点删除。 */
  releaseLiveMessage(element: HTMLElement, remove = false): boolean {
    const index = this.itemKeys.findIndex(key => this.live.get(key) === element);
    if (index < 0) return false;
    if (remove) {
      this.live.remove(this.itemKeys[index]);
      this.messages = this.messages.filter((_message, current) => current !== index);
      this.itemKeys = this.itemKeys.filter((_key, current) => current !== index);
      this.itemFingerprints = this.itemFingerprints.filter((_fingerprint, current) => current !== index);
      this.commitLiveRows();
    } else {
      this.messages = this.messages.map((message, current) => current === index
        ? { ...message, status: 'completed' }
        : message);
      this.updateVirtualizerOptions();
    }
    return true;
  }

  /** 按本地消息身份移除尚未确认的临时用户气泡（用于降级排队或拒绝回滚）。 */
  removeLiveMessageByClientId(clientMessageId: string): boolean {
    if (!this.isActive() || !clientMessageId) return false;
    const index = this.messages.findIndex((message) => message?.role === 'user' && message.clientMessageId === clientMessageId);
    if (index < 0) return false;
    this.live.remove(this.itemKeys[index]);
    this.messages = this.messages.filter((_message, current) => current !== index);
    this.itemKeys = this.itemKeys.filter((_key, current) => current !== index);
    this.itemFingerprints = this.itemFingerprints.filter((_fingerprint, current) => current !== index);
    this.commitLiveRows();
    return true;
  }

  /** 按本地消息身份原地更新临时用户气泡内容与投递状态，保持虚拟行键稳定。 */
  updateLiveMessageByClientId(
    clientMessageId: string,
    updater: (message: ChatMessage) => ChatMessage,
    rebuildElement: (message: ChatMessage) => HTMLElement,
  ): boolean {
    if (!this.isActive() || !clientMessageId) return false;
    const index = this.messages.findIndex((message) => message?.role === 'user' && message.clientMessageId === clientMessageId);
    if (index < 0) return false;
    const nextMessage = updater(this.messages[index]);
    const nextElement = rebuildElement(nextMessage);
    this.live.adopt(this.itemKeys[index], nextElement);
    this.messages = this.messages.map((message, current) => current === index ? nextMessage : message);
    this.itemFingerprints = this.itemFingerprints.map((fp, current) => (
      current === index ? createSingleMessageFingerprint(nextMessage) : fp
    ));
    this.commitLiveRows();
    return true;
  }

  private commitLiveRows(): void {
    const root = this.deps.getScrollElement();
    if (!root) return;
    delete root.dataset.renderSnapshotKey;
    root.dataset.renderMessageCount = String(this.messages.length);
    root.dataset.renderLastIdentity = this.getLastMessageIdentity();
    this.updateVirtualizerOptions();
    this.syncDom();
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
    // 重新打开会话时临时键不再存在，书签优先用统一业务键；无稳定身份的活行退回距底偏移。
    if (!anchor) return null;
    let key = anchor.key;
    if (anchor.key.startsWith('live:')) {
      const persistentKey = buildMessageKeys(this.messages)[anchor.index];
      if (!persistentKey || persistentKey.startsWith('idx:')) return null;
      key = persistentKey;
    }
    return { key, offsetTop: anchor.offsetTop };
  }

  /** 按 Item-Key 逻辑锚点恢复阅读位置；若目标消息存在返回 true，否则返回 false 交由调用方回退。 */
  restoreScrollAnchor(anchor: VirtualScrollAnchor | null | undefined, options: { followBottom?: boolean } = {}): boolean {
    if (!anchor?.key || !this.virtualizer || !this.active) return false;
    const index = this.itemKeys.indexOf(this.live.resolve(anchor.key));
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
    }

    this.sessionId = sessionId;
    this.itemKeys = this.live.reconcile(this.messages, this.itemKeys, nextMessages);
    this.messages = nextMessages.slice();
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
      this.updateVirtualizerOptions();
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

    this.messages = [...toPrepend, ...this.messages];
    // 前插不能改变已挂载的本地行键，尤其是仍在接收增量的助手行。
    const previousKeys = new Set(this.itemKeys);
    const addedKeys = buildMessageKeys(toPrepend).map(key => {
      let unique = key;
      while (previousKeys.has(unique)) unique += '#older';
      previousKeys.add(unique);
      return unique;
    });
    this.itemKeys = [...addedKeys, ...this.itemKeys];
    this.itemFingerprints = [
      ...toPrepend.map((message) => createSingleMessageFingerprint(message)),
      ...this.itemFingerprints,
    ];
    if (this.virtualizer) {
      // 前置历史沿用用户原有跟随意图；原生 anchorTo 处理锚点，不额外改滚动位置。
      this.virtualizer.setOptions({
        ...this.buildVirtualizerOptions(),
        ...(options.preserveScroll === false ? { anchorTo: 'start' as const } : {}),
      });
      this.syncVirtualizerAfterOptions();
      this.syncDom();
      // preserveScroll=false 只作用于此次前插；后续列表变化继续使用常驻的 anchorTo:end。
      if (options.preserveScroll === false) this.updateVirtualizerOptions();
    }
    return { prependedCount: toPrepend.length, skippedCount };
  }

  private teardownStageOnly(): void {
    this.live.reset();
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
    // 闭包固定在创建本版选项时的不可变快照，旧回调不会被后续结构变更改写含义。
    const messages = this.messages;
    const itemKeys = this.itemKeys;
    const pinnedAssistantIds = this.pinnedAssistantIds;
    const liveIndexes = this.live.captureIndexes(itemKeys);
    return {
      count: messages.length,
      getScrollElement: this.deps.getScrollElement,
      estimateSize: (index: number) => estimateDeferredMessageHeight(messages[index]),
      getItemKey: (index: number) => itemKeys[index] ?? index,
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
      rangeExtractor: (range: Range) => {
        const indexes = mergePinnedAssistantIndexes(defaultRangeExtractor(range), messages, pinnedAssistantIds);
        return liveIndexes.length ? [...new Set([...indexes, ...liveIndexes])].sort((a, b) => a - b) : indexes;
      },
      onChange: () => {
        if (this.syncing) this.measureAgain = true;
        else this.syncDom();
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
    this.syncVirtualizerAfterOptions();
  }

  /** 统一在虚拟器计算滚动锚点前更新舞台高度，避免浏览器按旧高度夹断滚动偏移。 */
  private syncVirtualizerAfterOptions(): void {
    if (!this.virtualizer) return;
    const nextHeight = Math.max(0, Math.round(this.virtualizer.getTotalSize()));
    const currentHeight = Number.parseInt(this.listEl?.style.height || '0', 10) || 0;
    // 增长时先扩舞台，避免锚点补偿偏移被浏览器按旧高度夹断；缩小时等虚拟器完成锚点计算后再收缩。
    if (this.listEl && nextHeight > currentHeight) this.listEl.style.height = `${nextHeight}px`;
    this.virtualizer._willUpdate();
    if (this.listEl) {
      this.listEl.style.height = `${Math.max(0, Math.round(this.virtualizer.getTotalSize()))}px`;
    }
  }

  /** 将虚拟器当前可见窗口同步到 DOM：委托 virtual-message-dom 执行批量卸载、原位替换与新增挂载。 */
  syncDom(): void {
    if (!this.virtualizer || !this.listEl || !this.active) return;
    if (this.syncing) return;
    this.syncing = true;
    try {
      // 首次挂载时测量会在本次协调中同步回调；同帧补齐舞台高度和后续行偏移。
      do {
        this.measureAgain = false;
        reconcileVirtualRows({
          virtualizer: this.virtualizer,
          listEl: this.listEl,
          virtualItems: this.virtualizer.getVirtualItems(),
          messages: this.messages,
          itemFingerprints: this.itemFingerprints,
          mountedRows: this.mountedRows,
          buildMessageElement: this.deps.buildMessageElement,
          getLiveElement: key => this.live.get(key),
        });
      } while (this.measureAgain);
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
