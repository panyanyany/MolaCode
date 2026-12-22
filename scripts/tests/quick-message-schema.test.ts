import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { normalizeQuickMessagesConfig } from '../../srv/quick-messages';
import { setupSettingsHandlers } from '../../srv/settings-handlers';
import { createQuickMessagesController } from '../../src/ui/quick-messages';
import { QUICK_MESSAGE_SAVE_VERSION } from '../../src/shared/quick-message-protocol';
import {
  importQuickMessageConfig,
  normalizeQuickMessageConfig,
  serializeQuickMessageConfig,
} from '../../src/ui/quick-message-schema';

const quickMessageFixture = {
  groups: [],
  items: [
    { id: 'qm-now', text: 'send now', groupId: null, order: 1, immediateSend: true },
    { id: 'qm-later', text: 'fill only', groupId: null, order: 2 },
  ],
};

test('quick message schema preserves immediate send flag on client and server', () => {
  const clientConfig = normalizeQuickMessageConfig(quickMessageFixture);
  const serverConfig = normalizeQuickMessagesConfig(quickMessageFixture);

  assert.equal(clientConfig.items[0].immediateSend, true);
  assert.equal(clientConfig.items[1].immediateSend, false);
  assert.equal(serializeQuickMessageConfig(clientConfig).items[0].immediateSend, true);
  assert.equal(serverConfig.items[0].immediateSend, true);
  assert.equal(serverConfig.items[1].immediateSend, false);
});

test('quick message import merges groups by name and skips duplicate messages', () => {
  const result = importQuickMessageConfig(
    normalizeQuickMessageConfig({
      groups: [{ id: 'existing-group', name: '代码', order: 1 }],
      items: [{ id: 'existing-item', text: '已有消息', groupId: 'existing-group', order: 1, immediateSend: false }],
    }),
    {
      version: 1,
      groups: [
        { id: 'imported-group', name: '代码', order: 1 },
        { id: 'new-group', name: '测试', order: 2 },
      ],
      items: [
        { id: 'duplicate', text: '已有消息', groupId: 'imported-group', order: 1, immediateSend: true },
        { id: 'new-item', text: '新消息', groupId: 'new-group', order: 2, immediateSend: true },
      ],
    },
  );

  assert.equal(result.addedGroups, 1);
  assert.equal(result.addedItems, 1);
  assert.equal(result.skippedItems, 1);
  assert.equal(result.config.groups.length, 2);
  assert.equal(result.config.items.length, 2);
  assert.equal(result.config.items[0].immediateSend, false);
  assert.equal(result.config.items[1].immediateSend, true);
  assert.equal(result.config.items[1].groupId, result.config.groups.find((group) => group.name === '测试')?.id);
});

test('quick message import rejects malformed content without a partial result', () => {
  assert.throws(
    () => importQuickMessageConfig(normalizeQuickMessageConfig({ groups: [], items: [] }), {
      version: 1,
      groups: [],
      items: [{ text: '错误', immediateSend: 'yes' }],
    }),
    /immediateSend.*布尔值/,
  );
  assert.throws(
    () => importQuickMessageConfig(normalizeQuickMessageConfig({ groups: [], items: [] }), []),
    /必须包含非空字符串/,
  );
});

test('quick message import preserves existing items when limit is reached', () => {
  const result = importQuickMessageConfig(
    normalizeQuickMessageConfig({ groups: [], items: [{ text: '已有消息' }] }),
    { version: 1, groups: [], items: [{ text: '新消息' }] },
    1,
  );

  assert.equal(result.addedItems, 0);
  assert.equal(result.limitedItems, 1);
  assert.deepEqual(result.config.items.map((item) => item.text), ['已有消息']);
});

test('quick message import and server save preserve a new group beyond the former 24-item cap', () => {
  // 模拟已有 23 条、一次导入 10 条的情况，走完浏览器序列化及服务端规范化。
  const existing = Array.from({ length: 23 }, (_, index) => `已有消息 ${index + 1}`);
  const texts = Array.from({ length: 10 }, (_, index) => `新消息 ${index + 1}`);
  const result = importQuickMessageConfig(normalizeQuickMessageConfig(existing), {
    groups: [{ id: 'new-group', name: '测试分组' }],
    items: texts.map((text, index) => ({ text, groupId: 'new-group', order: index + 1 })),
  });

  assert.equal(result.addedItems, 10);
  assert.equal(result.limitedItems, 0);
  const saved = normalizeQuickMessagesConfig(serializeQuickMessageConfig(result.config));
  assert.deepEqual(saved.items.map((item) => item.text), [...existing, ...texts]);
  assert.deepEqual(saved.items.slice(23).map((item) => item.groupId), Array(10).fill(saved.groups[0].id));
});

