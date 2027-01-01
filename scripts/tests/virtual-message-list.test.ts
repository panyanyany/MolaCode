import assert from 'node:assert/strict';
import test from 'node:test';
import type { Virtualizer } from '@tanstack/virtual-core';
import { VirtualMessageList, buildMessageKeys } from '../../src/ui/chat/virtual-message-list';
import { reconcileVirtualRows, type MountedVirtualRow } from '../../src/ui/chat/virtual-message-dom';
import { registerVirtualMessageList } from '../../src/ui/chat/virtual-list-registry';
import { createMessageFingerprints, createSingleMessageFingerprint } from '../../src/ui/chat/render-performance-policy';
import type { ChatMessage } from '../../src/ui/chat/types';

function datasetKeyFromAttribute(name: string): string {
  return name.slice(5).replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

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
  private readonly listeners = new Map<string, () => void>();

  constructor(public readonly tagName = 'DIV') {}

  get attributes(): Array<{ name: string; value: string }> {
    const attrs: Array<{ name: string; value: string }> = [];
    if (this.id) attrs.push({ name: 'id', value: this.id });
    for (const [key, value] of Object.entries(this.dataset)) {
      attrs.push({ name: `data-${key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`, value });
    }
    return attrs;
  }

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
    } else if (value.includes('error-dismiss-btn')) {
      const button = new FakeElement('BUTTON');
      button.className = 'error-dismiss-btn';
      this.appendChild(button);
    }
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: FakeElement, reference: FakeElement | null): FakeElement {
    if (child.parentElement) child.remove();
    const index = reference ? this.children.indexOf(reference) : -1;
    child.parentElement = this;
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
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

  getAttributeNames(): string[] { return this.attributes.map(attr => attr.name); }
  hasAttribute(name: string): boolean { return this.getAttribute(name) !== null; }
  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    for (const child of nodes) this.appendChild(child);
  }
  get childNodes(): FakeElement[] { return this.children; }

  querySelector(selector: string): FakeElement | null {
    const match = (el: FakeElement): boolean => {
      if (selector === '.history-banner') return el.classList.contains('history-banner');
      if (selector === '.welcome-msg') return el.classList.contains('welcome-msg');
      if (selector === '.msg-meta-left') return el.classList.contains('msg-meta-left');
      if (selector === '.msg-bubble') return el.classList.contains('msg-bubble');
      if (selector === '.msg-segment-pending') return el.classList.contains('msg-segment-pending');
      if (selector === '.error-dismiss-btn') return el.classList.contains('error-dismiss-btn');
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

  addEventListener(type: string, callback?: () => void): void {
    if (callback) this.listeners.set(type, callback);
  }
  click(): void { this.listeners.get('click')?.(); }
  removeEventListener(): void {}

  removeAttribute(name: string): void {
    if (name === 'id') this.id = '';
    else if (name.startsWith('data-')) delete this.dataset[datasetKeyFromAttribute(name)];
  }

  getAttribute(name: string): string | null {
    if (name === 'id') return this.id || null;
    if (!name.startsWith('data-')) return null;
    return this.dataset[datasetKeyFromAttribute(name)] ?? null;
  }

  setAttribute(name: string, value: string): void {
    if (name === 'id') this.id = value;
    else if (name.startsWith('data-')) this.dataset[datasetKeyFromAttribute(name)] = value;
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

test('批量挂载连续前置行时保持真实 DOM 顺序并保留已挂载行节点', () => {
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { createElement: (tag: string) => new FakeElement(tag.toUpperCase()) },
    });
    const root = new FakeElement('ROOT');
    const listEl = new FakeElement('DIV');
    root.appendChild(listEl);
    const mountedRows = new Map<string, MountedVirtualRow>();
    for (const index of [2, 3]) {
      const key = `k${index}`;
      const wrapper = new FakeElement('DIV');
      wrapper.dataset.virtualKey = key;
      const messageEl = new FakeElement('DIV');
      wrapper.appendChild(messageEl);
      listEl.appendChild(wrapper);
      mountedRows.set(key, {
        key, index, fingerprint: `f${index}`, wrapper,
        messageEl,
      });
    }
    const row2 = mountedRows.get('k2');
    const row3 = mountedRows.get('k3');
    assert.ok(row2 && row3);
    const existing = [row2.wrapper, row3.wrapper];
    const messages = [0, 1, 2, 3].map((index) => ({ role: 'user', content: `m${index}` } as ChatMessage));
    const virtualItems = messages.map((_message, index) => ({ key: `k${index}`, index, start: index * 100 }));

    reconcileVirtualRows({
      virtualizer: { getTotalSize: () => 400, measureElement() {}, resizeItem() {} } as never,
      listEl: listEl as unknown as HTMLElement,
      virtualItems: virtualItems as never,
      messages,
      itemFingerprints: messages.map((_message, index) => `f${index}`),
      mountedRows,
      buildMessageElement: () => new FakeElement('DIV') as unknown as HTMLElement,
    });

    assert.deepEqual(listEl.children.map((wrapper) => wrapper.dataset.virtualKey), ['k0', 'k1', 'k2', 'k3']);
    assert.equal(listEl.children[2], existing[0], '原有第 2 行节点不应被搬动或重建');
    assert.equal(listEl.children[3], existing[1], '原有第 3 行节点不应被搬动或重建');
  } finally {
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('分段回复间追加用户消息后按终态顺序移动复用行并保留节点身份', () => {
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { createElement: (tag: string) => new FakeElement(tag.toUpperCase()) },
    });
    const root = new FakeElement('ROOT');
    const listEl = new FakeElement('DIV');
    root.appendChild(listEl);
    const mountedRows = new Map<string, MountedVirtualRow>();
    const keys = ['origin', 'reply-first', 'appended-user', 'reply-last'];
    const streamingMessages = keys.map((key, index) => ({ role: index === 0 || index === 2 ? 'user' : 'assistant', content: key } as ChatMessage));
    const fingerprints = keys.map(key => `f:${key}`);
    const virtualizer = { getTotalSize: () => 400, measureElement() {}, resizeItem() {} } as never;
    const buildMessageElement = () => new FakeElement('DIV') as unknown as HTMLElement;

    const reconcile = (orderedKeys: string[]) => {
      const messages = orderedKeys.map(key => streamingMessages[keys.indexOf(key)]);
      reconcileVirtualRows({
        virtualizer,
        listEl: listEl as unknown as HTMLElement,
        virtualItems: orderedKeys.map((key, index) => ({ key, index, start: index * 100 })) as never,
        messages,
        itemFingerprints: orderedKeys.map(key => fingerprints[keys.indexOf(key)]),
        mountedRows,
        buildMessageElement,
      });
    };

    // 流式阶段先按回复首段、追加输入、回复末段的到达顺序挂载。
    reconcile(keys);
    const originalWrappers = new Map(keys.map(key => [key, mountedRows.get(key)?.wrapper]));
    const originalMessages = new Map(keys.map(key => [key, mountedRows.get(key)?.messageEl]));

    // 终态快照将追加输入排到回复首段之前，检查实际 DOM 顺序及复用身份。
    const terminalOrder = ['origin', 'appended-user', 'reply-first', 'reply-last'];
    reconcile(terminalOrder);

    assert.deepEqual(listEl.children.map(wrapper => wrapper.dataset.virtualKey), terminalOrder);
    for (const key of keys) {
      assert.equal(mountedRows.get(key)?.wrapper, originalWrappers.get(key), `${key} 的包装节点应复用`);
      assert.equal(mountedRows.get(key)?.messageEl, originalMessages.get(key), `${key} 的消息节点应复用`);
    }
  } finally {
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('实时行书签按统一业务键跨会话重开，身份缺失时保留距底回退', () => {
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { createElement: (tag: string) => new FakeElement(tag.toUpperCase()) },
    });
    const container = new FakeElement('ROOT');
    container.clientHeight = 100;
    const list = new VirtualMessageList({
      getScrollElement: () => container as unknown as HTMLElement,
      buildMessageElement: () => new FakeElement('DIV') as unknown as HTMLElement,
      observeRect: (_instance, callback) => callback({ width: 800, height: 100 }),
      observeOffset: (_instance, callback) => callback(container.scrollTop, false),
      scrollToFn: (offset) => { container.scrollTop = offset; },
      initialRect: { width: 800, height: 100 },
      overscan: 0,
    });
    list.setMessages('bookmark-session', [{
      role: 'user', clientMessageId: 'confirmed-user', timestamp: '2026-12-18T12:00:00.000Z', content: 'confirmed',
    }], { reuseSession: false, scrollToEnd: true });
    list.appendLiveMessage('bookmark-session', {
      role: 'user', clientMessageId: 'optimistic-user', timestamp: '2026-12-18T12:01:00.000Z', content: 'pending',
    }, new FakeElement('DIV') as unknown as HTMLElement);
    list.scrollToBottom();
    const bookmark = list.getScrollAnchor();
    assert.equal(bookmark?.key, 'id:user:optimistic-user');

    const reopened = new VirtualMessageList({
      getScrollElement: () => container as unknown as HTMLElement,
      buildMessageElement: () => new FakeElement('DIV') as unknown as HTMLElement,
      observeRect: (_instance, callback) => callback({ width: 800, height: 100 }),
      observeOffset: (_instance, callback) => callback(container.scrollTop, false),
      scrollToFn: (offset) => { container.scrollTop = offset; },
      initialRect: { width: 800, height: 100 },
      overscan: 0,
    });
    reopened.setMessages('bookmark-session', [
      { role: 'user', clientMessageId: 'confirmed-user', timestamp: '2026-12-18T12:00:00.000Z', content: 'confirmed' },
      { role: 'user', clientMessageId: 'optimistic-user', timestamp: '2026-12-18T12:01:00.000Z', content: 'pending' },
    ], { reuseSession: false, scrollToEnd: false, preserveAnchor: bookmark });
    assert.equal(reopened.getScrollAnchor()?.key, 'id:user:optimistic-user');

    reopened.appendLiveMessage('bookmark-session', { role: 'system', content: 'unstable live row' }, new FakeElement('DIV') as unknown as HTMLElement);
    reopened.scrollToBottom();
    assert.equal(reopened.getScrollAnchor(), null, '无稳定身份的活行不保存无法重建的 live key');
  } finally {
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('错误提示沿用已挂载会话归属并保留其可见 DOM 行', async () => {
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  let registered = false;
  let oldSessionId: string | null = null;
  let stateModule: typeof import('../../src/state') | null = null;
  try {
    let container = new FakeElement('ROOT');
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        readyState: 'loading',
        createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
        getElementById: () => container,
        addEventListener() {},
      },
    });
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: 'localhost' } });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
    Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: () => 1 });
    const { appendError } = await import('../../src/ui/chat/errors');
    stateModule = await import('../../src/state');
    const { sessionState } = stateModule;
    oldSessionId = sessionState.currentSessionId;
    sessionState.currentSessionId = null;
    const makeList = (stage: FakeElement) => new VirtualMessageList({
      getScrollElement: () => stage as unknown as HTMLElement,
      buildMessageElement: () => new FakeElement('DIV') as unknown as HTMLElement,
      observeRect: (_instance, callback) => callback({ width: 800, height: 500 }),
      observeOffset: (_instance, callback) => callback(stage.scrollTop, false),
      scrollToFn: (offset) => { stage.scrollTop = offset; },
      initialRect: { width: 800, height: 500 },
    });

    // 首页和空会话虽已注册列表，但列表未激活；错误提示应沿用普通 DOM 插入和关闭路径。
    const homeEntry = new FakeElement('DIV');
    homeEntry.className = 'project-home-entry';
    container.appendChild(homeEntry);
    registerVirtualMessageList(makeList(container));
    registered = true;
    appendError('home load issue');
    const homeError = container.children.find((child) => child.className.includes('error-msg'));
    assert.ok(homeError?.isConnected);
    assert.equal(container.children[0], homeEntry, '首页项目入口节点应保持原位');
    homeError?.querySelector('.error-dismiss-btn')?.click();
    assert.equal(homeEntry.isConnected, true, '关闭首页错误不能移除首页入口');
    assert.equal(container.children.includes(homeError as unknown as FakeElement), false);
    registerVirtualMessageList(null);
    registered = false;

    container = new FakeElement('ROOT');
    registerVirtualMessageList(makeList(container));
    registered = true;
    appendError('empty session issue');
    const emptyError = container.children.find((child) => child.className.includes('error-msg'));
    assert.ok(emptyError?.isConnected);
    assert.equal(container.children.some((child) => child.className === 'messages-virtual-list'), false,
      '空会话错误不应创建虚拟舞台');
    emptyError?.querySelector('.error-dismiss-btn')?.click();
    assert.equal(container.children.length, 0, '关闭空会话错误后应回到真正空容器');
    registerVirtualMessageList(null);
    registered = false;

    container = new FakeElement('ROOT');
    const list = makeList(container);
    list.setMessages('visible-session', [{ role: 'user', clientMessageId: 'visible-user', content: 'existing' }], {
      reuseSession: false, scrollToEnd: true,
    });
    const existingRow = list.getElementByIndex(0);
    assert.ok(existingRow && existingRow.isConnected, '前置条件：现有消息节点已挂载');
    registerVirtualMessageList(list);
    registered = true;

    appendError('temporary load issue');

    assert.equal(list.getSessionId(), 'visible-session');
    assert.equal(list.getElementByIndex(0), existingRow, '提示追加不得重建或移除当前可见消息节点');
    const errorRow = list.getElementByIndex(1);
    assert.ok(errorRow);
    errorRow.querySelector('.error-dismiss-btn')?.click();
    assert.equal(list.getSessionId(), 'visible-session', '关闭提示不得切换消息列表归属');
    assert.equal(list.getElementByIndex(0), existingRow, '关闭提示应保留原消息 DOM 节点');
  } finally {
    if (registered) registerVirtualMessageList(null);
    if (stateModule) stateModule.sessionState.currentSessionId = oldSessionId;
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else Reflect.deleteProperty(globalThis, 'document');
    if (prevLocation) Object.defineProperty(globalThis, 'location', prevLocation);
    else Reflect.deleteProperty(globalThis, 'location');
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    if (prevRaf) Object.defineProperty(globalThis, 'requestAnimationFrame', prevRaf);
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
  }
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

