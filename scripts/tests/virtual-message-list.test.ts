import assert from 'node:assert/strict';
import test from 'node:test';
import { VirtualMessageList, buildMessageKeys } from '../../src/ui/chat/virtual-message-list';
import { registerVirtualMessageList } from '../../src/ui/chat/virtual-list-registry';
import { createMessageFingerprints, createSingleMessageFingerprint } from '../../src/ui/chat/render-performance-policy';
import type { ChatMessage } from '../../src/ui/chat/types';

/** 极简内存 DOM 节点，用于在 Node 环境纯单测 VirtualMessageList 的 Keyed 协调与虚拟窗口。 */
class FakeElement {
  id = '';
  className = '';
  textContent = '';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  scrollTop = 0;
  clientHeight = 500;
  clientTop = 0;
  offsetHeight = 120;
  private _innerHTML = '';

  constructor(public readonly tagName = 'DIV') {}

  get classList() {
    return {
      contains: (cls: string) => this.className.split(/\s+/).includes(cls),
      add: (cls: string) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        set.add(cls);
        this.className = [...set].join(' ');
      },
      remove: (cls: string) => {
        this.className = this.className.split(/\s+/).filter(c => c && c !== cls).join(' ');
      },
    };
  }

  get lastElementChild(): FakeElement | null {
    return this.children.length > 0 ? this.children[this.children.length - 1] : null;
  }

  get previousElementSibling(): FakeElement | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx > 0 ? this.parentElement.children[idx - 1] : null;
  }

  get isConnected(): boolean {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.tagName === 'ROOT') return true;
      cur = cur.parentElement;
    }
    return false;
  }

  get scrollHeight(): number {
    const stage = this.children.find(child => child.className === 'messages-virtual-list');
    const stageHeight = stage ? Number.parseInt(stage.style.height || '0', 10) || 0 : 0;
    return Math.max(this.clientHeight, stageHeight);
  }

  get innerHTML(): string {
    return this._innerHTML;
  }

  set innerHTML(value: string) {
    this._innerHTML = value;
    if (value === '') {
      for (const child of this.children) child.parentElement = null;
      this.children = [];
    }
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  remove(): void {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(c => c !== this);
    this.parentElement = null;
  }

  replaceWith(next: FakeElement): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) {
      next.parentElement = this.parentElement;
      this.parentElement.children[idx] = next;
      this.parentElement = null;
    }
  }

  querySelector(selector: string): FakeElement | null {
    const match = (el: FakeElement): boolean => {
      if (selector === '.history-banner') return el.classList.contains('history-banner');
      if (selector === '.welcome-msg') return el.classList.contains('welcome-msg');
      if (selector === '.msg-bubble') return el.classList.contains('msg-bubble');
      if (selector === '.msg-segment-pending') return el.classList.contains('msg-segment-pending');
      return false;
    };
    const walk = (node: FakeElement): FakeElement | null => {
      for (const child of node.children) {
        if (match(child)) return child;
        const found = walk(child);
        if (found) return found;
      }
      return null;
    };
    return walk(this);
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (selector === '.msg' && child.classList.contains('msg')) out.push(child);
        if (selector === '.msg.assistant' && child.classList.contains('msg') && child.classList.contains('assistant')) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  addEventListener(): void {}
  removeEventListener(): void {}

  removeAttribute(name: string): void {
    if (name === 'id') this.id = '';
  }

  getAttribute(name: string): string | null {
    if (name === 'data-index') return this.dataset.index ?? null;
    if (name === 'data-message-identity') return this.dataset.messageIdentity ?? null;
    if (name === 'data-assistant-message-id') return this.dataset.assistantMessageId ?? null;
    return null;
  }

  setAttribute(name: string, value: string): void {
    if (name === 'data-index') this.dataset.index = value;
  }

  getBoundingClientRect() {
    const y = Number.parseInt((this.style.transform || '').replace(/[^\d-]/g, ''), 10) || 0;
    return { top: y - (this.parentElement?.parentElement?.scrollTop ?? 0), bottom: y + 120 - (this.parentElement?.parentElement?.scrollTop ?? 0), height: 120, width: 800 };
  }
}

function makeMessages(count: number, startId = 0): ChatMessage[] {
  return Array.from({ length: count }, (_, idx) => {
    const n = startId + idx;
    return {
      role: n % 2 === 0 ? 'user' : 'assistant',
      messageId: n % 2 === 1 ? `assist-${n}` : undefined,
      clientMessageId: n % 2 === 0 ? `user-${n}` : undefined,
      timestamp: `2026-12-08T10:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`,
      content: `message #${n}`,
      status: 'completed',
    };
  });
}