const nearlyFullMessages = Array.from({ length: 254 }, (_, index) => `已有消息 ${index + 1}`);

test('批量导入填满剩余名额并统计超限条数', () => {
  const result = importQuickMessageConfig(normalizeQuickMessageConfig(nearlyFullMessages), ['新消息', '超限消息']);

  assert.equal(result.addedItems, 1);
  assert.equal(result.limitedItems, 1);
  assert.deepEqual(result.config.items.map((item) => item.text), [...nearlyFullMessages, '新消息']);
});

function createControllerHarness(
  context: TestContext,
  overrides: Partial<Parameters<typeof createQuickMessagesController>[0]> = {},
) {
  const writes = context.mock.fn();
  const send = context.mock.fn();
  const notifications: string[] = [];
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => null, setItem: writes },
  });
  context.after(() => {
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });

  const controller = createQuickMessagesController({
    storageKey: 'quick-messages-test',
    limit: 255,
    getAuthToken: () => null,
    send,
    showToast: (message) => notifications.push(message),
    panel: null, list: null, toggle: null, saveButton: null, groupTabs: null,
    addGroupButton: null, exportButton: null, importButton: null, importInput: null,
    input: { value: '' } as HTMLTextAreaElement,
    autoResize: context.mock.fn(),
    sendMessage: context.mock.fn(),
    ...overrides,
  });
  return { controller, writes, send, notifications };
}

test('手动保存达到 255 条后提示并保留已有消息，仍可置顶已有消息', (context) => {
  const full = normalizeQuickMessageConfig([...nearlyFullMessages, '第 255 条']);
  const { controller, writes, notifications } = createControllerHarness(context);
  controller.applyFromServer(full);
  writes.mock.resetCalls();

  assert.equal(controller.save('超限消息', { source: 'history' }), false);
  assert.match(notifications.at(-1) ?? '', /255 条上限/);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(controller.has('第 255 条'), true);
  assert.equal(controller.has('超限消息'), false);
  assert.equal(controller.save('第 255 条'), true);
});

test('服务端接受 255 条并拒绝第 256 条，发送错误提示且保留已保存配置', (context) => {
  const send = context.mock.fn();
  const write = context.mock.fn();
  const sender = {};
  const handlers = setupSettingsHandlers({
    quickMessagesConfigPath: 'quick-messages.json',
    writeCachedJsonConfig: write,
    wsSend: send,
  });

  const full = normalizeQuickMessageConfig([...nearlyFullMessages, '第 255 条']);
  handlers.handleSaveQuickMessages(sender, { ...full, saveVersion: QUICK_MESSAGE_SAVE_VERSION });
  assert.equal(write.mock.callCount(), 1);
  assert.equal(send.mock.calls[0].arguments[1].items.length, 255);

  handlers.handleSaveQuickMessages(sender, { ...full, items: [...full.items, { text: '第 256 条' }] });
  assert.equal(write.mock.callCount(), 1);
  const [recipient, notice] = send.mock.calls[1].arguments;
  assert.equal(recipient, sender);
  assert.equal(notice.type, 'quick_messages_save_error');
  assert.match(notice.message, /255 条/);
});

test('旧客户端提交截断快照时保护已保存消息，新客户端可正常删除消息', (context) => {
  const sender = {};
  const current = normalizeQuickMessagesConfig(nearlyFullMessages.slice(0, 33));
  const write = context.mock.fn();
  const send = context.mock.fn();
  const notifyUpgrade = context.mock.fn();
  const handlers = setupSettingsHandlers({
    quickMessagesConfigPath: 'quick-messages.json',
    readCachedJsonConfig: () => current,
    writeCachedJsonConfig: write,
    wsSend: send,
    notifyQuickMessagesClientUpgrade: notifyUpgrade,
  });
  const truncated = { ...current, items: current.items.slice(0, 24) };

  handlers.handleSaveQuickMessages(sender, truncated);
  assert.equal(write.mock.callCount(), 0);
  assert.deepEqual(notifyUpgrade.mock.calls[0].arguments, [sender]);
  assert.match(send.mock.calls[0].arguments[1].message, /刷新页面/);

  handlers.handleSaveQuickMessages(sender, { ...truncated, saveVersion: QUICK_MESSAGE_SAVE_VERSION });
  assert.deepEqual(write.mock.calls[0].arguments[1], truncated);
});

test('本地存储配额错误后仍接受服务端配置并发送保存请求', (context) => {
  const { controller, writes, send } = createControllerHarness(context, { getAuthToken: () => 'test-token' });
  context.mock.method(console, 'warn', () => {});
  writes.mock.mockImplementation(() => {
    throw new DOMException('quota exceeded', 'QuotaExceededError');
  });

  controller.applyFromServer(normalizeQuickMessageConfig(['已有消息']));
  assert.equal(controller.save('新消息'), true);
  assert.deepEqual(send.mock.calls[0].arguments[0].items.map((item: { text: string }) => item.text), ['新消息', '已有消息']);
});

