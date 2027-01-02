import test from 'node:test';
import assert from 'node:assert/strict';
import { assistantCopyText } from '../../src/ui/assistant-copy';

/** 模拟气泡直属节点，包括带有文本属性的工具和元数据。 */
function segment(kind: string, raw: string) {
  return { classList: { contains: (name: string) => name === kind }, getAttribute: () => raw };
}

test('保留正文缩进和尾换行，工具与元数据不参与，点击时读取最新流式段', () => {
  const children = [segment('msg-segment-text', '    code'), segment('tool-call', 'secret'), segment('msg-meta-bar', '复制')];
  const bubble = { children } as unknown as Element;
  assert.equal(assistantCopyText(bubble, 'markdown'), '    code');
  children.push(segment('msg-segment-text', '**end**\n'));
  assert.equal(assistantCopyText(bubble, 'markdown'), '    code\n\n**end**\n');
});

test('纯工具消息不回退到气泡全文', () => {
  assert.equal(assistantCopyText({ children: [segment('tool-call', 'secret')] } as unknown as Element, 'plain'), '');
  assert.equal(assistantCopyText(null, 'markdown'), '');
});