test('buildMessageKeys 为相同毫秒时间戳的消息生成唯一且确定性的 key', () => {
  const keys = buildMessageKeys([
    { role: 'user', timestamp: '2026-12-08T10:00:00.000Z', content: 'a' },
    { role: 'user', timestamp: '2026-12-08T10:00:00.000Z', content: 'b' },
    { role: 'assistant', messageId: 'm-1', timestamp: '2026-12-08T10:00:00.000Z', content: 'c' },
  ]);
  assert.deepEqual(keys, [
    'id:user:2026-12-08T10:00:00.000Z',
    'id:user:2026-12-08T10:00:00.000Z#1',
    'mid:m-1',
  ]);
});

test('250 条消息仅挂载视口窗口节点，且终态只原地更新最后 1 条不重建历史节点', () => {
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { createElement: (tag: string) => new FakeElement(tag.toUpperCase()) },
    });

    const container = new FakeElement('ROOT');
    let offsetCb: ((offset: number, isScrolling: boolean) => void) | null = null;
    const builtCounts = new Map<string, number>();

    const list = new VirtualMessageList({
      getScrollElement: () => container as unknown as HTMLElement,
      buildMessageElement: (message) => {
        const key = String(message.messageId || message.clientMessageId || message.timestamp);
        builtCounts.set(key, (builtCounts.get(key) ?? 0) + 1);
        const el = new FakeElement('DIV');
        el.className = `msg ${message.role}`;
        el.dataset.messageIdentity = String(message.clientMessageId || message.timestamp || '');
        if (message.messageId) el.dataset.assistantMessageId = String(message.messageId);
        return el as unknown as HTMLElement;
      },
      observeRect: (_inst, cb) => { cb({ width: 800, height: 500 }); },
      observeOffset: (_inst, cb) => {
        offsetCb = cb;
        cb(container.scrollTop, false);
      },
      scrollToFn: (offset) => {
        container.scrollTop = offset;
        offsetCb?.(offset, false);
      },
      initialRect: { width: 800, height: 500 },
      overscan: 4,
      gap: 10,
    });

    const messages = makeMessages(250);
    messages[249] = { ...messages[249], content: '正在生成中…', status: 'streaming' };
    list.setMessages('sess-1', messages, { reuseSession: false, scrollToEnd: true });

    // 1) 250 条消息冷开直达尾部窗口：仅挂载视口附近极少节点，绝不白白构建顶部 #0！
    assert.equal(list.getMessageCount(), 250);
    assert.ok(list.getMountedItemCount() > 0 && list.getMountedItemCount() < 30,
      `expected small mounted window, got ${list.getMountedItemCount()}`);
    assert.equal(builtCounts.get('user-0') ?? 0, 0, '冷开 scrollToEnd 时不应浪费构建顶部第 0 条消息');
    assert.equal(list.getOldestMessageIdentity(), 'user-0');
    assert.equal(list.getLastMessageIdentity(), messages[249].timestamp);

    const unchangedPrevEl = list.getElementByIndex(248);
    assert.ok(unchangedPrevEl);
    const prevBuildsFor248 = builtCounts.get('user-248') ?? 0;

    // 2) 终态快照只改动最后一条（#249 streaming -> completed，正文不变也要触发指纹变化与原位替换）
    const completed = messages.slice();
    completed[249] = { ...completed[249], status: 'completed' };
    assert.notEqual(
      createSingleMessageFingerprint(messages[249]),
      createSingleMessageFingerprint(completed[249]),
      '仅 status 从 streaming 变 completed 时指纹必须变化',
    );
    const { itemFingerprints } = createMessageFingerprints(completed);
    list.setMessages('sess-1', completed, { reuseSession: true, itemFingerprints });

    assert.equal(list.getElementByIndex(248), unchangedPrevEl, '未变历史消息 DOM 节点必须原样保留');
    assert.equal(builtCounts.get('user-248'), prevBuildsFor248);
    assert.equal(builtCounts.get('assist-249'), 2, '仅变化的末尾气泡应原地替换');

    // 3) 固定保活包含活跃问答卡片的旧助手消息 #3，即使视口仍在末尾 #249 也保持挂载。
    list.setPinnedAssistantMessageIds(['assist-3']);
    assert.ok(list.getElementByIndex(3), '活跃问答卡片消息必须保活不被虚拟卸载');

    // 4) 大纲按索引跳转到历史消息 #10：异步 scroll 驱动后触发 onReady 且 getMountedElementsInOrder 保持逻辑升序。
    let readyEl: HTMLElement | null = null;
    const jumped = list.scrollToIndex(10, 'center', (el) => { readyEl = el; });
    assert.ok(jumped);
    assert.equal(readyEl, jumped);
    assert.equal(list.getElementByIndex(10), jumped);
    const orderedIds = list.getMountedElementsInOrder().map(el => el.dataset.messageIdentity || el.dataset.assistantMessageId);
    assert.ok(orderedIds.length > 0 && orderedIds[0] !== 'user-248', '挂载序返回应按逻辑索引升序排列');

    // 5) 头部前置加载 20 条更早历史：逻辑总数变为 270，自动去重。
    const older = makeMessages(20, 1000);
    const prependRes = list.prependMessages([...older, messages[0]]);
    assert.equal(prependRes.prependedCount, 20);
    assert.equal(prependRes.skippedCount, 1);
    assert.equal(list.getMessageCount(), 270);
    assert.equal(list.getOldestMessageIdentity(), 'user-1000');
  } finally {
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('prependMessages 在真实浏览器的 scrollHeight 上限夹断下先撑开舞台再补偿偏移，且大纲离屏跳转在异步 scroll 后触发 onReady', () => {
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { createElement: (tag: string) => new FakeElement(tag.toUpperCase()) },
    });

    const container = new FakeElement('ROOT');
    let offsetCb: ((offset: number, isScrolling: boolean) => void) | null = null;
    let pendingAsyncOffset: number | null = null;
    let clampedDuringPrepend = false;

    const list = new VirtualMessageList({
      getScrollElement: () => container as unknown as HTMLElement,
      buildMessageElement: (message) => {
        const el = new FakeElement('DIV');
        el.className = `msg ${message.role}`;
        el.dataset.messageIdentity = String(message.clientMessageId || message.timestamp || '');
        if (message.messageId) el.dataset.assistantMessageId = String(message.messageId);
        return el as unknown as HTMLElement;
      },
      observeRect: (_inst, cb) => { cb({ width: 800, height: 500 }); },
      observeOffset: (_inst, cb) => {
        offsetCb = cb;
        cb(container.scrollTop, false);
      },
      // 模拟真实浏览器行为：1) scrollTop 严格被当前 scrollHeight - clientHeight 夹断；2) scroll 事件异步派发。
      scrollToFn: (offset) => {
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        if (offset > maxScroll) clampedDuringPrepend = true;
        const applied = Math.max(0, Math.min(offset, maxScroll));
        container.scrollTop = applied;
        pendingAsyncOffset = applied;
      },
      initialRect: { width: 800, height: 500 },
      overscan: 2,
      gap: 10,
    });

    const initial = makeMessages(40);
    list.setMessages('sess-clamp', initial, { reuseSession: false, scrollToEnd: false, followOnAppend: false });
    // 先把滚动位置放在靠近旧列表底部（距离上限 < 200px），若 prepend 前未先撑开舞台高度，补偿后的 offset 必被夹断！
    const maxBefore = Math.max(0, container.scrollHeight - container.clientHeight);
    container.scrollTop = maxBefore;
    offsetCb?.(maxBefore, false);
    clampedDuringPrepend = false;

    const older = makeMessages(20, 500);
    const res = list.prependMessages(older, { preserveScroll: true });
    assert.equal(res.prependedCount, 20);
    assert.equal(clampedDuringPrepend, false, 'prependMessages 必须先撑开舞台高度再补偿 scrollTop，绝不可被旧高度夹断');
    assert.ok(container.scrollTop > maxBefore, '前置插入 20 条历史后 scrollTop 应向后增长以保持阅读锚点');

    // 模拟离屏大纲跳转：scrollToIndex 同步返回 null，异步 scroll 事件到达后 syncDom 挂载目标并触发 onReady
    const readyTargets: HTMLElement[] = [];
    const syncHit = list.scrollToIndex(2, 'center', (el) => { readyTargets.push(el); });
    assert.equal(syncHit, null, '真实异步 scroll 到达前离屏目标尚未挂载');
    assert.equal(readyTargets.length, 0);
    assert.ok(pendingAsyncOffset !== null);
    offsetCb?.(pendingAsyncOffset, false);
    assert.equal(readyTargets.length, 1, '异步 scroll 挂载目标行后必须触发大纲高亮 onReady 回调');
    assert.equal(readyTargets[0].dataset.messageIdentity, 'user-502');
  } finally {
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('非贴底态收到头部暴涨快照（12->55）仍通过常驻 anchorTo=end 保持阅读锚点，且 Item-Key 跨会话重建不夹断到 0', () => {
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { createElement: (tag: string) => new FakeElement(tag.toUpperCase()) },
    });

    const container = new FakeElement('ROOT');
    let offsetCb: ((offset: number, isScrolling: boolean) => void) | null = null;
    const list = new VirtualMessageList({
      getScrollElement: () => container as unknown as HTMLElement,
      buildMessageElement: (message) => {
        const el = new FakeElement('DIV');
        el.className = `msg ${message.role}`;
        el.dataset.messageIdentity = String(message.clientMessageId || message.timestamp || '');
        if (message.messageId) el.dataset.assistantMessageId = String(message.messageId);
        return el as unknown as HTMLElement;
      },
      observeRect: (_inst, cb) => { cb({ width: 800, height: 500 }); },
      observeOffset: (_inst, cb) => {
        offsetCb = cb;
        cb(container.scrollTop, false);
      },
      scrollToFn: (offset) => {
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        const applied = Math.max(0, Math.min(offset, maxScroll));
        container.scrollTop = applied;
        offsetCb?.(applied, false);
      },
      initialRect: { width: 800, height: 500 },
      overscan: 3,
      gap: 10,
    });

    // 1) 初始只打开 12 条尾部窗口，用户停在非贴底阅读位置（距底 > 160px）
    const full55 = makeMessages(55);
    const tail12 = full55.slice(43);
    list.setMessages('sess-145d', tail12, { reuseSession: false, scrollToEnd: true, followOnAppend: true });
    list.setFollowBottom(false);
    const readOffset = Math.max(0, container.scrollHeight - container.clientHeight - 220);
    container.scrollTop = readOffset;
    offsetCb?.(readOffset, false);
    const anchorBefore = list.getScrollAnchor(container as unknown as HTMLElement);
    assert.ok(anchorBefore, '应能采集当前阅读锚点');

    // 2) 同会话快照突然在头部补进 43 条旧消息（12 -> 55）：scrollTop 必须自动向后补偿，绝不掉回旧历史！
    const scrollTopBefore = container.scrollTop;
    list.setMessages('sess-145d', full55, { reuseSession: true, scrollToEnd: false, followOnAppend: false });
    assert.ok(container.scrollTop > scrollTopBefore + 2000, '头部新增 43 条历史后 scrollTop 必须同步向后补偿');
    const anchorAfter = list.getScrollAnchor(container as unknown as HTMLElement);
    assert.equal(anchorAfter?.key, anchorBefore.key, '头部暴涨后视口必须仍锚定在原先阅读的那条消息');

    // 3) 跨会话切回（reuseSession: false）按 preserveAnchor 恢复：即便传入一个远大于总高度的假 bottomOffset，也不得夹断到 0！
    list.setMessages('sess-145d', full55, {
      reuseSession: false,
      scrollToEnd: false,
      followOnAppend: false,
      preserveAnchor: anchorBefore,
      preserveBottomOffset: 999_999,
    });
    assert.ok(container.scrollTop > 1000, '按 Item-Key 恢复绝不可被过期 bottomOffset 夹断回 0');
    assert.equal(list.getScrollAnchor(container as unknown as HTMLElement)?.key, anchorBefore.key);
  } finally {
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('detachTailAssistantToLiveFlow 仅允许抽离 status=streaming 尾部助手，并防止发送新消息时把旧回复搬到新用户气泡下方', async () => {
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevHTMLElement = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  const prevCaf = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
  try {
    const container = new FakeElement('ROOT');
    container.id = 'messages';
    const findById = (root: FakeElement, id: string): FakeElement | null => {
      if (root.id === id) return root;
      for (const child of root.children) {
        const hit = findById(child, id);
        if (hit) return hit;
      }
      return null;
    };
    const fakeStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: '127.0.0.1:8002', origin: 'http://127.0.0.1:8002', pathname: '/', search: '' } });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: fakeStorage });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: globalThis.location,
        localStorage: fakeStorage,
        addEventListener: () => {},
        removeEventListener: () => {},
        matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
        requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
        cancelAnimationFrame: () => {},
      },
    });
    Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: (cb: () => void) => { cb(); return 1; } });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, value: () => {} });
    Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: FakeElement });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
        getElementById: (id: string) => findById(container, id),
        querySelector: (selector: string) => {
          if (selector === '#streaming-msg .msg-bubble') {
            const streaming = findById(container, 'streaming-msg');
            return streaming?.querySelector('.msg-bubble') ?? null;
          }
          return null;
        },
        querySelectorAll: () => [],
      },
    });

    const { ensureStreamingPlaceholderVisible, startGenerating } = await import('../../src/ui/chat/streaming');

    let offsetCb: ((offset: number, isScrolling: boolean) => void) | null = null;
    const list = new VirtualMessageList({
      getScrollElement: () => container as unknown as HTMLElement,
      buildMessageElement: (message) => {
        const el = new FakeElement('DIV');
        el.className = `msg ${message.role}`;
        el.textContent = message.content;
        el.dataset.messageIdentity = String(message.clientMessageId || message.timestamp || '');
        if (message.messageId) el.dataset.assistantMessageId = String(message.messageId);
        const bubble = new FakeElement('DIV');
        bubble.className = 'msg-bubble';
        bubble.textContent = message.content;
        el.appendChild(bubble);
        return el as unknown as HTMLElement;
      },
      observeRect: (_inst, cb) => { cb({ width: 800, height: 500 }); },
      observeOffset: (_inst, cb) => { offsetCb = cb; cb(container.scrollTop, false); },
      scrollToFn: (offset) => { container.scrollTop = offset; offsetCb?.(offset, false); },
      initialRect: { width: 800, height: 500 },
    });
    registerVirtualMessageList(list);

    // 1) 已终态回复绝不能被 detachTailAssistantToLiveFlow 抽离
    const completedHistory: ChatMessage[] = [
      { role: 'user', clientMessageId: 'u-1', timestamp: '2026-12-08T12:45:00.000Z', content: '提交所有修改并推送' },
      { role: 'assistant', messageId: 'a-1', timestamp: '2026-12-08T12:46:32.000Z', content: '已提交并推送到远端 origin/dev', status: 'completed' },
    ];
    list.setMessages('sess-order', completedHistory, { reuseSession: false, scrollToEnd: true });
    assert.equal(list.detachTailAssistantToLiveFlow(), null, '已终态历史助手消息不得被抽离');
    assert.equal(list.getMessageCount(), 2);

    // 2) 用户发送 "hi" 后立即 startGenerating('user_send')：旧回复留在虚拟列表内（hi 上方），新 #streaming-msg 位于 hi 下方
    const userHi = new FakeElement('DIV');
    userHi.className = 'msg user';
    userHi.textContent = 'hi';
    userHi.dataset.messageIdentity = 'u-hi';
    container.appendChild(userHi);

    startGenerating('user_send');

    assert.equal(list.getMessageCount(), 2, '旧完成回复必须保留在虚拟列表内，不被抽离到 hi 下方');
    assert.equal(container.children.length, 3, '顺序应为 [虚拟列表, hi 用户气泡, 新建 #streaming-msg]');
    assert.equal(container.children[0].className, 'messages-virtual-list');
    assert.equal(container.children[1], userHi);
    assert.equal(container.children[2].id, 'streaming-msg');
    assert.equal(container.children[2].dataset.freshStreamingPlaceholder, 'true');

    // 3) 即使尾部有 status=streaming，但后面已有新发用户气泡（非虚拟舞台作末尾子节点）时，也不得抽离并颠倒顺序
    container.children[2].remove();
    const streamingThenUser: ChatMessage[] = [
      completedHistory[0],
      { ...completedHistory[1], status: 'streaming' },
    ];
    list.setMessages('sess-order', streamingThenUser, { reuseSession: true });
    container.appendChild(userHi);
    ensureStreamingPlaceholderVisible();
    assert.equal(list.getMessageCount(), 2, '虚拟舞台之后存在新用户气泡时不得把虚拟尾部搬到其后');
    assert.equal(container.children[1], userHi);
    assert.equal(container.children[2].id, 'streaming-msg');

    // 4) 当 #messages 末尾就是虚拟舞台且最后一条为 status=streaming 时，允许无缝接管为 #streaming-msg 并失效旧快照指纹
    const { sessionState } = await import('../../src/state');
    const prevCurrentSessionId = sessionState.currentSessionId;
    try {
      sessionState.currentSessionId = 'other-session';
      assert.equal(list.detachTailAssistantToLiveFlow(sessionState.currentSessionId), null, '跨会话不得抽离旧会话尾部气泡');
      sessionState.currentSessionId = 'sess-order';
      container.dataset.renderSnapshotKey = 'stale-key';
      container.children[2].remove();
      userHi.remove();
      ensureStreamingPlaceholderVisible();
      assert.equal(list.getMessageCount(), 1, '尾部运行中助手消息应被移出虚拟列表交由常规流续写');
      assert.equal(container.children.length, 2);
      assert.equal(container.children[1].id, 'streaming-msg');
      assert.equal(container.children[1].dataset.assistantMessageId, 'a-1');
      assert.equal(container.dataset.renderSnapshotKey, undefined, '抽离后必须清理旧 renderSnapshotKey');
    } finally {
      sessionState.currentSessionId = prevCurrentSessionId;
    }
  } finally {
    registerVirtualMessageList(null);
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else Reflect.deleteProperty(globalThis, 'document');
    if (prevHTMLElement) Object.defineProperty(globalThis, 'HTMLElement', prevHTMLElement);
    else Reflect.deleteProperty(globalThis, 'HTMLElement');
    if (prevLocation) Object.defineProperty(globalThis, 'location', prevLocation);
    else Reflect.deleteProperty(globalThis, 'location');
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (prevLocalStorage) Object.defineProperty(globalThis, 'localStorage', prevLocalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    if (prevRaf) Object.defineProperty(globalThis, 'requestAnimationFrame', prevRaf);
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
    if (prevCaf) Object.defineProperty(globalThis, 'cancelAnimationFrame', prevCaf);
    else Reflect.deleteProperty(globalThis, 'cancelAnimationFrame');
  }
});

