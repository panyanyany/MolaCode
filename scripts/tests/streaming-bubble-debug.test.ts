import test from 'node:test';
import assert from 'node:assert/strict';

type DebugSettingsForTest = {
  sessionReply: boolean;
  codexBubble: boolean;
};

function fakeTextSegment(rawText: string) {
  return {
    classList: { contains: (value: string) => value === 'msg-segment-text' },
    dataset: { rawText },
    textContent: '',
  };
}

function fakeToolSegment() {
  return {
    classList: { contains: (value: string) => value === 'tool-call' },
    dataset: {},
    textContent: '工具输出不应该进入调试负载',
  };
}

function fakeBubble(textSegments: ReturnType<typeof fakeTextSegment>[], toolSegments: ReturnType<typeof fakeToolSegment>[]) {
  const nodes = [...textSegments, ...toolSegments];
  return {
    querySelectorAll(selector: string) {
      if (selector === '.msg-segment-text') return textSegments;
      if (selector === '.tool-call') return toolSegments;
      if (selector === '.msg-segment') return nodes;
      return [];
    },
  };
}

test('Codex 气泡诊断必须同时受会话日志和气泡增量开关控制', async () => {
  const { applyDebugSettings, isCodexBubbleDebugEnabled } = await import('../../src/ui/session-debug');

  applyDebugSettings({ sessionReply: true, codexBubble: false });
  assert.equal(isCodexBubbleDebugEnabled(), false);
  applyDebugSettings({ sessionReply: false, codexBubble: true });
  assert.equal(isCodexBubbleDebugEnabled(), false);
  applyDebugSettings({ sessionReply: true, codexBubble: true });
  assert.equal(isCodexBubbleDebugEnabled(), true);
  applyDebugSettings({});
});

test('流式气泡重建摘要统计文本与工具段且不暴露消息原文', async () => {
  const { summarizeStreamingBubbleForDebug } = await import('../../src/ui/chat/streaming-debug');
  const secretText = '这是一段不应该出现在日志里的秘密';
  const bubble = fakeBubble([fakeTextSegment(secretText)], [fakeToolSegment()]);

  const summary = summarizeStreamingBubbleForDebug(bubble as unknown as Element);
  assert.equal(summary.textSegmentCount, 1);
  assert.equal(summary.textCharacterCount, secretText.length);
  assert.equal(summary.toolCallCount, 1);
  assert.equal(summary.hasTextSegment, true);
  assert.equal(JSON.stringify(summary).includes(secretText), false);
});

test('只有工具段时摘要显式标记缺失文本段', async () => {
  const { summarizeStreamingBubbleForDebug } = await import('../../src/ui/chat/streaming-debug');
  const bubble = fakeBubble([], [fakeToolSegment(), fakeToolSegment()]);

  const summary = summarizeStreamingBubbleForDebug(bubble as unknown as Element);
  assert.equal(summary.textSegmentCount, 0);
  assert.equal(summary.toolCallCount, 2);
  assert.equal(summary.hasTextSegment, false);
});

test('流式 segments 摘要保持类型计数并折叠工具组', async () => {
  const { summarizeStreamingSegmentsForDebug } = await import('../../src/ui/chat/streaming-debug');
  const summary = summarizeStreamingSegmentsForDebug([
    { type: 'text', text: 'abc' },
    {
      type: 'tool_group',
      items: [
        { type: 'tool_call', id: 'a', name: 'read' },
        { type: 'tool_call', id: 'b', name: 'edit' },
      ],
    },
    { type: 'runtime_activity', activityId: 'run', kind: 'status', status: 'running' },
  ] as any);

  assert.deepEqual(summary, {
    segmentCount: 3,
    textSegmentCount: 1,
    textCharacterCount: 3,
    toolCallCount: 2,
    runtimeActivityCount: 1,
  });
});