test('每代虚拟器回调固定消息与 key 快照，覆盖两条历史前插、等长替换和实时行插入移除', () => {
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { createElement: (tag: string) => new FakeElement(tag.toUpperCase()) },
    });
    const container = new FakeElement('ROOT');
    let instance: Virtualizer<HTMLElement, HTMLElement> | null = null;
    const list = new VirtualMessageList({
      getScrollElement: () => container as unknown as HTMLElement,
      buildMessageElement: () => new FakeElement('DIV') as unknown as HTMLElement,
      observeRect: (virtualizer, callback) => {
        instance = virtualizer;
        callback({ width: 800, height: 500 });
      },
      observeOffset: (_virtualizer, callback) => callback(container.scrollTop, false),
      scrollToFn: (offset) => { container.scrollTop = offset; },
      initialRect: { width: 800, height: 500 },
      overscan: 0,
      gap: 10,
    });

    const initial = makeMessages(2);
    list.setMessages('snapshot-session', initial, { reuseSession: false, scrollToEnd: false });
    const virtualizer = instance as Virtualizer<HTMLElement, HTMLElement>;
    const firstOptions = virtualizer.options;
    const firstKey = firstOptions.getItemKey(0);
    const firstEstimate = firstOptions.estimateSize(0);

    const older = makeMessages(24, 1000);
    list.prependMessages(older);
    const afterPrependOptions = virtualizer.options;
    assert.equal(list.getMessageCount(), 26);
    assert.equal(afterPrependOptions.getItemKey(24), firstKey, '前插后旧消息应保持原 key');
    assert.equal(firstOptions.getItemKey(0), firstKey, '前插不能改写旧回调的第 0 条身份');
    assert.equal(firstOptions.estimateSize(0), firstEstimate, '前插不能改写旧回调的消息估高对象');

    const replacement = makeMessages(26, 2000);
    list.setMessages('snapshot-session', replacement, { reuseSession: true, scrollToEnd: false });
    const beforeLiveOptions = virtualizer.options;
    const replacedKey = beforeLiveOptions.getItemKey(0);
    const livePredecessorKey = beforeLiveOptions.getItemKey(25);
    const rangeBeforeLive = beforeLiveOptions.rangeExtractor({ startIndex: 0, endIndex: 2, overscan: 0, count: 26 });
    assert.notEqual(replacedKey, firstOptions.getItemKey(0), '等长换列表也必须生成新的回调快照');
    assert.equal(firstOptions.getItemKey(0), firstKey, '等长换列表不能修改之前的 key 闭包');

    const liveElement = new FakeElement('DIV') as unknown as HTMLElement;
    list.appendLiveMessage('snapshot-session', { role: 'assistant', content: 'stream', status: 'streaming' }, liveElement);
    const withLiveOptions = virtualizer.options;
    const liveKey = withLiveOptions.getItemKey(26);
    assert.equal(list.getMessageCount(), 27);
    assert.equal(beforeLiveOptions.count, 26);
    assert.equal(beforeLiveOptions.getItemKey(26), 26, '舊版 options 不應看見後續流式插入');
    assert.deepEqual(beforeLiveOptions.rangeExtractor({ startIndex: 0, endIndex: 2, overscan: 0, count: 26 }), rangeBeforeLive,
      '旧版 range 回调不能读到后来新增的实时行');
    assert.ok(withLiveOptions.rangeExtractor({ startIndex: 0, endIndex: 2, overscan: 0, count: 27 }).includes(26),
      '当前版 range 回调应保活其版本中的实时行');

    assert.equal(list.releaseLiveMessage(liveElement, true), true);
    assert.equal(list.getMessageCount(), 26);
    assert.equal(withLiveOptions.count, 27);
    assert.equal(withLiveOptions.getItemKey(26), liveKey, '删除实时行不能改写旧回调的 key');
    assert.ok(withLiveOptions.rangeExtractor({ startIndex: 0, endIndex: 2, overscan: 0, count: 27 }).includes(26),
      '旧版 range 回调在行被移除后仍读取原版实时行索引');
    assert.equal(virtualizer.options.getItemKey(25), livePredecessorKey, '移除流式行后前序消息仍保持原身份');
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