test('reconcileVirtualRows 在同会话增量更新时原位自愈脱离 DOM 的挂载行，无需销毁重建虚拟器', () => {
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { createElement: (tag: string) => new FakeElement(tag.toUpperCase()) },
    });

    const container = new FakeElement('ROOT');
    let offsetCb: ((offset: number, isScrolling: boolean) => void) | null = null;
    const list = new VirtualMessageList({
      getScrollElement: () => container as unknown as HTMLElement,
      buildMessageElement: (message) => {
        const el = new FakeElement('DIV');
        el.className = `msg ${message.role}`;
        el.dataset.messageIdentity = String(message.clientMessageId || message.timestamp || '');
        if (message.messageId) el.dataset.assistantMessageId = String(message.messageId);
        return el as unknown as HTMLElement;
      },
      observeRect: (_inst, cb) => { cb({ width: 800, height: 500 }); },
      observeOffset: (_inst, cb) => { offsetCb = cb; cb(container.scrollTop, false); },
      scrollToFn: (offset) => { container.scrollTop = offset; offsetCb?.(offset, false); },
      initialRect: { width: 800, height: 500 },
      overscan: 4,
      gap: 10,
    });

    const messages = makeMessages(12);
    list.setMessages('sess-heal', messages, { reuseSession: false, scrollToEnd: true });
    const stageBefore = container.children[0];
    const userElBefore = list.getElementByIndex(10) as unknown as FakeElement | null;
    assert.ok(userElBefore);
    assert.equal(userElBefore.isConnected, true);

    // 模拟外部异常将已挂载用户消息节点从 DOM 中移除（recover-missing-user 场景）
    userElBefore.remove();
    assert.equal(userElBefore.isConnected, false);
    assert.equal(list.hasDetachedMountedUserMessage(new Set(['user-10'])), true);

    // 同会话增量协调应保留同一虚拟舞台实例并原地重新挂载该行
    list.setMessages('sess-heal', messages, { reuseSession: true, followOnAppend: false });
    assert.equal(container.children[0], stageBefore, '同会话自愈不得销毁重建虚拟舞台');
    const healedEl = list.getElementByIndex(10) as unknown as FakeElement | null;
    assert.ok(healedEl);
    assert.equal(healedEl.isConnected, true, '脱离 DOM 的行必须被原地自愈重新挂载');
    assert.equal(list.hasDetachedMountedUserMessage(new Set(['user-10'])), false);
  } finally {
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});
