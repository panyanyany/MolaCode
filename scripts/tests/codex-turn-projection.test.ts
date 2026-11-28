import assert from 'node:assert/strict';
import test from 'node:test';

import { buildCodexTurnAssistantMessages } from '../../srv/codex-turn-projection';

test('turn projection splits assistant messages at turn boundaries', () => {
  const messages = buildCodexTurnAssistantMessages({
    segments: [
      { type: 'text', text: 'first', phase: 'final' },
      { type: 'tool_call', id: 'tool-1' },
      { type: 'text', text: 'second', phase: 'final' },
      { type: 'tool_call', id: 'tool-2' },
    ],
    codexTurnSegmentStarts: [0, 1],
    toolCalls: [
      { id: 'tool-1' },
      { id: 'tool-2' },
    ],
    fullText: 'firstsecond',
    model: 'model-a',
    displayModel: 'Model A',
    firstResponseAt: '2026-09-14T00:00:00.000Z',
    lastAppendedAt: '2026-09-14T00:00:01.000Z',
  }, 'now');

  assert.deepEqual(messages.map((message) => message.content), ['first', 'second']);
  assert.deepEqual(messages[0].toolCalls.map((toolCall: any) => toolCall.id), []);
  assert.deepEqual(messages[1].toolCalls.map((toolCall: any) => toolCall.id), ['tool-1', 'tool-2']);
});

test('turn projection falls back to one merged assistant message', () => {
  const messages = buildCodexTurnAssistantMessages({
    segments: [],
    toolCalls: [],
    fullText: 'merged',
  }, 'now');

  assert.equal(messages.length, 1);
  assert.equal(messages[0].content, 'merged');
});