test('实时助手始终留在虚拟列表内，接管只允许同会话 streaming 尾项且不改变列表条数', async () => {
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevHTMLElement = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  const prevCaf = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
  let restoreSession: (() => void) | null = null;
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
        addEventListener() {},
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

    const { sessionState } = await import('../../src/state');
    const prevCurrentSessionId = sessionState.currentSessionId;
    restoreSession = () => { sessionState.currentSessionId = prevCurrentSessionId; };
    sessionState.currentSessionId = 'sess-order';

    // 1) 已终态回复不能被接管。
    const completedHistory: ChatMessage[] = [
      { role: 'user', clientMessageId: 'u-1', timestamp: '2026-12-08T12:45:00.000Z', content: '提交所有修改并推送' },
      { role: 'assistant', messageId: 'a-1', timestamp: '2026-12-08T12:46:32.000Z', content: '已提交并推送到远端 origin/dev', status: 'completed' },
    ];
    list.setMessages('sess-order', completedHistory, { reuseSession: false, scrollToEnd: true });
    assert.equal(list.adoptStreamingTail('sess-order'), null, '已终态历史助手消息不得被接管');
    assert.equal(list.getMessageCount(), 2);

    // 2) 用户发送 "hi" 后立即 startGenerating('user_send')：旧回复留在虚拟列表内（hi 上方），新 #streaming-msg 位于 hi 下方
    const userHi = new FakeElement('DIV');
    userHi.className = 'msg user';
    userHi.textContent = 'hi';
    userHi.dataset.messageIdentity = 'u-hi';
    container.appendChild(userHi);

    startGenerating('user_send');

    assert.equal(list.getMessageCount(), 3, '新流式助手应作为实时行进入虚拟列表');
    assert.equal(container.children.length, 2, '虚拟列表之外只保留测试中的独立用户节点');
    assert.equal(container.children[0].className, 'messages-virtual-list');
    assert.equal(container.children[1], userHi);
    assert.equal(findById(container, 'streaming-msg')?.dataset.freshStreamingPlaceholder, 'true');

    // 3) 即使尾部有 status=streaming，但后面已有新发用户气泡（非虚拟舞台作末尾子节点）时，也不得抽离并颠倒顺序
    const liveStreaming = findById(container, 'streaming-msg');
    assert.ok(liveStreaming);
    assert.match(liveStreaming.querySelector('.msg-meta-left')?.textContent || '', /等待中/);
    assert.equal(list.releaseLiveMessage(liveStreaming as unknown as HTMLElement, true), true);
    const streamingThenUser: ChatMessage[] = [
      completedHistory[0],
      { ...completedHistory[1], status: 'streaming' },
    ];
    list.setMessages('sess-order', streamingThenUser, { reuseSession: true });
    container.appendChild(userHi);
    ensureStreamingPlaceholderVisible();
    assert.equal(list.getMessageCount(), 2, '接管尾部流式助手时不得减少虚拟列表条数');
    assert.equal(container.children[1], userHi);
    const adopted = findById(container, 'streaming-msg');
    assert.ok(adopted, '接管的流式助手仍由虚拟列表挂载');

    // 4) 跨会话不能接管；同会话再次恢复仍保留原 DOM 与身份。
    try {
      sessionState.currentSessionId = 'other-session';
      assert.equal(list.adoptStreamingTail(sessionState.currentSessionId), null, '跨会话不得接管旧会话尾部气泡');
      sessionState.currentSessionId = 'sess-order';
      container.dataset.renderSnapshotKey = 'stale-key';
      adopted?.removeAttribute('id');
      userHi.remove();
      ensureStreamingPlaceholderVisible();
      assert.equal(list.getMessageCount(), 2, '原位接管不得改变列表条数');
      assert.equal(findById(container, 'streaming-msg'), adopted, '应复用虚拟列表内原助手节点');
      assert.equal(adopted?.dataset.assistantMessageId, 'a-1');
      assert.equal(container.dataset.renderSnapshotKey, undefined, '接管后必须失效旧快照指纹');
    } finally {
      sessionState.currentSessionId = prevCurrentSessionId;
    }
  } finally {
    restoreSession?.();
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

test('reconcileVirtualRows 内容替换和 live 助手终态接管保留行测量观察，不读取临时高度覆盖缓存', () => {
  const prevResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: class {} });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { createElement: (tag: string) => new FakeElement(tag.toUpperCase()) },
    });

    const listEl = new FakeElement('ROOT');
    const mountedRows = new Map<string, MountedVirtualRow>();
    const measureCalls: Array<HTMLElement | null> = [];
    const virtualizer = {
      getTotalSize: () => 300,
      measureElement: (element: HTMLElement | null) => { measureCalls.push(element); },
      resizeItem: () => assert.fail('自动测量中的行不能手动覆盖高度'),
    } as unknown as Virtualizer<HTMLElement, HTMLElement>;
    // 复用同一消息身份，只更新指纹和气泡正文。
    const render = (content: string) => reconcileVirtualRows({
      virtualizer, listEl: listEl as unknown as HTMLElement,
      virtualItems: [{ key: 'reply', index: 0, start: 0, size: 300, end: 300, lane: 0 }],
      messages: [{ role: 'assistant', messageId: 'a-1', content, status: 'completed' }],
      itemFingerprints: [content], mountedRows,
      buildMessageElement: () => {
        const element = new FakeElement('DIV');
        element.dataset.assistantMessageId = 'a-1';
        const body = element.appendChild(new FakeElement('DIV'));
        body.textContent = content;
        return element as unknown as HTMLElement;
      },
    });
    render('初稿');
    const row = mountedRows.get('reply');
    assert.ok(row);
    const { wrapper, messageEl: original } = row;
    Object.defineProperty(wrapper, 'offsetHeight', {
      get: () => assert.fail('替换正文时不能读取图片恢复前的临时高度'),
    });

    render('更新');
    assert.notEqual(row.messageEl, original);
    assert.equal(mountedRows.get('reply')?.wrapper, wrapper);
    const liveRoot = row.messageEl;
    liveRoot.id = 'streaming-msg';
    delete liveRoot.dataset.assistantMessageId;
    assert.equal(liveRoot.getAttribute('data-assistant-message-id'), null, '接管前原节点没有权威数据属性');
    row.live = true;
    render('完成');
    assert.equal(mountedRows.get('reply')?.wrapper, wrapper);
    assert.equal(row.messageEl, liveRoot);
    assert.equal(liveRoot.id, '', '接管时应清除临时 ID');
    assert.equal(liveRoot.getAttribute('data-assistant-message-id'), 'a-1', '接管时应同步新数据属性');
    assert.equal(liveRoot.childNodes[0].textContent, '完成');
    assert.deepEqual(measureCalls, [wrapper], '仅在初次挂载时注册测量');
  } finally {
    if (prevResizeObserver) Object.defineProperty(globalThis, 'ResizeObserver', prevResizeObserver);
    else Reflect.deleteProperty(globalThis, 'ResizeObserver');
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});
