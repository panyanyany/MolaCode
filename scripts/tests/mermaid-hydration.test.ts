import assert from 'node:assert/strict';
import test from 'node:test';

// 模拟脚本尚未加载的真实边界，而不是直接向水合入口注入已就绪的引擎。
test('Mermaid 加载期间显示绘图状态，完成后保留用户切回源码的选择', async () => {
  const classes = new Set<string>();
  const attributes = new Map<string, string>();
  const button = { textContent: 'View' };
  const pane = {
    textContent: '', shadow: { innerHTML: '' },
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    attachShadow() { return this.shadow; },
  };
  const wrapper = {
    dataset: {} as Record<string, string>, isConnected: true,
    classList: {
      add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name),
      contains: (name: string) => classes.has(name),
    },
    querySelector: (selector: string) => selector === 'code' ? { textContent: 'flowchart TD; A-->B' }
      : selector === '.mermaid-display' ? pane : button,
  };
  let script: { onload?: () => void };
  const originalDescriptors = new Map(['document', 'window', 'MutationObserver', 'location', 'localStorage', 'requestAnimationFrame'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
    Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: () => 1 });
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: 'localhost' } });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      readyState: 'loading', addEventListener() {},
      getElementById: (id: string) => id === 'messages' ? {
        matches: () => false, querySelectorAll: () => [wrapper],
      } : null,
      createElement: () => (script = {}),
      head: { appendChild() {} },
    } });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {
      mermaid: { initialize() {}, render: async () => ({ svg: '<svg></svg>' }) },
    } });
    Object.defineProperty(globalThis, 'MutationObserver', { configurable: true, value: class { observe() {} } });
    const { setupMermaidRendering } = await import('../../src/ui/chat/mermaid');
    setupMermaidRendering();
    assert.equal(wrapper.dataset.mermaidState, 'loading');
    assert.equal(classes.has('preview-mode'), true);
    assert.equal(button.textContent, 'Source');
    assert.equal(pane.textContent, '正在绘制图表…');
    assert.equal(attributes.get('aria-busy'), 'true');
    // 等待队列开始加载后，模拟用户先查看源码，再让脚本完成。
    await new Promise(resolve => setImmediate(resolve));
    wrapper.dataset.mermaidView = 'source';
    classes.delete('preview-mode');
    script.onload();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(wrapper.dataset.mermaidState, 'ready');
    assert.equal(classes.has('preview-mode'), false);
    assert.equal(button.textContent, 'View');
    assert.equal(attributes.get('aria-busy'), 'false');
    assert.match(pane.shadow.innerHTML, /<svg>/);
  } finally {
    for (const [key, descriptor] of originalDescriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
