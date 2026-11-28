import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionTitleEditor } from '../../src/ui/session-title-editor';

/** DOM 边界夹具；移除焦点节点会触发 blur，原生事件顺序另由 Playwright 验证。 */
function withEditor(run: (fixture: ReturnType<typeof createFixture>) => void): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try { run(createFixture()); }
  finally {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  }
}

function createFixture() {
  const doc = { activeElement: null as Node | null, createElement: () => new Node() };
  class Node {
    className = ''; dataset: Record<string, string> = {}; style = { display: '' };
    children: Node[] = []; parent: Node | null = null;
    value = ''; textContent = ''; title = ''; maxLength = 0;
    selectionStart = 0; selectionEnd = 0; selectionDirection = 'none';
    listeners = new Map<string, (event?: any) => void>();
    setAttribute() {}
    addEventListener(name: string, listener: (event?: any) => void) { this.listeners.set(name, listener); }
    append(child: Node) { child.parent = this; this.children.push(child); }
    querySelectorAll(selector: string): Node[] {
      return this.children.flatMap(child => [
        ...(child.className === selector.slice(1) ? [child] : []), ...child.querySelectorAll(selector),
      ]);
    }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0]; }
    replaceWith(next: Node) {
      if (!this.parent) return;
      const parent = this.parent; parent.children[parent.children.indexOf(this)] = next;
      next.parent = parent; this.parent = null;
      if (doc.activeElement === this) this.blur();
    }
    focus() { if (doc.activeElement !== this) doc.activeElement?.blur(); doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = null; this.listeners.get('blur')?.(); }
    select() { this.setSelectionRange(0, this.value.length); }
    setSelectionRange(start: number, end: number, direction = 'none') {
      this.selectionStart = start; this.selectionEnd = end; this.selectionDirection = direction;
    }
    key(key: string, options = {}) { this.listeners.get('keydown')?.({ key, preventDefault() {}, ...options }); }
  }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  const list = new Node();
  const sent: { sessionId: string; title: string }[] = [];
  const editor = createSessionTitleEditor((sessionId, title) => { sent.push({ sessionId, title }); });
  /** 重新生成整行，保留真实应用中的卸载 blur 和新权威标题。 */
  function render(title = '原名称', id = 's1') {
    doc.activeElement?.blur(); list.children = [];
    const row = new Node(); row.className = 'session-item'; row.dataset.id = id;
    const span = new Node(); span.className = 'session-item-title'; span.textContent = title;
    const right = new Node(); right.className = 'session-item-right';
    row.append(span); row.append(right); list.append(row); return row;
  }
  const row = render();
  editor.start(row as unknown as HTMLElement, { id: 's1', title: '原名称' });
  return { editor, list: list as unknown as HTMLElement, sent, render, doc,
    input: row.querySelector('.session-item-edit-input')!, row };
}

test('重绘不提交草稿，恢复选区后主动失焦只保存一次', () => withEditor(f => {
  f.input.value = '  中文 会话  B  '; f.input.setSelectionRange(2, 6, 'backward');
  f.editor.preserveDuringRender(f.list, () => { f.render(); });
  assert.deepEqual(f.sent, []);
  assert.equal(f.doc.activeElement, f.input);
  assert.deepEqual([f.input.selectionStart, f.input.selectionEnd, f.input.selectionDirection], [2, 6, 'backward']);
  f.input.blur(); f.input.blur();
  assert.deepEqual(f.sent, [{ sessionId: 's1', title: '中文 会话  B' }]);
}));

test('输入法组合键和229不结束编辑，组合结束的Enter才保存', () => withEditor(f => {
  f.input.value = '中文 新名称';
  f.input.key('Enter', { isComposing: true }); f.input.key('Escape', { isComposing: true });
  f.input.key('Enter', { keyCode: 229 }); f.input.key('Escape', { which: 229 });
  assert.equal(f.doc.activeElement, f.input); assert.deepEqual(f.sent, []);
  f.input.key('Enter');
  assert.deepEqual(f.sent, [{ sessionId: 's1', title: '中文 新名称' }]);
}));

test('远端更新保留本地草稿，取消恢复最新权威名称且不发送', () => withEditor(f => {
  f.input.value = '本地草稿';
  let updated: ReturnType<typeof f.render>;
  f.editor.preserveDuringRender(f.list, () => { updated = f.render('远端 新名称'); });
  assert.equal(f.input.value, '本地草稿');
  f.input.key('Escape');
  assert.deepEqual(f.sent, []);
  assert.equal(updated!.querySelector('.session-item-title')!.textContent, '远端 新名称');
}));

test('会话移除后不提交，旧输入框失焦也不能影响新的编辑归属', () => withEditor(f => {
  f.input.value = '删除中的草稿';
  let next: ReturnType<typeof f.render>;
  f.editor.preserveDuringRender(f.list, () => { next = f.render('另一个会话', 's2'); });
  f.editor.start(next! as unknown as HTMLElement, { id: 's2', title: '另一个会话' });
  f.input.blur(); f.input.key('Escape');
  const nextInput = next!.querySelector('.session-item-edit-input')!;
  nextInput.value = '新会话 名称'; nextInput.key('Enter');
  assert.deepEqual(f.sent, [{ sessionId: 's2', title: '新会话 名称' }]);
}));

test('重绘失败保留原异常并释放旧编辑器，后续blur不得提交', () => withEditor(f => {
  const error = new Error('render failed'); f.input.value = '错误路径草稿';
  assert.throws(() => f.editor.preserveDuringRender(f.list, () => { throw error; }), thrown => thrown === error);
  f.input.blur(); assert.deepEqual(f.sent, []);
}));
