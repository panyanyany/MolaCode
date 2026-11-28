import assert from 'node:assert/strict';
import test from 'node:test';
import { PanelNode } from './user-input-panel-fixture';

/** 仅替代 DOM 和浏览器全局，使用历史消息的实际气泡入口。 */
test('旧重启中断提示只显示正文，压缩失败仍显示重试按钮', async () => {
  class BubbleNode extends PanelNode {
    appendChild(node: PanelNode) { this.append(node); return node; }
  }
  const browser = {
    document: { readyState: 'loading', addEventListener() {}, createElement: (tag: string) => new BubbleNode(tag) },
    location: { protocol: 'https:', host: 'example.test' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { addEventListener() {} },
  };
  const previous = Object.keys(browser).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(browser)) Object.defineProperty(globalThis, key, { configurable: true, value });
  try {
    const { createMsgElement } = await import('../../src/ui/chat/message-element');
    const interrupted = createMsgElement('system', 'Webcoding 服务在本次 Codex 任务完成前重启，原任务已中断；请点击重试继续。', [], {
      retryAction: { id: 'legacy', type: 'codex_interrupted_retry' },
    });
    assert.match(interrupted.querySelector('.msg-bubble')?.textContent || '', /原任务已中断。$/);
    assert.equal(interrupted.querySelector('button'), undefined);

    const compact = createMsgElement('system', '自动压缩失败，请点击重试。', [], {
      retryAction: { id: 'compact', type: 'codex_compact_retry' },
    });
    assert.equal(compact.querySelector('.msg-bubble')?.textContent, '自动压缩失败，请点击重试。');
    assert.equal(compact.querySelector('button')?.textContent, '清线程并携带历史重试');
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
