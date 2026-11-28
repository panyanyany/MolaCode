import assert from 'node:assert/strict';
import test from 'node:test';

/** 使用真实列表生成的行监听器；只替换 DOM，按键默认输入另外由真实浏览器覆盖。 */
test('会话行只处理自身的 Enter/空格，不能拦截重命名输入框和操作按钮', async () => {
  class Node {
    children: Node[] = []; className = ''; dataset = {}; style = {}; scrollTop = 0;
    textContent = ''; innerHTML = ''; title = '';
    listeners = new Map<string, (event: unknown) => void>();
    constructor(public tagName: string) {}
    appendChild(child: Node) { this.children.push(child); return child; }
    closest(selector: string) { return selector === '.session-item-edit-input' && this.className === 'session-item-edit-input' ? this : null; }
    setAttribute() {}
    addEventListener(name: string, listener: (event: unknown) => void) { this.listeners.set(name, listener); }
  }
  const keys = ['localStorage', 'location', 'document', 'window', 'Element'];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const list = new Node('div');
  try {
    const values = {
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      location: { protocol: 'http:', host: 'localhost' }, window: { addEventListener() {} },
      Element: Node,
      document: { readyState: 'loading', addEventListener() {},
        getElementById: (id: string) => id === 'session-list' ? list : null,
        createElement: (tag: string) => new Node(tag), createDocumentFragment: () => new Node('fragment') },
    };
    for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: values[key as keyof typeof values] });
    const sidebar = await import('../../src/ui/sidebar');
    const opened: string[] = [];
    sidebar.setupSidebarHandlers({ getProjects: () => [], getSelectedAgent: () => 'codex', getSavedModeForAgent: () => 'yolo',
      getSkipDeleteConfirm: () => false, setPendingProjectSaveCallback() {}, openSession: id => { opened.push(id); },
      resetChatView() {}, renderWorkspaceInsights() {}, showDeleteConfirm() {},
      getVisibleSessions: () => [{ id: 'rename-keyboard', agent: 'codex', title: '原名称' }] });
    sidebar.renderSessionList();
    const row = list.children[0].children[0];
    const handle = row.listeners.get('keydown')!;
    // 错误示范：只判断 key 会 preventDefault 掉输入框空格，还会让按钮键盘操作变成切会话。
    for (const tagName of ['input', 'button']) {
      const child = new Node(tagName); row.appendChild(child);
      if (tagName === 'input') {
        child.className = 'session-item-edit-input';
        row.listeners.get('click')!({ target: child });
      }
      for (const key of [' ', 'Enter']) {
        let prevented = false;
        handle({ key, target: child, preventDefault: () => { prevented = true; } });
        assert.equal(prevented, false, `${tagName} 的 ${JSON.stringify(key)} 不得被行拦截`);
      }
    }
    assert.deepEqual(opened, []);
    for (const key of [' ', 'Enter']) {
      let prevented = false;
      handle({ key, target: row, preventDefault: () => { prevented = true; } });
      assert.equal(prevented, true);
    }
    assert.deepEqual(opened, ['rename-keyboard', 'rename-keyboard']);
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
  }
});
