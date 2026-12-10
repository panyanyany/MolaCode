import assert from 'node:assert/strict';
import test from 'node:test';

import { extractFileLocation, isInlineLocalImagePath, parseLocalFileUri } from '../../src/ui/files/paths';
import { GeneratedImageCache } from '../../src/ui/chat/generated-image-cache';

class MiniElement {
  tagName: string;
  className = '';
  id = '';
  hidden = false;
  textContent = '';
  src = '';
  alt = '';
  decoding = '';
  title = '';
  type = '';
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  children: MiniElement[] = [];
  parent: MiniElement | null = null;
  listeners = new Map<string, Array<() => void>>();
  onerror: (() => void) | null = null;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get isConnected(): boolean {
    let cur: MiniElement | null = this;
    while (cur) {
      if (cur.id === 'ROOT') return true;
      cur = cur.parent;
    }
    return false;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  append(...nodes: MiniElement[]): void {
    for (const n of nodes) {
      n.parent = this;
      this.children.push(n);
    }
  }

  replaceChildren(...nodes: MiniElement[]): void {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }

  addEventListener(type: string, fn: () => void): void {
    const list = this.listeners.get(type) || [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  click(): void {
    for (const fn of this.listeners.get('click') || []) fn();
  }

  matches(selector: string): boolean {
    if (selector === '[data-local-image-path]') return Boolean(this.dataset.localImagePath);
    if (selector === '.msg') return this.className.split(/\s+/).includes('msg');
    return false;
  }

  closest(selector: string): MiniElement | null {
    let cur: MiniElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (el: MiniElement) => {
      for (const child of el.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function withBrowserGlobals<T>(fn: () => Promise<T>): Promise<T> {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const store = new Map<string, string>();
  const docListeners = new Map<string, Array<() => void>>();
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
      createElement: (tag: string) => new MiniElement(tag),
      addEventListener: (type: string, fn: () => void) => {
        const list = docListeners.get(type) || [];
        list.push(fn);
        docListeners.set(type, list);
      },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
  });
  return fn().finally(() => {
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

test('parseLocalFileUri 与 extractFileLocation 支持 @2x/@scope 路径、拒绝远端与 UNC 路径', () => {
  assert.equal(
    parseLocalFileUri('file:///home/ubuntu/.gemini/antigravity-cli/brain/id/cat_paw@2x.jpg'),
    '/home/ubuntu/.gemini/antigravity-cli/brain/id/cat_paw@2x.jpg',
  );
  assert.equal(parseLocalFileUri('file://localhost/tmp/my%20pic.png'), '/tmp/my pic.png');
  assert.equal(parseLocalFileUri('file:///C:/Users/demo/pic.webp'), 'C:/Users/demo/pic.webp');
  assert.equal(parseLocalFileUri('file:///var/www/app/index.ts#L12-L34'), '/var/www/app/index.ts#L12');
  assert.equal(parseLocalFileUri('file://evil.example/share/a.jpg'), null);
  assert.equal(parseLocalFileUri('file:////remote-host/share/a.jpg'), null);
  assert.equal(parseLocalFileUri('file://localhost//remote-host/share/a.jpg'), null);
  assert.equal(parseLocalFileUri('file:///tmp/%E0%A4%A.jpg'), null);

  assert.deepEqual(extractFileLocation('file:///tmp/icon@2x.png'), { path: '/tmp/icon@2x.png' });
  assert.deepEqual(extractFileLocation('./assets/logo@2x.png'), { path: './assets/logo@2x.png' });
  assert.deepEqual(extractFileLocation('node_modules/@scope/pkg/a.png'), { path: 'node_modules/@scope/pkg/a.png' });
  assert.equal(extractFileLocation('user@example.org'), null, '邮箱裸词仍应拒绝');
  assert.deepEqual(extractFileLocation('file:///var/www/app/index.ts#L12-L34'), { path: '/var/www/app/index.ts', line: 12 });
  assert.equal(isInlineLocalImagePath('/home/ubuntu/cat_paw.JPG'), true);
  assert.equal(isInlineLocalImagePath('./assets/demo.webp'), true);
  assert.equal(isInlineLocalImagePath('/home/ubuntu/app.ts'), false);
});

test('buildLocalFileImageUrl 绝对路径不附带冗余 projectId，相对路径正确拼接且 token 不进 URL', async () => {
  await withBrowserGlobals(async () => {
    const { buildLocalFileImageUrl } = await import('../../src/ui/chat/local-inline-image');
    assert.equal(
      buildLocalFileImageUrl('/home/ubuntu/cat.jpg', { projectId: 'proj-1' }, 'thumb'),
      '/api/files/image?path=%2Fhome%2Fubuntu%2Fcat.jpg&variant=thumb',
      '绝对路径不应附带冗余 projectId，确保跨项目复用同一缓存条目',
    );
    assert.equal(
      buildLocalFileImageUrl('./shots/out.png', { projectId: 'proj-1' }, 'thumb'),
      '/api/files/image?path=.%2Fshots%2Fout.png&projectId=proj-1&variant=thumb',
    );
    assert.equal(
      buildLocalFileImageUrl('./shots/out.png', { root: '/workspace/demo' }, 'thumb'),
      '/api/files/image?path=%2Fworkspace%2Fdemo%2Fshots%2Fout.png&variant=thumb',
    );
    assert.equal(buildLocalFileImageUrl('./shots/out.png', {}, 'thumb'), null);
  });
});

test('renderMarkdown 解码实体避免二次编码，平级处理链接内嵌图片且不双重渲染', async () => {
  const prevMarked = Object.getOwnPropertyDescriptor(globalThis, 'marked');
  const prevHljs = Object.getOwnPropertyDescriptor(globalThis, 'hljs');
  let activeRenderer: any = null;
  const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  Object.defineProperty(globalThis, 'marked', {
    configurable: true,
    value: {
      Renderer: class {},
      setOptions(opts: { renderer?: any }) { activeRenderer = opts.renderer; },
      parse(md: string) {
        // 先处理嵌套 [![alt](img)](href)，再处理独立图片与链接，并模拟 marked 对文本的实体编码。
        let out = md.replace(/\[!\[([^\]]*)\]\(([^)]+)\)\]\(([^)]+)\)/g, (_m, alt: string, imgHref: string, linkHref: string) => {
          const imgHtml = activeRenderer.image(imgHref, '', alt);
          return activeRenderer.link(linkHref, '', imgHtml);
        });
        out = out.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt: string, href: string) => activeRenderer.image(href, '', alt));
        out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, href: string) => activeRenderer.link(href, '', escapeText(label)));
        return `<p>${out}</p>`;
      },
    },
  });
  Object.defineProperty(globalThis, 'hljs', {
    configurable: true,
    value: { getLanguage: () => null, highlightAuto: (code: string) => ({ value: code }) },
  });
  try {
    await withBrowserGlobals(async () => {
      const { renderMarkdown } = await import('../../src/ui/chat/markdown');

      // 1) 含 & 的链接文字不得二次编码成 &amp;amp;
      const entityLink = renderMarkdown('[A & B.jpg](file:///tmp/a.jpg)');
      assert.match(entityLink, /data-local-image-alt="A &amp; B\.jpg"/);
      assert.equal(entityLink.includes('&amp;amp;'), false);

      // 2) 链接包裹本地图片 [![cat](file:///tmp/cat.png)](file:///tmp/cat.png) 平级输出、无嵌套且只渲染一次
      const nested = renderMarkdown('[![cat](file:///tmp/cat.png)](file:///tmp/cat.png)');
      assert.equal((nested.match(/chat-local-image/g) || []).length, 1, '嵌套图片链接不得渲染两份预览');
      assert.match(nested, /<a href="#" class="local-file-link"[^>]*>[^<]*<\/a><span class="chat-local-image"/);

      // 3) 代码 file:// 链接不生成图片占位；@2x 本地图片正常生成占位；XSS 拦截
      const codeLink = renderMarkdown('[types.ts](file:///var/www/app/types.ts#L10-L20)');
      assert.match(codeLink, /class="local-file-link" data-path="\/var\/www\/app\/types\.ts:10"/);
      assert.equal(codeLink.includes('data-local-image-path'), false);

      const retinaImg = renderMarkdown('![高清](file:///tmp/icon@2x.png) ![坏图](javascript:alert(1))');
      assert.match(retinaImg, /data-local-image-path="\/tmp\/icon@2x\.png"/);
      assert.equal(retinaImg.includes('javascript:'), false);
    });
  } finally {
    if (prevMarked) Object.defineProperty(globalThis, 'marked', prevMarked);
    else Reflect.deleteProperty(globalThis, 'marked');
    if (prevHljs) Object.defineProperty(globalThis, 'hljs', prevHljs);
    else Reflect.deleteProperty(globalThis, 'hljs');
  }
});

test('hydrateLocalInlineImage 覆盖在途承接、链接 404/415 静默收起、凭据恢复重拉、重试与灯箱原图刷新', async () => {
  await withBrowserGlobals(async () => {
    const { hydrateLocalInlineImage, rehydrateLocalInlineImagesOnAuthRestored } = await import('../../src/ui/chat/local-inline-image');
    const { connectionState } = await import('../../src/state');
    const prevToken = connectionState.authToken;
    try {
      const requests: Array<{ url: string; auth: string | null }> = [];
      let resolveInFlight!: (res: Response) => void;
      let mode: 'pending' | 'ok' | '415' | '500' = 'pending';
      let blobSeq = 0;

      const cache = new GeneratedImageCache({
        persistent: null,
        noStoreIdleTtlMs: 20,
        urls: {
          createObjectURL: () => `blob:img-${++blobSeq}`,
          revokeObjectURL: () => {},
        },
        request: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
          requests.push({ url, auth });
          if (mode === 'pending') {
            return await new Promise<Response>((resolve) => { resolveInFlight = resolve; });
          }
          if (mode === '415') return new Response('bad image', { status: 415 });
          if (mode === '500') return new Response('server err', { status: 500 });
          return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' },
          });
        }) as typeof fetch,
      });

      const root = new MiniElement('DIV');
      root.id = 'ROOT';
      const msg = new MiniElement('DIV');
      msg.className = 'msg assistant';
      msg.dataset.fileProjectId = 'proj-1';
      msg.dataset.fileRoot = '/workspace/demo';
      root.append(msg);

      // 1) F-03：流式替换节点命中在途请求（cache.has()）时同步承接租约，不触发 abort 也不重复发请求
      connectionState.authToken = 'tok-v1';
      const hostA = new MiniElement('SPAN');
      hostA.dataset.localImagePath = '/tmp/stream.png';
      hostA.dataset.localImageMode = 'link';
      msg.append(hostA);
      hydrateLocalInlineImage(hostA as unknown as HTMLElement, { cache });
      assert.equal(requests.length, 1);

      const hostB = new MiniElement('SPAN');
      hostB.dataset.localImagePath = '/tmp/stream.png';
      hostB.dataset.localImageMode = 'link';
      msg.append(hostB);
      let lightboxArgs: any = null;
      hydrateLocalInlineImage(hostB as unknown as HTMLElement, {
        cache,
        openLightbox: (args) => { lightboxArgs = args; },
      });
      // 旧节点被流式刷新移除，新节点已承接租约，请求数仍为 1
      hostA.remove();
      assert.equal(requests.length, 1, '流式刷新替换节点应复用在途租约而不重发请求');

      resolveInFlight(new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' },
      }));
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(hostB.dataset.localImageState, 'ready');
      assert.equal(hostB.children[0]?.tagName, 'BUTTON');

      // 2) F-01 + F-08：切换凭据后触发 rehydrate 使用新 token，且点击灯箱 retry 先失效旧 fullUrl 再拉最新图
      mode = 'ok';
      cache.clearAll();
      connectionState.authToken = 'tok-v2';
      rehydrateLocalInlineImagesOnAuthRestored(root as unknown as Element, {
        cache,
        openLightbox: (args) => { lightboxArgs = args; },
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(hostB.dataset.localImageState, 'ready');
      assert.equal(requests.at(-1)?.auth, 'Bearer tok-v2', '认证恢复后必须使用最新 token 重拉');

      // 点击图片打开灯箱并测试 loadFull + forceRefresh 重试
      hostB.children[0].click();
      assert.ok(lightboxArgs);
      const full1 = lightboxArgs.loadFull(false);
      await full1.ready;
      full1.release();
      const countBeforeForce = requests.length;
      const full2 = lightboxArgs.loadFull(true);
      await full2.ready;
      full2.release();
      assert.equal(requests.length, countBeforeForce + 1, '灯箱重试必须失效旧缓存重新拉取原图');

      // 3) F-04：链接模式遇 415 静默收起隐藏，Markdown 模式遇 415 展示可重试错误框
      mode = '415';
      const linkHost = new MiniElement('SPAN');
      linkHost.dataset.localImagePath = '/tmp/corrupt.png';
      linkHost.dataset.localImageMode = 'link';
      msg.append(linkHost);
      hydrateLocalInlineImage(linkHost as unknown as HTMLElement, { cache });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(linkHost.hidden, true, '链接模式遇 415 应静默收起');

      const mdHost = new MiniElement('SPAN');
      mdHost.dataset.localImagePath = '/tmp/corrupt-md.png';
      mdHost.dataset.localImageMode = 'markdown';
      msg.append(mdHost);
      hydrateLocalInlineImage(mdHost as unknown as HTMLElement, { cache });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(mdHost.hidden, false);
      assert.equal(mdHost.dataset.localImageState, 'error');
      assert.equal(mdHost.children[0]?.className, 'chat-image-error');

      // 点击重试且后端恢复 200 后成功渲染
      mode = 'ok';
      mdHost.children[0].children[1].click();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(mdHost.dataset.localImageState, 'ready');
    } finally {
      connectionState.authToken = prevToken;
    }
  });
});

