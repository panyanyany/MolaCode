import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';

class MiniElement {
  className = '';
  textContent = '';
  title = '';
  href = '';
  download = '';
  type = '';
  disabled = false;
  isConnected = true;
  children: MiniElement[] = [];
  classList = {
    set: new Set<string>(),
    add: (name: string) => this.classList.set.add(name),
    remove: (name: string) => this.classList.set.delete(name),
  };
  listeners = new Map<string, Array<() => unknown>>();
  attributes = new Map<string, string>();
  setAttribute(k: string, v: string) { this.attributes.set(k, v); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  appendChild(child: MiniElement) { this.children.push(child); return child; }
  replaceChildren(...nodes: MiniElement[]) { this.children = [...nodes]; }
  addEventListener(type: string, handler: () => unknown) {
    const list = this.listeners.get(type) || [];
    list.push(handler);
    this.listeners.set(type, list);
  }
  async click() {
    for (const fn of this.listeners.get('click') || []) await fn();
  }
  remove() { this.isConnected = false; }
}

test('气泡非图片附件渲染文件卡片、点击走 Bearer 认证下载且 410 自动切换过期态', async () => {
  const app = await createFrontendTrafficHarness();
  app.connectionState.authToken = 'secret-token-123';
  const { appendMessageAttachments } = await import('../../src/ui/chat/attachments');

  const origCreateElement = document.createElement;
  const origFetch = globalThis.fetch;
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  const requests: Array<{ url: string; auth: string }> = [];
  let responseStatus = 200;

  (document as any).createElement = () => new MiniElement();
  globalThis.fetch = (async (url: any, init: any) => {
    requests.push({ url: String(url), auth: init?.headers?.Authorization || '' });
    if (responseStatus === 410) return new Response('', { status: 410 });
    return new Response(new Blob(['hello log'], { type: 'text/plain' }), { status: 200 });
  }) as typeof fetch;
  URL.createObjectURL = () => 'blob:downloaded-file';
  URL.revokeObjectURL = () => {};

  const findByClass = (root: MiniElement | null, cls: string): MiniElement | null => {
    if (!root) return null;
    if (root.className.split(/\s+/).includes(cls)) return root;
    for (const child of root.children) {
      const hit = findByClass(child, cls);
      if (hit) return hit;
    }
    return null;
  };
  const collectText = (root: MiniElement | null): string => {
    if (!root) return '';
    return [root.textContent, ...root.children.map(collectText)].filter(Boolean).join(' ');
  };

  try {
    const bubble = new MiniElement();
    appendMessageAttachments(bubble as unknown as Element, [
      { id: 'file-1', kind: 'file', filename: 'error.log', mime: 'text/plain', size: 2048, storageState: 'available' },
      { id: 'file-2', kind: 'file', filename: 'old.pdf', mime: 'application/pdf', size: 1024, storageState: 'expired' },
    ]);

    const fileBtn = findByClass(bubble, 'msg-attachment-file-card');
    assert.ok(fileBtn, '未渲染非图片文件卡片按钮');
    const btnText = collectText(fileBtn);
    assert.match(btnText, /LOG/);
    assert.match(btnText, /error\.log/);
    assert.match(btnText, /2\.0 KB/);

    const expiredLabel = findByClass(bubble, 'msg-attachment-label');
    assert.equal(expiredLabel?.textContent, '文件: old.pdf（已过期）');

    // 点击触发 Bearer 认证下载，URL 不包含 token
    await fileBtn.click();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/attachments/file-1?download=1');
    assert.equal(requests[0].auth, 'Bearer secret-token-123');
    assert.ok(!requests[0].url.includes('secret-token-123'));

    // 410 过期后原地切换为过期标签
    responseStatus = 410;
    await fileBtn.click();
    assert.equal(findByClass(bubble, 'msg-attachment-file-card'), null);
    assert.match(collectText(bubble), /文件: error\.log（已过期）/);
  } finally {
    (document as any).createElement = origCreateElement;
    globalThis.fetch = origFetch;
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
  }
});
