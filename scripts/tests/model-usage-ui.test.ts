import assert from 'node:assert/strict';
import test from 'node:test';
import { setupModelUsage } from '../../src/ui/model-usage-panel';
import type { QuotaResult, UsageResult } from '../../src/shared/model-usage';

class FakeElement {
  id = ''; className = ''; type = ''; title = ''; disabled = false; hidden = false; isConnected = true;
  dataset: Record<string, string> = {};
  contains(other: FakeElement) { return !!this.find(item => item === other); }
  style = { setProperty() {} };
  attrs = new Map<string, string>(); children: FakeElement[] = []; listeners = new Map<string, Array<() => void>>();
  parent: FakeElement | null = null; private text = '';
  get textContent(): string { return [this.text, ...this.children.map(child => child.textContent)].filter(Boolean).join(' '); }
  set textContent(value: string) { this.text = value; this.children = []; }
  append(...children: FakeElement[]) { for (const child of children) { child.parent = this; this.children.push(child); } }
  appendChild(child: FakeElement) { this.append(child); return child; }
  replaceChildren(...children: FakeElement[]) { this.children = []; this.append(...children); }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  addEventListener(type: string, listener: () => void) { this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]); }
  removeEventListener(type: string, listener: () => void) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter(item => item !== listener)); }
  click() { if (!this.disabled) for (const listener of this.listeners.get('click') ?? []) listener(); }
  focus() { (globalThis.document as unknown as { activeElement: FakeElement }).activeElement = this; }
  remove() { this.parent?.replaceChildren(...this.parent.children.filter(child => child !== this)); this.isConnected = false; }
  querySelectorAll() { return []; }
  find(predicate: (item: FakeElement) => boolean): FakeElement | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) { const result = child.find(predicate); if (result) return result; }
    return undefined;
  }
}

const usage = (input: number): UsageResult => ({ rows: [{ agent: 'codex', id: 'main', name: 'Astra', role: 'main', model: 'gpt-5', input, cached: 30, output: 20, reasoning: 4 }], missing: 0, checkedAt: Date.now(), errors: [] });
const quota = (agent: 'codex' | 'agy'): QuotaResult => ({ agent, windows: [], checkedAt: Date.now() });

test('模型用量按会话身份拒绝迟到响应，范围切换独立请求，空数据不伪装为零', async () => {
  const originalDocument = globalThis.document, originalHTMLElement = globalThis.HTMLElement, originalWindow = globalThis.window;
  const originalButton = globalThis.HTMLButtonElement;
  const originalFetch = globalThis.fetch, originalGetComputedStyle = globalThis.getComputedStyle;
  const trigger = new FakeElement(); trigger.id = 'model-usage-btn';
  const body = new FakeElement();
  const documentMock = {
    body, documentElement: new FakeElement(), activeElement: trigger,
    createElement: () => new FakeElement(), getElementById: (id: string) => id === trigger.id ? trigger : null,
    querySelector: () => null, addEventListener() {}, removeEventListener() {}, hidden: false,
  };
  globalThis.document = documentMock as unknown as Document;
  globalThis.HTMLButtonElement = FakeElement as unknown as typeof HTMLButtonElement;
  globalThis.HTMLElement = FakeElement as unknown as typeof HTMLElement;
  globalThis.window = { visualViewport: null } as unknown as Window & typeof globalThis;
  globalThis.getComputedStyle = (() => ({ getPropertyValue: () => '40px' })) as typeof getComputedStyle;

  let sessionId: string | null = 's1';
  let quotaRefreshes = 0;
  const requests: Array<{ url: string; resolve: (response: Response) => void }> = [];
  globalThis.fetch = ((input: RequestInfo | URL) => new Promise<Response>(resolve => requests.push({ url: String(input), resolve }))) as typeof fetch;
  let controller: ReturnType<typeof setupModelUsage> | undefined;
  try {
    controller = setupModelUsage({ getSessionId: () => sessionId, getToken: () => 'fixture', getAgent: () => 'codex',
      getQuota: agent => ({ agent, checkedAt: Date.now(), windows: [
        { group: agent === 'codex' ? 'codex' : 'Gemini Models', label: '已重置', remainingPercent: 0, resetsAt: Date.now() - 1 },
        { group: agent === 'codex' ? 'codex' : 'Gemini Models', label: '每周', remainingPercent: 0.4, resetsAt: Date.now() + 60_000 },
      ] }), refreshQuota: () => { quotaRefreshes++; } });
    trigger.click();
    assert.equal(quotaRefreshes, 2, '打开面板时请求每个缺失额度一次');
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    const stale = requests[0];
    assert.ok(stale, 'first request belongs to the initial session');
    assert.doesNotMatch(stale.url, /[?&]refresh=1/);
    sessionId = 's2'; controller.sync();
    const current = requests.find(request => request.url.includes('scope=session&sessionId=s2'));
    assert.ok(current, 'new session starts its own usage request');
    stale.resolve(new Response(JSON.stringify(usage(900)), { status: 200 }));
    current.resolve(new Response(JSON.stringify(usage(120)), { status: 200 }));
    for (const request of [...requests].filter(item => item.url.includes('/quota?'))) request.resolve(new Response(JSON.stringify(quota(request.url.includes('agent=agy') ? 'agy' : 'codex')), { status: 200 }));
    await new Promise(resolve => setTimeout(resolve, 0));
    const root = body.children[0];
    assert.match(root.textContent, /Codex 额度较低 · <1% 剩余/);
    root.find(item => item.className === 'model-usage-quota-summary')?.click();
    assert.match(root.textContent, /已重置/);
    assert.match(root.textContent, /120/);
    assert.doesNotMatch(root.textContent, /900/);
    assert.match(root.textContent, /后台每 5 分钟自动更新/);
    assert.equal(root.find(item => item.className.includes('model-usage-total'))?.textContent.includes('900'), false);

    const allTab = root.find(item => item.className.includes('model-usage-tab') && item.textContent === '全部');
    allTab?.click();
    assert.equal(quotaRefreshes, 2, '范围切换只刷新 Token 用量，不重读额度');
    const allRequest = requests.find(request => request.url.includes('scope=all&sessionId=s2'));
    assert.ok(allRequest);
    allRequest.resolve(new Response(JSON.stringify({ rows: [], missing: 0, checkedAt: Date.now(), errors: [] } satisfies UsageResult), { status: 200 }));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.match(root.textContent, /暂无可显示的用量/);
    assert.doesNotMatch(root.textContent, /总 Token/);
    controller.close();
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    controller.close();
  } finally {
    controller?.close();
    globalThis.HTMLButtonElement = originalButton;
    globalThis.document = originalDocument; globalThis.HTMLElement = originalHTMLElement; globalThis.window = originalWindow;
    globalThis.fetch = originalFetch; globalThis.getComputedStyle = originalGetComputedStyle;
  }
});

