import assert from 'node:assert/strict';
import test from 'node:test';

import { projectSessionPreviewPayload } from '../../srv/session-preview-payload';

test('preview projection preserves message count but removes bulk tool payloads', () => {
  const longResult = 'x'.repeat(10_000);
  const payload = projectSessionPreviewPayload({
    historyBuffered: 2,
    historyTotal: 2,
    messages: [
      { role: 'user', content: 'y'.repeat(2_000) },
      {
        role: 'assistant',
        content: 'z'.repeat(2_000),
        text: '不需要裁剪的非 segments 字段',
        segments: Array.from({ length: 40 }, (_, index) => ({
          type: 'tool_call',
          id: `tool-${index}`,
          name: 'Shell',
          input: { command: longResult, args: Array.from({ length: 30 }, (_, index) => `arg-${index}`) },
          result: longResult,
        })),
      },
    ],
  }) as any;

  assert.equal(payload.projection, 'preview');
  assert.equal(payload.historyBuffered, 2);
  assert.equal(payload.messages.length, 2);
  assert.equal(payload.messages[0].content.length, 801);
  assert.equal(payload.messages[1].content.length, 801);
  assert.equal(payload.messages[1].segments.length, 20);
  assert.equal(payload.messages[1].text, '不需要裁剪的非 segments 字段');
  assert.equal(payload.messages[1].segments.at(-1).input.command.length, 241);
  assert.equal(typeof payload.messages[1].segments.at(-1).input.args, 'string');
  assert.equal(JSON.stringify(payload).length < 30_000, true);
  assert.equal(payload.messages[1].segments.at(-1).result.endsWith('…'), true);
});

test('preview projection preserves bounded AskUserQuestion structure', () => {
  const payload = projectSessionPreviewPayload({
    messages: [{
      role: 'assistant',
      content: '',
      segments: [{
        type: 'tool_call',
        id: 'ask-1',
        name: 'AskUserQuestion',
        input: {
          questions: [{
            header: 'h'.repeat(300),
            question: '?'.repeat(300),
            options: [{ label: 'yes', description: 'd'.repeat(300) }],
          }],
        },
        meta: { huge: { nested: true }, kind: 'question' },
      }],
    }],
  }) as any;
  const tool = payload.messages[0].segments[0];

  assert.equal(Array.isArray(tool.input.questions), true);
  assert.equal(tool.input.questions[0].header.length, 241);
  assert.equal(tool.input.questions[0].options[0].description.length, 241);
  assert.equal(tool.meta.huge, undefined);
  assert.equal(tool.meta.kind, 'question');
});

test('preview projection bounds runtime activity and attachment metadata', () => {
  const payload = projectSessionPreviewPayload({
    messages: [{
      role: 'assistant',
      content: '',
      segments: [{
        type: 'runtime_activity',
        activityId: 'a',
        title: 't'.repeat(300),
        detail: 'd'.repeat(10_000),
        status: 'running',
        meta: { huge: { nested: true }, title: 'ok' },
      }],
      attachments: [{ filename: 'a.txt', size: 1, data: 'x'.repeat(10_000) }],
    }],
  }) as any;
  const activity = payload.messages[0].segments[0];

  assert.equal(activity.title.length, 241);
  assert.equal(activity.detail.length, 241);
  assert.equal(activity.meta.huge, undefined);
  assert.equal(activity.meta.title, 'ok');
  assert.equal(payload.messages[0].attachments[0].data, undefined);
  assert.equal(payload.messages[0].attachments[0].filename, 'a.txt');
});

test('轻量侧栏预览不携带完整历史问题或答案，保留正文和消息身份', () => {
  const payload = projectSessionPreviewPayload({
    messages: [{ role: 'assistant', messageId: 'assistant-a', content: '正文', segments: [
      { type: 'text', text: '正文' },
      { type: 'question_history', questionBatchId: 'question-a', questions: ['题目'.repeat(4000)], answers: { id: ['答复'] } },
    ] }],
  });
  assert.equal(payload.messages[0].messageId, 'assistant-a');
  assert.deepEqual(payload.messages[0].segments, [{ type: 'text', text: '正文' }]);
});
