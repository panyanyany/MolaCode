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

function installDom() {
  const original = { document: globalThis.document, HTMLElement: globalThis.HTMLElement, HTMLButtonElement: globalThis.HTMLButtonElement,
    window: globalThis.window, getComputedStyle: globalThis.getComputedStyle };
  const trigger = new FakeElement(); trigger.id = 'model-usage-btn';
  const body = new FakeElement();
  globalThis.document = { body, documentElement: new FakeElement(), activeElement: trigger,
    createElement: () => new FakeElement(), getElementById: (id: string) => id === trigger.id ? trigger : null,
    querySelector: () => null, addEventListener() {}, removeEventListener() {}, hidden: false } as unknown as Document;
  globalThis.HTMLButtonElement = FakeElement as unknown as typeof HTMLButtonElement;
  globalThis.HTMLElement = FakeElement as unknown as typeof HTMLElement;
  globalThis.window = { visualViewport: null } as unknown as Window & typeof globalThis;
  globalThis.getComputedStyle = (() => ({ getPropertyValue: () => '40px' })) as typeof getComputedStyle;
  return { trigger, body, restore() { if (original.document) globalThis.document = original.document; if (original.HTMLElement) globalThis.HTMLElement = original.HTMLElement;
    if (original.HTMLButtonElement) globalThis.HTMLButtonElement = original.HTMLButtonElement; if (original.window) globalThis.window = original.window; if (original.getComputedStyle) globalThis.getComputedStyle = original.getComputedStyle; } };
}

function createQuery() {
  let data: UsageResult | undefined = usage(120);
  let error = '';
  let loading = false;
  const active: Array<{ agents: string[]; scope: string | null; sessionId: string | null }> = [];
  const quotaData = (agent: 'codex' | 'agy') => ({ agent, checkedAt: Date.now(), windows: [
    { group: agent === 'codex' ? 'codex' : 'Gemini Models', label: '已重置', remainingPercent: 0, resetsAt: Date.now() - 1 },
    { group: agent === 'codex' ? 'codex' : 'Gemini Models', label: '每周', remainingPercent: 0.4, resetsAt: Date.now() + 60_000 },
  ] } satisfies QuotaResult);
  return {
    query: { setActive(agents: string[], usageIdentity: { scope: string; sessionId: string | null } | null) { active.push({ agents, scope: usageIdentity?.scope ?? null, sessionId: usageIdentity?.sessionId ?? null }); if (usageIdentity?.scope === 'all') data = { rows: [], missing: 0, checkedAt: Date.now(), errors: [] }; },
      getQuota: quotaData, getUsage: () => ({ data, loading, error }), refreshUsage() { data = { rows: [], missing: 0, checkedAt: Date.now(), errors: [] }; error = ''; } },
    active, setData(value: UsageResult | undefined) { data = value; }, setError(value: string) { error = value; }, setLoading(value: boolean) { loading = value; },
  };
}

test('模型用量面板复用查询快照，范围变化更新订阅且不发起额度读取', () => {
  const dom = installDom();
  const query = createQuery();
  let sessionId: string | null = 's1';
  let controller: ReturnType<typeof setupModelUsage> | undefined;
  try {
    controller = setupModelUsage({ getSessionId: () => sessionId, getAgent: () => 'codex', query: query.query,
      onOpenChange: (open, scope) => query.query.setActive(open ? ['codex', 'agy'] : ['codex'], open ? { scope, sessionId } : null) });
    dom.trigger.click();
    assert.equal(dom.trigger.getAttribute('aria-expanded'), 'true');
    const root = dom.body.children[0];
    assert.match(root.textContent, /Codex 额度较低 · <1% 剩余/);
    root.find(item => item.className === 'model-usage-quota-summary')?.click();
    assert.match(root.textContent, /已重置/);
    assert.match(root.textContent, /120/);
    assert.match(root.textContent, /后台每 5 分钟自动更新/);
    const allTab = root.find(item => item.className.includes('model-usage-tab') && item.textContent === '全部');
    allTab?.click();
    assert.equal(query.active.at(-1)?.scope, 'all');
    assert.deepEqual(query.active.at(-1)?.agents, ['codex', 'agy']);
    assert.match(root.textContent, /暂无可显示的用量/);
    assert.doesNotMatch(root.textContent, /总 Token/);
    sessionId = 's2'; controller.sync();
    assert.equal(query.active.at(-1)?.sessionId, 's2');
    controller.close();
    assert.equal(dom.trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(query.active.at(-1)?.scope, null);
  } finally { controller?.close(); dom.restore(); }
});

test('模型用量 pending 不显示为零，错误保留上次用量并提示', () => {
  const dom = installDom();
  const query = createQuery();
  let controller: ReturnType<typeof setupModelUsage> | undefined;
  try {
    query.setData({ rows: [], missing: 0, checkedAt: 0, errors: [], pending: true });
    controller = setupModelUsage({ getSessionId: () => 's1', getAgent: () => 'codex', query: query.query,
      onOpenChange: (open, scope) => query.query.setActive(open ? ['codex', 'agy'] : ['codex'], open ? { scope, sessionId: 's1' } : null) });
    dom.trigger.click();
    const root = dom.body.children[0];
    assert.match(root.textContent, /等待后台统计/);
    query.setData({ ...usage(35), pending: true, stale: true });
    controller.refreshView();
    assert.match(root.textContent, /35/);
    assert.doesNotMatch(root.textContent, /等待后台统计/);
    query.setData(usage(35)); query.setError('认证已过期');
    controller.refreshView();
    assert.match(root.textContent, /35/);
    assert.match(root.textContent, /刷新失败/);
    const refresh = root.find(item => item.getAttribute('aria-label') === '重新读取模型用量缓存');
    assert.equal(refresh?.title, '重新读取缓存（后台每 5 分钟自动更新）');
    refresh?.click();
    assert.match(root.textContent, /暂无可显示的用量/);
  } finally { controller?.close(); dom.restore(); }
});