test('模型用量 pending 不显示为零，范围与刷新只读取用量缓存', async () => {
  const originalDocument = globalThis.document, originalHTMLElement = globalThis.HTMLElement, originalWindow = globalThis.window;
  const originalButton = globalThis.HTMLButtonElement;
  const originalFetch = globalThis.fetch, originalGetComputedStyle = globalThis.getComputedStyle;
  const trigger = new FakeElement(); trigger.id = 'model-usage-btn';
  const body = new FakeElement();
  globalThis.document = {
    body, documentElement: new FakeElement(), activeElement: trigger,
    createElement: () => new FakeElement(), getElementById: (id: string) => id === trigger.id ? trigger : null,
    querySelector: () => null, addEventListener() {}, removeEventListener() {}, hidden: false,
  } as unknown as Document;
  globalThis.HTMLButtonElement = FakeElement as unknown as typeof HTMLButtonElement;
  globalThis.HTMLElement = FakeElement as unknown as typeof HTMLElement;
  globalThis.window = { visualViewport: null } as unknown as Window & typeof globalThis;
  globalThis.getComputedStyle = (() => ({ getPropertyValue: () => '40px' })) as typeof getComputedStyle;
  const urls: string[] = [];
  let usageReads = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    usageReads++;
    const result = usageReads === 1
      ? { rows: [], missing: 0, checkedAt: 0, errors: [], pending: true }
      : { rows: [], missing: 0, checkedAt: 0, errors: ['用量统计暂不可用'], pending: false };
    return new Response(JSON.stringify(result), { status: 200 });
  }) as typeof fetch;
  let controller: ReturnType<typeof setupModelUsage> | undefined;
  try {
    let failed = false;
    controller = setupModelUsage({ getSessionId: () => 's1', getToken: () => 'fixture', getAgent: () => 'codex',
      getQuota: agent => ({ agent, windows: [], checkedAt: 0, pending: !failed, stale: failed, error: failed ? '读取失败' : undefined }) });
    trigger.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    const root = body.children[0];
    assert.match(root.textContent, /等待后台统计/);
    root.find(item => item.className === 'model-usage-quota-summary')?.click();
    assert.match(root.textContent, /等待额度数据/);
    assert.doesNotMatch(root.textContent, /过期|暂不可用|无法读取/);
    failed = true;
    controller.updateQuota();
    assert.match(root.textContent, /额度暂不可用/);
    assert.doesNotMatch(root.textContent, /过期|等待额度数据/);
    assert.doesNotMatch(root.textContent, /总 Token/);
    const refresh = root.find(item => item.getAttribute('aria-label') === '重新读取模型用量缓存');
    assert.equal(refresh?.title, '重新读取缓存（后台每 5 分钟自动更新）');
    refresh?.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.match(root.textContent, /统计暂不可用/);
    assert.doesNotMatch(root.textContent, /等待后台统计/);
    assert.ok(urls.length >= 2);
    assert.ok(urls.every(url => !url.includes('/quota?')), '面板不应独立读取额度');
    assert.ok(urls.every(url => !/[?&]refresh=1/.test(url)));
  } finally {
    controller?.close();
    globalThis.HTMLButtonElement = originalButton;
    globalThis.document = originalDocument; globalThis.HTMLElement = originalHTMLElement; globalThis.window = originalWindow;
    globalThis.fetch = originalFetch; globalThis.getComputedStyle = originalGetComputedStyle;
  }
});
