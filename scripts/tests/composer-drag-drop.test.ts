import assert from 'node:assert/strict';
import test from 'node:test';

class FakeClassList {
  private readonly set = new Set<string>();
  add(name: string) { this.set.add(name); }
  remove(name: string) { this.set.delete(name); }
  toggle(name: string, force?: boolean) {
    if (force === undefined) {
      if (this.set.has(name)) this.set.delete(name);
      else this.set.add(name);
      return this.set.has(name);
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return force;
  }
  contains(name: string) { return this.set.has(name); }
}

class FakeElement {
  listeners = new Map<string, Array<(e: any) => void>>();
  classList = new FakeClassList();
  hidden = true;
  value = '';
  dataset: Record<string, string> = {};
  parent: FakeElement | null = null;

  constructor(private readonly matchesArea = false) {}

  addEventListener(type: string, handler: (e: any) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }
  closest(selector: string) {
    if (selector === '.input-area') {
      let cur: FakeElement | null = this;
      while (cur) {
        if (cur.matchesArea) return cur;
        cur = cur.parent;
      }
    }
    return null;
  }
  dispatchBubble(type: string, event: any) {
    let cur: FakeElement | null = this;
    event.stopped = false;
    event.defaultPrevented = false;
    event.preventDefault = () => { event.defaultPrevented = true; };
    event.stopPropagation = () => { event.stopped = true; };
    while (cur && !event.stopped) {
      for (const handler of cur.listeners.get(type) ?? []) {
        handler(event);
      }
      cur = cur.parent;
    }
  }
  setAttribute() {}
  focus() {}
  click() {}
}

test('拖放文件到嵌套的 .input-wrapper 只触发一次上传且正确清理高亮状态', async () => {
  const prevDoc = (globalThis as any).document;
  const prevWin = (globalThis as any).window;
  const prevLoc = (globalThis as any).location;
  const prevStorage = (globalThis as any).localStorage;
  const winListeners = new Map<string, Array<(e: any) => void>>();
  (globalThis as any).location = { protocol: 'http:', host: 'localhost' };
  (globalThis as any).localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  (globalThis as any).document = {
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener() {},
  };
  (globalThis as any).window = {
    addEventListener: (type: string, handler: (e: any) => void) => {
      const list = winListeners.get(type) ?? [];
      list.push(handler);
      winListeners.set(type, list);
    },
  };

  try {
    const { bindComposerUi } = await import('../../src/ui/composer-bindings');
    const inputArea = new FakeElement(true);
    const inputWrapper = new FakeElement(false);
    inputWrapper.parent = inputArea;
    const msgInput = new FakeElement(false);
    msgInput.parent = inputWrapper;
    const calls: any[][] = [];

    bindComposerUi({
      sendBtn: new FakeElement() as any,
      abortBtn: new FakeElement() as any,
      newChatBtn: new FakeElement() as any,
      skillToggle: new FakeElement() as any,
      skillMenu: { isPanelOpen: () => false, open: async () => {}, closePanel() {} } as any,
      quickMessageToggle: null,
      commandToggle: null,
      modeControlButton: null,
      modeControlLabel: null,
      modeControlPanel: null,
      effortControlButton: null,
      effortControlLabel: null,
      effortControlPanel: null,
      providerControlButton: null,
      providerControlLabel: null,
      providerControlPanel: null,
      saveQuickMessageBtn: null,
      attachBtn: null,
      imageUploadInput: null,
      modeSelect: new FakeElement() as any,
      msgInput: msgInput as any,
      cmdMenu: new FakeElement() as any,
      quickMessagesController: { isPanelOpen: () => false, setPanelOpen() {}, save: () => false, updateSaveButton() {}, render() {} } as any,
      voiceInputController: { isActive: () => false, stop() {}, toggle() {}, updateButton() {} } as any,
      mobileEnterDebug: { logInput() {}, handleBeforeInput() {}, logKeydown() {}, logAction() {} } as any,
      sessionState: { currentMode: 'default', currentAgent: 'codex', currentSessionId: 's1' } as any,
      providerDirectoryProvider: () => null,
      opencodeProviderDirectoryProvider: () => null,
      composeState: {} as any,
      send() {},
      selectedAgentProvider: () => 'codex',
      isMobileInputMode: () => false,
      openNewChatMenu() {},
      modelPickerController: { open() {}, close() {}, isOpen: () => false } as any,
      sendMessage() {},
      sendAbort() {},
      autoResize() {},
      showCmdMenu() {},
      hideCmdMenu() {},
      navigateCmdMenu() {},
      selectCmdMenuItem() {},
      handleSelectedImageFiles: (files) => { calls.push(Array.from(files || [])); },
      setMode() {},
    });

    const sampleFile = { name: 'report.pdf', size: 128, type: 'application/pdf' };
    // 先拖入外层再跨入内层（模拟 dragDepth 递增/递减），最后拖放至 .input-wrapper（冒泡到 .input-area）
    inputArea.dispatchBubble('dragenter', { dataTransfer: { types: ['Files'], files: [] } });
    inputWrapper.dispatchBubble('dragenter', { dataTransfer: { types: ['Files'], files: [] } });
    inputWrapper.dispatchBubble('dragleave', { dataTransfer: { types: ['Files'], files: [] } });
    assert.equal(inputArea.classList.contains('is-dragover'), true, '跨子元素 dragleave 不应提前清除高亮');
    inputWrapper.dispatchBubble('dragover', { dataTransfer: { types: ['Files'], files: [], dropEffect: '' } });
    const dropEvent: any = { dataTransfer: { types: ['Files'], files: [sampleFile] } };
    inputWrapper.dispatchBubble('drop', dropEvent);

    assert.equal(calls.length, 1, '单次拖放不得因父子容器双监听触发两次上传');
    assert.deepEqual(calls[0], [sampleFile]);
    assert.equal(inputArea.classList.contains('is-dragover'), false);
    assert.equal(dropEvent.stopped, true);
    assert.equal(dropEvent.defaultPrevented, true);

    // 空文件拖放也应清理高亮且不触发上传
    msgInput.dispatchBubble('dragenter', { dataTransfer: { types: ['Files'], files: [] } });
    assert.equal(inputArea.classList.contains('is-dragover'), true);
    msgInput.dispatchBubble('drop', { dataTransfer: { types: ['Files'], files: [] } });
    assert.equal(inputArea.classList.contains('is-dragover'), false);
    assert.equal(calls.length, 1);
  } finally {
    (globalThis as any).document = prevDoc;
    (globalThis as any).window = prevWin;
    (globalThis as any).location = prevLoc;
    (globalThis as any).localStorage = prevStorage;
  }
});
