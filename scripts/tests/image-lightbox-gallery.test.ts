import assert from 'node:assert/strict';
import test from 'node:test';

import { GeneratedImageCache, ImageExpiredError, type GeneratedImageAsset } from '../../src/ui/chat/generated-image-cache';
import {
  createLightboxWheelStepper,
  openImageLightbox,
  resolveLightboxKeyAction,
  type ImageLightboxItem,
} from '../../src/ui/chat/image-lightbox';
import {
  dedupeAskQuestionFallbackSegments,
  extractAssistantImageDescriptors,
  extractMarkdownImages,
} from '../../src/ui/chat/session-image-descriptors';
import type { ChatMessage } from '../../src/ui/chat/types';

class FakeElement {
  tagName: string;
  className = '';
  id = '';
  hidden = false;
  disabled = false;
  open = false;
  autofocus = false;
  textContent = '';
  title = '';
  type = '';
  decoding = '';
  src = '';
  alt = '';
  href = '';
  download = '';
  target = '';
  rel = '';
  scrollTop = 0;
  scrollLeft = 0;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  focused = false;
  naturalWidth = 800;
  naturalHeight = 600;
  listeners = new Map<string, Array<(event: any) => void>>();
  onerror: (() => void) | null = null;

  classList = {
    contains: (cls: string) => this.className.split(/\s+/).filter(Boolean).includes(cls),
    add: (...classes: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const c of classes) set.add(c);
      this.className = [...set].join(' ');
    },
    remove: (...classes: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const c of classes) set.delete(c);
      this.className = [...set].join(' ');
    },
  };

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get isConnected(): boolean {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.id === 'BODY' || cur.id === 'ROOT') return true;
      cur = cur.parent;
    }
    return false;
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'src') this.src = str;
    if (name === 'href') this.href = str;
    if (name === 'download') this.download = str;
    if (name === 'target') this.target = str;
    if (name === 'rel') this.rel = str;
  }

  getAttribute(name: string): string | null {
    if (name === 'src') return this.src ? this.src : (this.attrs.get('src') ?? null);
    if (name === 'href') return this.href ? this.href : (this.attrs.get('href') ?? null);
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'src') this.src = '';
    if (name === 'href') this.href = '';
    if (name === 'download') this.download = '';
    if (name === 'target') this.target = '';
    if (name === 'rel') this.rel = '';
  }

  getBoundingClientRect() {
    return { width: 400, height: 300, top: 0, left: 0, right: 400, bottom: 300 };
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }

  appendChild(node: FakeElement): FakeElement {
    this.append(node);
    return node;
  }

  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }

  focus(): void {
    this.focused = true;
  }

  showModal(): void {
    this.open = true;
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.dispatch('close', {});
  }

  addEventListener(type: string, fn: (event: any) => void, options?: { once?: boolean }): void {
    const wrapped = options?.once
      ? (event: any) => {
        this.removeEventListener(type, wrapped);
        fn(event);
      }
      : fn;
    const list = this.listeners.get(type) || [];
    list.push(wrapped);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (event: any) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(type, list.filter((item) => item !== fn));
  }

  dispatch(type: string, event: any): void {
    const list = [...(this.listeners.get(type) || [])];
    for (const fn of list) fn(event);
  }

  matches(selector: string): boolean {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
    return parts.some((part) => {
      if (part === '.image-lightbox[open]') return this.classList.contains('image-lightbox') && this.open;
      if (part === '[data-action]') return Boolean(this.dataset.action);
      const dataActionMatch = part.match(/^\[data-action="([^"]+)"\]$/);
      if (dataActionMatch) return this.dataset.action === dataActionMatch[1];
      if (part === 'a') return this.tagName === 'A';
      if (part === 'img.md-inline-image') return this.tagName === 'IMG' && this.classList.contains('md-inline-image');
      if (part.startsWith('.')) return this.classList.contains(part.slice(1));
      return this.tagName === part.toUpperCase();
    });
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function withFakeDom<T>(fn: (ctx: {
  body: FakeElement;
  dispatchDocKey: (event: Record<string, unknown>) => { prevented: boolean };
  getDocKeyListenerCount: () => number;
}) => T | Promise<T>): Promise<T> {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const body = new FakeElement('BODY');
  body.id = 'BODY';
  const docListeners = new Map<string, Array<(event: any) => void>>();
  const store = new Map<string, string>();

  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'https:', host: 'example.test' } });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, String(value)); },
      removeItem: (key: string) => { store.delete(key); },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      body,
      createElement: (tag: string) => new FakeElement(tag),
      addEventListener: (type: string, fn: (event: any) => void) => {
        const list = docListeners.get(type) || [];
        list.push(fn);
        docListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: (event: any) => void) => {
        const list = docListeners.get(type);
        if (!list) return;
        docListeners.set(type, list.filter((item) => item !== fn));
      },
      querySelector: (selector: string) => body.querySelector(selector),
      querySelectorAll: (selector: string) => body.querySelectorAll(selector),
      getElementById: (id: string) => {
        const walk = (el: FakeElement): FakeElement | null => {
          if (el.id === id) return el;
          for (const child of el.children) {
            const hit = walk(child);
            if (hit) return hit;
          }
          return null;
        };
        return walk(body);
      },
    },
  });

  const dispatchDocKey = (raw: Record<string, unknown>) => {
    let prevented = false;
    const event = {
      ...raw,
      preventDefault() { prevented = true; },
    };
    for (const fn of [...(docListeners.get('keydown') || [])]) fn(event);
    return { prevented };
  };

  return Promise.resolve(fn({
    body,
    dispatchDocKey,
    getDocKeyListenerCount: () => (docListeners.get('keydown') || []).length,
  })).finally(() => {
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (prevLocation) Object.defineProperty(globalThis, 'location', prevLocation);
    else Reflect.deleteProperty(globalThis, 'location');
    if (prevLocalStorage) Object.defineProperty(globalThis, 'localStorage', prevLocalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('extractMarkdownImages 覆盖外链、data URI、本地、链接预览、去重、代码块排除、表格引用与参考链接', () => {
  const md = [
    '![外链图](https://example.com/a.png "t1")',
    '![内联data](data:image/png;base64,iVBORw0KGgo=)',
    '[![外链套图](https://example.com/wrapped.png)](https://example.com)',
    '![本地图](file:///tmp/c.png "本地标题")',
    '![沙箱图](sandbox:/mnt/data/d.webp)',
    '![相对图](./shots/rel.jpg)',
    '[![本地套图](file:///tmp/dup.png)](file:///tmp/dup.png)',
    '[自动预览](file:///tmp/link.png)',
    '[带行号排除](file:///tmp/line.png#L10)',
    '[代码文件](file:///tmp/app.ts)',
    '`![行内代码](https://example.com/code.png)`',
    '```md',
    '![围栏代码](https://example.com/fence.png)',
    '```',
    '<img src="https://example.com/html.png">',
    '',
    '| 表头 |',
    '| --- |',
    '| ![表格图](https://example.com/table.png) |',
    '',
    '> - ![引用图](<file:///tmp/my quote.png>)',
    '',
    '![参考图][ref-key]',
    '',
    '![实体图](file:///tmp/a&amp;b.png "图 &amp; 注")',
    '',
    '[![无效内图](javascript:alert(1))](file:///tmp/outer-valid.png)',
    '',
    '[ref-key]: file:///tmp/ref.png "参考标题"',
  ].join('\n');

  const extracted = extractMarkdownImages(md);
  assert.ok(extracted.some((item) => item.kind === 'local' && item.mode === 'link' && item.rawPath === '/tmp/outer-valid.png'));
  assert.deepEqual(extracted.filter((item) => !(item.kind === 'local' && item.rawPath === '/tmp/outer-valid.png')), [
    { kind: 'external', fullUrl: 'https://example.com/a.png', alt: '外链图', title: '外链图' },
    { kind: 'external', fullUrl: 'data:image/png;base64,iVBORw0KGgo=', alt: '内联data', title: '内联data' },
    { kind: 'local', mode: 'markdown', rawPath: '/tmp/c.png', alt: '本地图', title: '本地标题' },
    { kind: 'local', mode: 'markdown', rawPath: '/mnt/data/d.webp', alt: '沙箱图', title: '沙箱图' },
    { kind: 'local', mode: 'markdown', rawPath: './shots/rel.jpg', alt: '相对图', title: '相对图' },
    { kind: 'local', mode: 'markdown', rawPath: '/tmp/dup.png', alt: '本地套图', title: '本地套图' },
    { kind: 'local', mode: 'link', rawPath: '/tmp/link.png', alt: '自动预览', title: '自动预览' },
    { kind: 'external', fullUrl: 'https://example.com/table.png', alt: '表格图', title: '表格图' },
    { kind: 'local', mode: 'markdown', rawPath: '/tmp/my quote.png', alt: '引用图', title: '引用图' },
    { kind: 'local', mode: 'markdown', rawPath: '/tmp/ref.png', alt: '参考图', title: '参考标题' },
    { kind: 'local', mode: 'markdown', rawPath: '/tmp/a&b.png', alt: '实体图', title: '图 & 注' },
  ]);
});

test('extractAssistantImageDescriptors 按分段顺序提取，并与渲染层共享 ask_question 去重前驱阻断规则', async () => {
  const descriptors = extractAssistantImageDescriptors({
    role: 'assistant',
    segments: [
      { type: 'text', text: '![前图](https://example.com/1.png)' },
      { type: 'tool_call', id: 'gen-ok', kind: 'imageGeneration', done: true, result: '{"__truncated":true}' },
      { type: 'tool_call', id: 'gen-pending', kind: 'imageGeneration', done: false },
      { type: 'tool_call', id: 'gen-err', kind: 'imageGeneration', done: true, result: '{"imageError":"boom"}' },
      { type: 'text', text: '![忽略失败说明](https://example.com/no.png)', format: 'user-input-failure' },
      { type: 'text', text: '![后图](file:///tmp/after.png)' },
    ],
  });
  assert.equal(descriptors.length, 3);
  assert.equal(descriptors[0].kind, 'external');
  assert.equal(descriptors[1].kind, 'generated');
  assert.equal((descriptors[1] as { toolId: string }).toolId, 'gen-ok');
  assert.equal(descriptors[2].kind, 'local');

  const questionInput = { questions: [{ question: '选择颜色？', options: ['红', '蓝'] }] };
  const duplicateText = '选择颜色？\n- [1] 红\n- [2] 蓝';
  // 紧跟 ask_question 的重复兜底文本应被过滤
  const dedupedDirect = dedupeAskQuestionFallbackSegments([
    { type: 'tool_call', id: 'ask-1', name: 'ask_question', input: questionInput, done: true },
    { type: 'text', text: '   ' },
    { type: 'text', text: duplicateText },
  ]);
  assert.equal(dedupedDirect.filter((s) => s.type === 'text' && s.text.trim()).length, 0);

  // 无 segments 的 user-input-failure 助手消息按纯文本展示，不误提其中的 Markdown 图片语法
  const failureMsgDescriptors = extractAssistantImageDescriptors({
    role: 'assistant',
    format: 'user-input-failure',
    content: '![错误纯文本](https://example.com/err.png)',
  });
  assert.equal(failureMsgDescriptors.length, 0);

  // 与 assistant-segments.ts 对齐：runtime_activity 与非法 question_history 在去重前均会被剔除
  await withFakeDom(async () => {
    const { normalizeSegmentsForDisplay } = await import('../../src/ui/chat/assistant-segments');
    const segmentsWithActivity = [
      { type: 'tool_call' as const, id: 'ask-2', name: 'ask_question', input: questionInput, done: true },
      { type: 'runtime_activity' as const, activityId: 'act-1', agent: 'agy', kind: 'status', title: 'thinking', status: 'completed' },
      { type: 'text' as const, text: duplicateText },
    ];
    const normalizedTexts = normalizeSegmentsForDisplay(segmentsWithActivity).filter((s) => s.type === 'text');
    assert.equal(normalizedTexts.length, 0, 'normalizeSegmentsForDisplay 会在去重前剔除 runtime_activity 并过滤重复文本');

    // 非法 question_history 同样不得阻断重复文本去重；若紧跟图片段落，行为与渲染层一致
    const invalidQuestionHistory = { type: 'question_history' as const, invalid: true } as unknown as any;
    const extractedInvalid = extractAssistantImageDescriptors({
      role: 'assistant',
      segments: [
        { type: 'tool_call', id: 'ask-3', name: 'ask_question', input: questionInput, done: true },
        invalidQuestionHistory,
        { type: 'text', text: duplicateText },
      ],
    });
    assert.equal(extractedInvalid.length, 0);
  });
});

test('collectSessionImageGallery 合并虚拟列表离屏/已挂载/流式消息并精确定位重复 URL 项，且失效链接 TTL 与动态 token 生效', async () => {
  await withFakeDom(async () => {
    const {
      clearLocalLinkUnavailableCache,
      collectSessionImageGallery,
      createAuthImageLightboxItem,
      isLocalLinkImageUnavailable,
      markLocalLinkImageUnavailable,
      registerChatImageHost,
    } = await import('../../src/ui/chat/session-image-gallery');
    const { connectionState } = await import('../../src/state');
    clearLocalLinkUnavailableCache();
    markLocalLinkImageUnavailable('sess-1', '/api/files/image?path=%2Ftmp%2Fmissing.png', 1000);
    assert.equal(isLocalLinkImageUnavailable('sess-1', '/api/files/image?path=%2Ftmp%2Fmissing.png', 5999), true);
    assert.equal(isLocalLinkImageUnavailable('sess-1', '/api/files/image?path=%2Ftmp%2Fmissing.png', 6000), false);
    // 重新写入当前时间窗口供下方离屏收集断言
    markLocalLinkImageUnavailable('sess-1', '/api/files/image?path=%2Ftmp%2Fmissing.png');

    // 验证登出置空 authToken 后，createAuthImageLightboxItem 不回退旧凭据
    const prevToken = connectionState.authToken;
    connectionState.authToken = '';
    const unauthItem = createAuthImageLightboxItem({
      title: '无凭据',
      alt: '无凭据',
      downloadName: 'a.png',
      fullUrl: '/api/attachments/a',
      thumbUrl: '/api/attachments/a?variant=thumb',
    });
    await assert.rejects(() => unauthItem.loadFull!(false).ready, /登录状态已失效/);
    connectionState.authToken = prevToken;

    const cache = new GeneratedImageCache({ persistent: null });

    const offscreenMsg: ChatMessage = {
      role: 'assistant',
      segments: [
        { type: 'text', text: '![离屏外链](https://example.com/dup.png)\n[失效链接](file:///tmp/missing.png)' },
        { type: 'tool_call', id: 'gen-off', kind: 'imageGeneration', done: true },
      ],
      attachments: [
        { id: 'att-ok', kind: 'image', filename: 'ok.png' },
        { id: 'att-expired', kind: 'image', filename: 'old.png', storageState: 'expired' },
        { id: 'att-file', kind: 'file', filename: 'doc.pdf' },
      ],
    };

    // 已挂载气泡 1（包含与离屏相同 URL 的外链图片）
    const mountedMsgEl = new FakeElement('DIV');
    mountedMsgEl.className = 'msg assistant';
    const sameUrlImg = new FakeElement('IMG');
    sameUrlImg.className = 'md-inline-image';
    sameUrlImg.src = 'https://example.com/dup.png';
    sameUrlImg.alt = '挂载外链';
    const wrappedImgLink = new FakeElement('A');
    const wrappedImg = new FakeElement('IMG');
    wrappedImg.className = 'md-inline-image';
    wrappedImg.src = 'https://example.com/skip.png';
    wrappedImgLink.append(wrappedImg);
    const localHost = new FakeElement('SPAN');
    localHost.className = 'chat-local-image';
    localHost.dataset.localImagePath = '/tmp/mounted.png';
    localHost.dataset.localImageMode = 'markdown';
    registerChatImageHost(localHost as unknown as HTMLElement, () => ({
      title: '已水合本地图',
      alt: '已水合本地图',
      thumbUrl: 'blob:thumb-mounted',
    }));
    const hiddenLinkHost = new FakeElement('SPAN');
    hiddenLinkHost.className = 'chat-local-image';
    hiddenLinkHost.dataset.localImagePath = '/tmp/404.png';
    hiddenLinkHost.dataset.localImageMode = 'link';
    hiddenLinkHost.hidden = true;
    mountedMsgEl.append(sameUrlImg, wrappedImgLink, localHost, hiddenLinkHost);

    // 已挂载流式气泡 2
    const streamingMsgEl = new FakeElement('DIV');
    streamingMsgEl.className = 'msg assistant';
    streamingMsgEl.id = 'streaming-msg';
    const streamGenHost = new FakeElement('DIV');
    streamGenHost.className = 'generated-image';
    registerChatImageHost(streamGenHost as unknown as HTMLElement, () => ({
      title: '流式生图',
      alt: '流式生图',
      thumbUrl: 'blob:thumb-stream',
    }));
    streamingMsgEl.append(streamGenHost);

    const messages: ChatMessage[] = [
      offscreenMsg,
      { role: 'assistant', content: 'mounted' },
      { role: 'assistant', content: 'streaming' },
    ];
    const mountedMap = new Map<number, FakeElement>([
      [1, mountedMsgEl],
      [2, streamingMsgEl],
    ]);

    const gallery = collectSessionImageGallery({
      activeSourceEl: sameUrlImg as unknown as HTMLElement,
      clickedItem: {
        title: '挂载外链（当前点击）',
        alt: '挂载外链',
        fullUrl: 'https://example.com/dup.png',
        triggerEl: sameUrlImg as unknown as HTMLElement,
      },
      virtualList: {
        isActive: () => true,
        getSessionId: () => 'sess-1',
        getMessages: () => messages,
        getMessageCount: () => messages.length,
        getElementByIndex: (index) => (mountedMap.get(index) as unknown as HTMLElement) ?? null,
      },
      sessionId: 'sess-1',
      resolveToken: () => 'tok-1',
      cache,
    });

    // 离屏: 外链 + 生图 + 有效附件 = 3（排除失效链接、过期附件、非图片文件）
    // 挂载: 外链 + 本地 = 2（排除 <a> 包裹外链与 hidden 404 链接）
    // 流式: 生图 = 1
    assert.equal(gallery.items.length, 6);
    assert.equal(gallery.items[0].alt, '离屏外链');
    assert.equal(gallery.items[1].downloadName, 'codex-gen-off');
    assert.equal(gallery.items[2].downloadName, 'ok.png');
    assert.equal(gallery.items[3].title, '挂载外链（当前点击）');
    assert.equal(gallery.items[4].title, '已水合本地图');
    assert.equal(gallery.items[5].title, '流式生图');
    assert.equal(gallery.initialIndex, 3, '重复 URL 必须精准定位到被点击的那一张');

    // 无虚拟列表时回退 DOM 顺序
    const plainRoot = new FakeElement('DIV');
    plainRoot.append(localHost, streamGenHost);
    const fallbackGallery = collectSessionImageGallery({
      activeSourceEl: streamGenHost as unknown as HTMLElement,
      virtualList: null,
      messagesRoot: plainRoot as unknown as ParentNode,
      sessionId: 'sess-1',
      resolveToken: () => 'tok-1',
      cache,
    });
    assert.equal(fallbackGallery.items.length, 2);
    assert.equal(fallbackGallery.initialIndex, 1);

    // 已挂载 .msg 缺少 data-file-root 时，相对路径未水合本地图不得回退到全局活动项目
    const unstampedMsg = new FakeElement('DIV');
    unstampedMsg.className = 'msg assistant';
    const relLocal = new FakeElement('SPAN');
    relLocal.className = 'chat-local-image';
    relLocal.dataset.localImagePath = './relative-only.png';
    relLocal.dataset.localImageMode = 'markdown';
    unstampedMsg.append(relLocal);
    const isolatedGallery = collectSessionImageGallery({
      virtualList: null,
      messagesRoot: unstampedMsg as unknown as ParentNode,
      fileContext: { projectId: 'global-proj', root: '/global/root' },
      sessionId: 'sess-1',
      resolveToken: () => 'tok-1',
      cache,
    });
    assert.equal(isolatedGallery.items.length, 0, '缺失消息级快照时不得回退全局项目根目录');
    clearLocalLinkUnavailableCache();
  });
});

test('resolveLightboxKeyAction 区分自适应与缩放态，并放行修饰键与单图', () => {
  assert.equal(resolveLightboxKeyAction({ key: 'ArrowLeft' }, { zoomMode: 'fit', itemCount: 1 }), null);
  assert.equal(resolveLightboxKeyAction({ key: 'ArrowLeft', ctrlKey: true }, { zoomMode: 'fit', itemCount: 3 }), null);
  assert.equal(resolveLightboxKeyAction({ key: 'ArrowLeft' }, { zoomMode: 'custom', itemCount: 3 }), 'prev');
  assert.equal(resolveLightboxKeyAction({ key: 'ArrowRight' }, { zoomMode: 'custom', itemCount: 3 }), 'next');
  assert.equal(resolveLightboxKeyAction({ key: 'ArrowUp' }, { zoomMode: 'fit', itemCount: 3 }), 'prev');
  assert.equal(resolveLightboxKeyAction({ key: 'ArrowDown' }, { zoomMode: 'fit', itemCount: 3 }), 'next');
  assert.equal(resolveLightboxKeyAction({ key: 'PageUp' }, { zoomMode: 'fit', itemCount: 3 }), 'prev');
  assert.equal(resolveLightboxKeyAction({ key: 'PageDown' }, { zoomMode: 'fit', itemCount: 3 }), 'next');
  assert.equal(resolveLightboxKeyAction({ key: 'Home' }, { zoomMode: 'fit', itemCount: 3 }), 'first');
  assert.equal(resolveLightboxKeyAction({ key: 'End' }, { zoomMode: 'fit', itemCount: 3 }), 'last');
  // 缩放态保留垂直/翻页/首尾原生滚动
  assert.equal(resolveLightboxKeyAction({ key: 'ArrowUp' }, { zoomMode: 'custom', itemCount: 3 }), null);
  assert.equal(resolveLightboxKeyAction({ key: 'ArrowDown' }, { zoomMode: 'custom', itemCount: 3 }), null);
  assert.equal(resolveLightboxKeyAction({ key: 'PageDown' }, { zoomMode: 'custom', itemCount: 3 }), null);
  assert.equal(resolveLightboxKeyAction({ key: 'Home' }, { zoomMode: 'custom', itemCount: 3 }), null);
});

test('createLightboxWheelStepper 覆盖单格即切、触控板累计、冷却防连跳、横向滚轮与缩放放行', () => {
  const step = createLightboxWheelStepper({ threshold: 40, cooldownMs: 260, resetGapMs: 180 });
  // 缩放态或按住 Ctrl 放行
  assert.equal(step({ deltaX: 0, deltaY: 120, now: 100, zoomMode: 'custom', itemCount: 3 }), 0);
  assert.equal(step({ deltaX: 0, deltaY: 120, ctrlKey: true, now: 100, zoomMode: 'fit', itemCount: 3 }), 0);
  // 鼠标单格滚轮（100px >= 40）立即切下一张，随后冷却期内不连跳
  assert.equal(step({ deltaX: 0, deltaY: 100, now: 1000, zoomMode: 'fit', itemCount: 3 }), 1);
  assert.equal(step({ deltaX: 0, deltaY: 100, now: 1120, zoomMode: 'fit', itemCount: 3 }), 0);
  // 冷却结束后触控板小增量累加到阈值才切
  assert.equal(step({ deltaX: 0, deltaY: -20, now: 1400, zoomMode: 'fit', itemCount: 3 }), 0);
  assert.equal(step({ deltaX: 0, deltaY: -25, now: 1450, zoomMode: 'fit', itemCount: 3 }), -1);
  // 横向滚轮与 deltaMode=1（按行）
  assert.equal(step({ deltaX: 50, deltaY: 5, now: 1800, zoomMode: 'fit', itemCount: 3 }), 1);
  assert.equal(step({ deltaX: 0, deltaY: -2, deltaMode: 1, now: 2200, zoomMode: 'fit', itemCount: 3 }), -1);
});

test('openImageLightbox 支持多图切换、属性重置、防乱序覆盖、租约释放与关闭清理', async () => {
  await withFakeDom(async ({ body, dispatchDocKey, getDocKeyListenerCount }) => {
    const triggerA = new FakeElement('BUTTON');
    const triggerC = new FakeElement('BUTTON');
    body.append(triggerA, triggerC);

    const released: string[] = [];
    const deferredA = createDeferred<GeneratedImageAsset>();
    const deferredB = createDeferred<GeneratedImageAsset>();

    const items: ImageLightboxItem[] = [
      {
        title: '图片 A',
        alt: 'A',
        thumbUrl: 'blob:thumb-a',
        downloadName: 'img-a',
        triggerEl: triggerA as unknown as HTMLElement,
        loadFull: () => ({
          ready: deferredA.promise,
          release: () => { released.push('A'); },
        }),
      },
      {
        title: '图片 B',
        alt: 'B',
        // 模拟离屏未缓存缩略图项
        downloadName: 'img-b',
        loadFull: () => ({
          ready: deferredB.promise,
          release: () => { released.push('B'); },
        }),
      },
      {
        title: '图片 C',
        alt: 'C',
        fullUrl: 'https://example.com/c.png',
        triggerEl: triggerC as unknown as HTMLElement,
      },
      {
        title: '图片 D',
        alt: 'D',
        fullUrl: 'data:image/png;base64,AAAA',
        downloadName: 'inline-d',
      },
    ];

    openImageLightbox({ items, initialIndex: 0 });
    const dialog = body.querySelector('.image-lightbox')!;
    const counter = dialog.querySelector('.image-lightbox-counter')!;
    const prevBtn = dialog.querySelector('.image-lightbox-nav-prev')!;
    const nextBtn = dialog.querySelector('.image-lightbox-nav-next')!;
    const img = dialog.querySelector('.image-lightbox-img')!;
    const loading = dialog.querySelector('.image-lightbox-loading')!;
    const status = dialog.querySelector('.image-lightbox-status')!;
    const download = dialog.querySelector('.image-lightbox-download')!;

    assert.equal(getDocKeyListenerCount(), 1);
    assert.equal(counter.textContent, '1 / 4');
    assert.equal(prevBtn.disabled, true);
    assert.equal(nextBtn.disabled, false);
    assert.equal(img.src, 'blob:thumb-a');

    // 右方向键切到 B（无缩略图）：先释放 A，隐藏旧图并显示加载提示
    assert.equal(dispatchDocKey({ key: 'ArrowRight' }).prevented, true);
    assert.deepEqual(released, ['A']);
    assert.equal(counter.textContent, '2 / 4');
    assert.equal(img.hidden, true);
    assert.equal(img.src, '');
    assert.equal(loading.hidden, false);

    // 迟到的 A 原图完成绝不能覆盖当前 B
    deferredA.resolve({ url: 'blob:full-a', mime: 'image/png', size: 10 });
    await Promise.resolve();
    assert.equal(img.hidden, true);
    assert.equal(img.src, '');

    // B 原图就绪正常显示并重置下载属性
    deferredB.resolve({ url: 'blob:full-b', mime: 'image/webp', size: 20 });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(img.hidden, false);
    assert.equal(img.src, 'blob:full-b');
    assert.equal(status.textContent, '原图');
    assert.equal(download.download, 'img-b.webp');
    assert.equal(download.target, '');

    // 滚轮切到外部图 C：清除 download/rel 并切换为新窗口打开
    dialog.dispatch('wheel', {
      deltaX: 0,
      deltaY: 120,
      deltaMode: 0,
      ctrlKey: false,
      metaKey: false,
      timeStamp: 1000,
      preventDefault() {},
    });
    assert.deepEqual(released, ['A', 'B']);
    assert.equal(counter.textContent, '3 / 4');
    assert.equal(img.src, 'https://example.com/c.png');
    assert.equal(download.target, '_blank');
    assert.equal(download.download, '');
    assert.equal(download.textContent, '打开原图');

    // End 切到 data 图 D：清除 target/rel 并切为下载
    dispatchDocKey({ key: 'End' });
    assert.equal(counter.textContent, '4 / 4');
    assert.equal(nextBtn.disabled, true);
    assert.equal(download.target, '');
    assert.equal(download.rel, '');
    assert.equal(download.download, 'inline-d.png');
    assert.equal(download.textContent, '保存图片');

    // ArrowLeft 回到 C 后关闭：恢复当前项触发器焦点并解绑键盘监听
    dispatchDocKey({ key: 'ArrowLeft' });
    assert.equal(counter.textContent, '3 / 4');
    dialog.close();
    assert.equal(getDocKeyListenerCount(), 0);
    assert.equal(triggerC.focused, true);

    // 过期错误项也正确提示（确保 ImageExpiredError 分支）
    const expiredDeferred = createDeferred<GeneratedImageAsset>();
    openImageLightbox({
      items: [{ title: '过期图', loadFull: () => ({ ready: expiredDeferred.promise, release() {} }) }],
      initialIndex: 0,
    });
    const singleDialog = body.querySelector('.image-lightbox')!;
    assert.equal(singleDialog.querySelector('.image-lightbox-nav-prev')!.hidden, true);
    assert.equal(singleDialog.querySelector('.image-lightbox-nav-next')!.hidden, true);
    assert.equal(singleDialog.querySelector('.image-lightbox-counter')!.hidden, true);
    expiredDeferred.reject(new ImageExpiredError());
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(singleDialog.querySelector('.image-lightbox-loading')!.textContent, '原图已超过 7 天保留期');
    singleDialog.close();
  });
});

test('openImageLightbox 覆盖触摸滑动/中断、thumb+full 不双写、缩放复位、onerror 抑制与重试', async () => {
  await withFakeDom(async ({ body, dispatchDocKey }) => {
    const srcWrites: string[] = [];
    const retryCalls: Array<boolean | undefined> = [];
    const readyA = createDeferred<GeneratedImageAsset>();
    const items: ImageLightboxItem[] = [
      {
        title: '带回填缩略图',
        // 即使存在旧静态 thumbUrl，灯箱也应优先使用 resolveThumbUrl 返回的最新地址
        thumbUrl: 'blob:stale-thumb-a',
        resolveThumbUrl: () => 'blob:lazy-thumb-a',
        loadFull: (forceRefresh) => {
          retryCalls.push(forceRefresh);
          return { ready: readyA.promise, release() {} };
        },
      },
      {
        title: '互斥直连图',
        thumbUrl: 'blob:should-not-write',
        fullUrl: 'https://example.com/direct.png',
      },
    ];

    openImageLightbox({ items, initialIndex: 0 });
    const dialog = body.querySelector('.image-lightbox')!;
    const viewport = dialog.querySelector('.image-lightbox-viewport')!;
    const img = dialog.querySelector('.image-lightbox-img')!;
    const counter = dialog.querySelector('.image-lightbox-counter')!;
    const status = dialog.querySelector('.image-lightbox-status')!;
    const retryBtn = dialog.querySelector('[data-action="retry"]')!;

    // 捕获后续 img.src 写入以确认互斥直连图不会先写 thumbUrl 再覆盖 fullUrl
    let backingSrc = img.src;
    Object.defineProperty(img, 'src', {
      configurable: true,
      get: () => backingSrc,
      set: (value: string) => { srcWrites.push(value); backingSrc = value; },
    });

    assert.equal(img.src, 'blob:lazy-thumb-a', '离屏项应通过 resolveThumbUrl 秒开缩略图');

    // 空 src 时触发 onerror 不误报错误
    img.removeAttribute('src');
    img.onerror?.();
    assert.equal(status.className.includes('is-error'), false);

    // 恢复有 src 后模拟真实解码失败并点击重试
    img.setAttribute('src', 'blob:bad');
    img.onerror?.();
    assert.equal(status.textContent, '图片加载或解码失败');
    assert.equal(retryBtn.hidden, false);
    dialog.dispatch('click', {
      target: retryBtn,
    });
    assert.deepEqual(retryCalls, [false, true]);

    // 触摸滑动：多指中断 & touchcancel 不切图，单指水平滑动切到第 2 张
    viewport.dispatch('touchstart', { touches: [{ clientX: 200, clientY: 100 }] });
    viewport.dispatch('touchmove', { touches: [{ clientX: 180, clientY: 100 }, { clientX: 220, clientY: 100 }] });
    viewport.dispatch('touchend', { changedTouches: [{ clientX: 80, clientY: 100 }] });
    assert.equal(counter.textContent, '1 / 2');

    viewport.dispatch('touchstart', { touches: [{ clientX: 200, clientY: 100 }] });
    viewport.dispatch('touchcancel', {});
    viewport.dispatch('touchend', { changedTouches: [{ clientX: 80, clientY: 100 }] });
    assert.equal(counter.textContent, '1 / 2');

    viewport.dispatch('touchstart', { touches: [{ clientX: 200, clientY: 100 }] });
    viewport.dispatch('touchend', { changedTouches: [{ clientX: 120, clientY: 105 }] });
    assert.equal(counter.textContent, '2 / 2');
    assert.deepEqual(srcWrites.slice(-1), ['https://example.com/direct.png'], 'thumbUrl 与 fullUrl 并存时只写一次 fullUrl');
    assert.equal(srcWrites.includes('blob:should-not-write'), false);

    // 放大到缩放态：垂直方向键与滚轮不切图，左方向键切回并复位缩放和滚动
    dialog.dispatch('click', { target: dialog.querySelector('[data-action="in"]')! });
    assert.equal(img.classList.contains('is-zoomed'), true);
    viewport.scrollTop = 120;
    dispatchDocKey({ key: 'ArrowUp' });
    dialog.dispatch('wheel', { deltaX: 0, deltaY: -120, deltaMode: 0, ctrlKey: false, metaKey: false, timeStamp: 1000, preventDefault() {} });
    assert.equal(counter.textContent, '2 / 2');
    dispatchDocKey({ key: 'ArrowLeft' });
    assert.equal(counter.textContent, '1 / 2');
    assert.equal(img.classList.contains('is-zoomed'), false);
    assert.equal(viewport.scrollTop, 0);

    // 关闭时对称解绑 viewport 上的全部触摸监听
    dialog.close();
    assert.equal((viewport.listeners.get('touchstart') || []).length, 0);
    assert.equal((viewport.listeners.get('touchmove') || []).length, 0);
    assert.equal((viewport.listeners.get('touchend') || []).length, 0);
    assert.equal((viewport.listeners.get('touchcancel') || []).length, 0);
  });
});