test('通过文件输入部分导入时提示超限条数，并发送完整配置', async (context) => {
  const importInput = Object.assign(new EventTarget(), {
    files: [{ text: async () => JSON.stringify({
      groups: [],
      items: [{ text: '后导入', order: 2 }, { text: '先导入', order: 1 }],
    }) }],
    value: 'fixture.json',
  });
  const { controller, send, notifications } = createControllerHarness(context, {
    getAuthToken: () => 'test-token',
    importInput: importInput as unknown as HTMLInputElement,
  });
  controller.applyFromServer(normalizeQuickMessageConfig(nearlyFullMessages));

  importInput.dispatchEvent(new Event('change'));
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.match(notifications.at(-1) ?? '', /255 条上限.*超限未导入 1 条/);
  const payload = send.mock.calls[0].arguments[0];
  assert.equal(payload.saveVersion, QUICK_MESSAGE_SAVE_VERSION);
  assert.deepEqual(payload.items.map((item: { text: string }) => item.text), [...nearlyFullMessages, '先导入']);
});

test('输入更新及关闭面板渲染只更新按钮，跳过列表和分组', (context) => {
  const input = { value: '输入内容' } as HTMLTextAreaElement;
  const saveButton = { disabled: true } as HTMLButtonElement;
  const panel = { hidden: false } as HTMLElement;
  const toggle = { setAttribute: context.mock.fn() } as unknown as HTMLElement;
  const list = { innerHTML: '原列表' } as HTMLElement;
  const groupTabs = { innerHTML: '原分组' } as HTMLElement;
  const { controller } = createControllerHarness(context, { input, saveButton, panel, toggle, list, groupTabs });

  controller.render();
  assert.equal(panel.hidden, true);
  assert.equal(saveButton.disabled, false);
  input.value = '';
  controller.updateSaveButton();
  assert.equal(saveButton.disabled, true);
  assert.equal(list.innerHTML, '原列表');
  assert.equal(groupTabs.innerHTML, '原分组');
});

test('首页拒绝快捷消息立即发送时保留草稿，普通填入和合法立即发送不变', (context) => {
  class FakeElement {
    children: FakeElement[] = [];
    listeners = new Map<string, (event: any) => void>();
    innerHTML = '';
    hidden = false;
    disabled = false;
    value = '';
    textContent = '';
    className = '';
    title = '';
    type = '';
    setAttribute() {}
    appendChild(child: FakeElement) { this.children.push(child); return child; }
    addEventListener(type: string, listener: (event: any) => void) { this.listeners.set(type, listener); }
    click() { this.listeners.get('click')?.({ stopPropagation() {} }); }
    focus() {}
  }
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => new FakeElement() } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem() {} } });
  context.after(() => {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });

  const input = Object.assign(new FakeElement(), { value: '原草稿', focus: context.mock.fn() }) as unknown as HTMLTextAreaElement;
  const list = new FakeElement();
  const sendMessage = context.mock.fn();
  let canSend = false;
  const controller = createQuickMessagesController({
    storageKey: 'quick-message-home-guard-test', limit: 255, getAuthToken: () => null,
    send: context.mock.fn(), showToast() {}, panel: new FakeElement() as any, list: list as any,
    toggle: new FakeElement() as any, saveButton: new FakeElement() as any, groupTabs: null,
    addGroupButton: null, exportButton: null, importButton: null, importInput: null,
    input, autoResize: context.mock.fn(), sendMessage,
    canSendImmediately: () => canSend,
  });
  controller.applyFromServer({ items: [
    { id: 'quick-now', text: '立即消息', groupId: null, order: 1, immediateSend: true },
    { id: 'quick-fill', text: '填入消息', groupId: null, order: 2, immediateSend: false },
  ] });
  controller.setPanelOpen(true);

  const immediate = list.children[0].children[0];
  assert.equal(immediate.textContent, '立即消息');
  assert.equal(immediate.title, '立即消息');
  assert.match(immediate.className, /immediate-send/);
  immediate.click();
  assert.equal(input.value, '原草稿');
  assert.equal(sendMessage.mock.callCount(), 0);

  list.children[1].children[0].click();
  assert.equal(input.value, '填入消息');
  assert.equal(sendMessage.mock.callCount(), 0);

  canSend = true;
  list.children[0].children[0].click();
  assert.equal(input.value, '立即消息');
  assert.equal(sendMessage.mock.callCount(), 1);
});
