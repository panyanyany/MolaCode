import assert from 'node:assert/strict';
import test from 'node:test';
import { setupSidebarToolbar } from '../../src/ui/sidebar-toolbar';
import { SIDEBAR_SORT_STORAGE_KEY } from '../../src/ui/sidebar-ordering';

/** 最小 DOM 双替身只检查交互契约；尺寸和真实 focus 在浏览器验收。 */
test('搜索图标展开、过滤、Escape及再次点击收起，设置保存并恢复排序选择', () => {
  const originals = new Map(['document', 'window', 'localStorage'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const node = (hidden = false) => ({
    hidden, value: '', title: '', focused: false, attributes: new Map<string, string>(),
    listeners: new Map<string, (event: any) => void>(),
    classList: { toggle() {} },
    addEventListener(name: string, handler: (event: any) => void) { this.listeners.set(name, handler); },
    setAttribute(name: string, value: string) { this.attributes.set(name, value); },
    focus() { this.focused = true; },
  });
  const nodes = { 'sidebar-toolbar': node(), 'sidebar-search-toggle': node(), 'project-search-input': node(true),
    'sidebar-settings-btn': node(), 'sidebar-toolbar-actions': node() };
  const search = nodes['project-search-input'];
  const toggle = nodes['sidebar-search-toggle'];
  const storage = new Map<string, string>();
  let items: Array<{ label: string; action: () => void }> = [];
  const queries: string[] = [];
  let rendered = 0;
  const windowListeners = new Map<string, (event: any) => void>();
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { getElementById: (id: keyof typeof nodes) => nodes[id] } });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener: (name: string, listener: (event: any) => void) => windowListeners.set(name, listener) } });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) } });
    setupSidebarToolbar({ onSearchChange: query => queries.push(query), onSortChange: () => rendered++, showMenu: (_anchor, next) => { items = next; } });
    const clickSearch = () => toggle.listeners.get('click')!({});
    clickSearch();
    assert.equal(search.hidden, false);
    assert.equal(search.focused, true);
    assert.equal(nodes['sidebar-toolbar-actions'].hidden, true);
    assert.equal(toggle.attributes.get('aria-expanded'), 'true');
    search.value = 'demo';
    search.listeners.get('input')!({});
    nodes['sidebar-toolbar'].listeners.get('keydown')!({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    assert.equal(search.hidden, true);
    assert.equal(search.value, '');
    assert.equal(nodes['sidebar-toolbar-actions'].hidden, false);
    assert.deepEqual(queries, ['demo', '']);
    clickSearch(); clickSearch();
    assert.equal(search.hidden, true);
    const settings = () => nodes['sidebar-settings-btn'].listeners.get('click')!({ stopPropagation() {} });
    settings();
    assert.match(items[0].label, /^✓/);
    items[1].action(); settings();
    assert.equal(storage.get(SIDEBAR_SORT_STORAGE_KEY), 'updated');
    assert.match(items[1].label, /^✓/);
    items[0].action();
    assert.equal(storage.get(SIDEBAR_SORT_STORAGE_KEY), 'default');
    assert.equal(rendered, 2);
    windowListeners.get('storage')!({ key: SIDEBAR_SORT_STORAGE_KEY });
    assert.equal(rendered, 3);
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
