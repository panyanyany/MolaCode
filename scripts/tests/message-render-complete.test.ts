import assert from 'node:assert/strict';
import test from 'node:test';

// 只提供 dom.ts 需要的 dataset 能力；渲染完成标记的读写必须走 dom 访问器。
function installMessagesDivMock(initial: Record<string, string> = {}) {
  const messagesDiv = { dataset: { ...initial } };
  Object.defineProperty(globalThis, 'document', {
    value: { getElementById: (id: string) => (id === 'messages' ? messagesDiv : null) },
    configurable: true,
  });
  return messagesDiv;
}

test('渲染完成标记按会话判定归属，跨会话消息树一律视为未完成', async () => {
  const { isMessageRenderComplete, setMessageRenderComplete } = await import('../../src/ui/chat/dom');
  const messagesDiv = installMessagesDivMock({ renderSessionId: 'session-a', renderComplete: 'true' });

  // 同一会话：整棵树渲染完成后才允许跳过重绘。
  assert.equal(isMessageRenderComplete('session-a'), true);
  // 另一个会话：上一个会话遗留的完成标记不能复用到本会话。
  assert.equal(isMessageRenderComplete('session-b'), false);
  // 不传会话时只反映标记本身，供纯诊断调用方（window 级诊断日志）使用。
  assert.equal(isMessageRenderComplete(), true);

  // 分批渲染开始后同一会话必须回到未完成。
  setMessageRenderComplete(false);
  assert.equal(messagesDiv.dataset.renderComplete, 'false');
  assert.equal(isMessageRenderComplete('session-a'), false);

  setMessageRenderComplete(true);
  assert.equal(messagesDiv.dataset.renderComplete, 'true');
  assert.equal(isMessageRenderComplete('session-a'), true);
});

test('缺少消息区节点时按已完成处理，写入为安全 no-op', async () => {
  const { isMessageRenderComplete, setMessageRenderComplete } = await import('../../src/ui/chat/dom');
  Object.defineProperty(globalThis, 'document', {
    value: { getElementById: () => null },
    configurable: true,
  });

  assert.equal(isMessageRenderComplete('session-a'), true);
  setMessageRenderComplete(false);
});
