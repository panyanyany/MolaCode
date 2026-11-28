import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getStreamingRenderDelay,
  findStableMarkdownPrefixLength,
} from '../../src/ui/chat/streaming-render-policy';
import { shouldUseImmediateMessageRender } from '../../src/ui/chat/message-render-policy';
import {
  isStreamingRenderDelayExcessive,
  createMessageRenderFingerprint,
  getMessageRenderBatchTuning,
  shouldLogSlowMessageRender,
  shouldLogStreamingFlush,
} from '../../src/ui/chat/render-performance-policy';

test('流式 Markdown 文本变长后会降低刷新频率', () => {
  assert.equal(getStreamingRenderDelay(0), 100);
  assert.equal(getStreamingRenderDelay(1200), 100);
  assert.equal(getStreamingRenderDelay(1201), 150);
  assert.equal(getStreamingRenderDelay(2400), 150);
  assert.equal(getStreamingRenderDelay(2401), 220);
});

test('大历史量的 immediate 请求会降级为分批渲染', () => {
  assert.equal(shouldUseImmediateMessageRender(166, true, true), false);
  assert.equal(shouldUseImmediateMessageRender(166, true, false), true);
  assert.equal(shouldUseImmediateMessageRender(31, true, true), false);
  assert.equal(shouldUseImmediateMessageRender(30, true, true), true);
  assert.equal(shouldUseImmediateMessageRender(3, true, true), true);
  assert.equal(shouldUseImmediateMessageRender(27, true, true, true), false);
  assert.equal(shouldUseImmediateMessageRender(3, true, true, false), true);
  assert.equal(shouldUseImmediateMessageRender(3, false, true), false);
});

test('流式 Markdown 只在安全空行处切出稳定前缀', () => {
  assert.equal(findStableMarkdownPrefixLength(''), 0);
  assert.equal(findStableMarkdownPrefixLength('第一段\n'), 0);
  const stable = '第一段\n\n第二段';
  assert.equal(findStableMarkdownPrefixLength(stable), '第一段\n\n'.length);
  assert.equal(findStableMarkdownPrefixLength('```ts\nconst value = 1;\n\n'), 0);
  assert.equal(findStableMarkdownPrefixLength('```ts\nconst value = 1;\n```\n\n下一段'), '```ts\nconst value = 1;\n```\n\n'.length);
  assert.equal(findStableMarkdownPrefixLength('```ts\nconst value = 1;\n``\n\n下一段'), 0);
  assert.equal(findStableMarkdownPrefixLength('```ts\nconst value = 1;\n~~~~\n\n下一段'), 0);
});

test('渲染性能日志只记录超预算或关键流式 flush', () => {
  assert.equal(shouldLogSlowMessageRender(15.99), false);
  assert.equal(shouldLogSlowMessageRender(16), true);
  assert.equal(shouldLogStreamingFlush(0.2, false, 1), true);
  assert.equal(shouldLogStreamingFlush(0.2, false, 2), false);
  assert.equal(shouldLogStreamingFlush(8, false, 2), true);
  assert.equal(shouldLogStreamingFlush(0.2, true, 2), true);
});

test('前台重同步会使用更小的历史消息批次', () => {
  assert.deepEqual(getMessageRenderBatchTuning(51, 'foreground_resync'), {
    batchSize: 5,
    batchDelay: 16,
  });
  assert.deepEqual(getMessageRenderBatchTuning(51, 'active_session_refresh'), {
    batchSize: 5,
    batchDelay: 16,
  });
  assert.deepEqual(getMessageRenderBatchTuning(101, null), {
    batchSize: 15,
    batchDelay: 24,
  });
});

test('流式调度明显晚于预期时输出异常日志', () => {
  assert.equal(isStreamingRenderDelayExcessive(149.9, 100), false);
  assert.equal(isStreamingRenderDelayExcessive(150, 100), true);
});

test('消息渲染指纹会区分可见内容变更', () => {
  const base = [{ role: 'assistant', clientMessageId: 'a', content: 'hello', segments: [] }];
  assert.equal(createMessageRenderFingerprint(base), createMessageRenderFingerprint([{ ...base[0] }]));
  assert.notEqual(createMessageRenderFingerprint(base), createMessageRenderFingerprint([{ ...base[0], content: 'world' }]));
});

test('消息渲染指纹会区分影响可见 DOM 的元信息', () => {
  const base = [{
    role: 'assistant',
    clientMessageId: 'a',
    content: '',
    segments: [{ type: 'tool_call', id: 'tool-1', done: false }],
    attachments: [],
    model: 'model-a',
  }];
  const changedCases = [
    [{ ...base[0], attachments: [{ id: 'file-1' }] }],
    [{ ...base[0], toolCalls: [{ id: 'tool-1', done: true }] }],
    [{ ...base[0], model: 'model-b' }],
    [{ ...base[0], lastAppendedAt: '2026-01-01T00:00:00Z' }],
  ];

  assert.equal(createMessageRenderFingerprint(base), createMessageRenderFingerprint([{ ...base[0] }]));
  for (const messages of changedCases) {
    assert.notEqual(createMessageRenderFingerprint(base), createMessageRenderFingerprint(messages));
  }
});

test('消息渲染指纹保留结构边界且容忍对象键序', () => {
  const first = [{
    role: 'assistant',
    clientMessageId: 'a',
    content: 'a',
    segments: [{ type: 'text', text: 'b' }],
  }];
  const sameButReordered = [{
    segments: [{ text: 'b', type: 'text' }],
    clientMessageId: 'a',
    role: 'assistant',
    content: 'a',
  }];
  const ambiguous = [{
    role: 'assistant',
    clientMessageId: 'a',
    content: 'a,b',
    segments: [],
  }];

  assert.equal(createMessageRenderFingerprint(first), createMessageRenderFingerprint(sameButReordered));
  assert.notEqual(createMessageRenderFingerprint(first), createMessageRenderFingerprint(ambiguous));
});
