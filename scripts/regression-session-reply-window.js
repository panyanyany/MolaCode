#!/usr/bin/env node
const assert = require('assert');
require('tsx/cjs');

const {
  mergeCachedHistoryWindow,
} = require('../src/session/history-window-merge.ts');

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function mergeAssistantMessageFields(target, incoming) {
  target.content = incoming.content || target.content;
  target.segments = incoming.segments || target.segments;
  target.toolCalls = incoming.toolCalls || target.toolCalls;
}

const cachedMessages = [
  { role: 'user', content: 'older user', timestamp: '2026-05-05T09:40:00.000Z' },
  { role: 'assistant', content: 'older assistant', timestamp: '2026-05-05T09:41:00.000Z' },
  { role: 'user', content: '有办法知道会话使用的是哪个模型吗', timestamp: '2026-05-06T09:50:31.571Z' },
  { role: 'assistant', content: '已提交并推送到 `origin/dev`。', timestamp: '2026-05-06T09:50:41.918Z' },
];

const incomingMessages = [
  { role: 'assistant', content: 'older assistant', timestamp: '2026-05-05T09:41:00.000Z' },
  { role: 'user', content: '有办法知道会话使用的是哪个模型吗', timestamp: '2026-05-06T09:50:31.571Z' },
  { role: 'assistant', content: '已提交并推送到 `origin/dev`。', timestamp: '2026-05-06T09:50:41.918Z' },
  { role: 'user', content: 'follow up', timestamp: '2026-05-06T09:51:00.000Z' },
];

const merged = mergeCachedHistoryWindow(
  {
    sessionId: 'session-reply-regression',
    historyPending: true,
    historyTotal: 237,
    historyBuffered: incomingMessages.length,
  },
  clone(incomingMessages),
  clone(cachedMessages),
  mergeAssistantMessageFields,
);

assert.strictEqual(merged.length, 5, 'equal-sized shifted window should preserve cached prefix and append new user message');
assert.strictEqual(merged[0].content, 'older user');
assert.strictEqual(merged[4].content, 'follow up');
console.log('ok - session reply history window regression');