test('GeneratedImageCache 对 no-store 本地文件不写 IndexedDB，且闲置超过 TTL 后自动重拉最新图', async () => {
  let persistentWrites = 0;
  const fakePersistent = {
    async get() { return null; },
    async set() { persistentWrites += 1; },
    async delete() {},
    async clearAll() {},
  };
  let fetchCount = 0;
  const cache = new GeneratedImageCache({
    persistent: fakePersistent as any,
    noStoreIdleTtlMs: 25,
    urls: {
      createObjectURL: () => `blob:local-${fetchCount}`,
      revokeObjectURL: () => {},
    },
    request: (async () => {
      fetchCount += 1;
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' },
      });
    }) as typeof fetch,
  });

  const url = '/api/files/image?path=%2Ftmp%2Fa.png&variant=thumb';
  const lease1 = cache.acquire(url, 'tok-1', { variant: 'thumb' });
  const asset1 = await lease1.ready;
  assert.equal(asset1.url, 'blob:local-1');
  assert.equal(persistentWrites, 0, 'no-store 响应不得写入 IndexedDB 持久缓存');
  // 活动期间直接复用内存缓存
  const lease2 = cache.acquire(url, 'tok-1', { variant: 'thumb' });
  assert.equal(lease2.image?.url, 'blob:local-1');
  assert.equal(fetchCount, 1);
  lease1.release();
  lease2.release();

  // 闲置超过 TTL 后再次获取应重拉最新文件
  await new Promise((r) => setTimeout(r, 35));
  const lease3 = cache.acquire(url, 'tok-1', { variant: 'thumb' });
  const asset3 = await lease3.ready;
  assert.equal(asset3.url, 'blob:local-2');
  assert.equal(fetchCount, 2);
  lease3.release();
});
