import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CODEX_ACTIVITY_MARKER,
  buildCodexActivityMarker,
  buildCodexInterruptedMessage,
  isCodexInterruptedMessage,
} from '../../srv/codex-interruption';
import {
  buildCodexStreamingCheckpoint,
  filterCodexStreamingCheckpointsForRetry,
  removeCodexStreamingCheckpoint,
} from '../../srv/codex-checkpoint';

test('Codex activity marker records the session and client message', () => {
  const marker = JSON.parse(buildCodexActivityMarker('session-1', '2026-08-29T00:00:00.000Z', 'message-1'));

  assert.equal(CODEX_ACTIVITY_MARKER, 'codex-active.json');
  assert.deepEqual(marker, {
    sessionId: 'session-1',
    startedAt: '2026-08-29T00:00:00.000Z',
    clientMessageId: 'message-1',
  });
});

test('重启中断只生成系统提示', () => {
  const message = buildCodexInterruptedMessage('2026-08-29T00:01:00.000Z');

  assert.equal(message.role, 'system');
  assert.match(message.content, /重启.*已中断/);
  assert.doesNotMatch(message.content, /重试/);
  assert.equal(Object.hasOwn(message, 'retryAction'), false);
  assert.equal(isCodexInterruptedMessage({ ...message, content: '提示文案可调整' } as typeof message), true);
  assert.equal(isCodexInterruptedMessage({ role: 'system', retryAction: { type: 'codex_interrupted_retry' } }), true);
  assert.equal(isCodexInterruptedMessage({ role: 'user', meta: message.meta }), false);
});

test('interrupted Codex message links the system notice to its client message', () => {
  const message = buildCodexInterruptedMessage('2026-08-29T00:01:00.000Z', 'message-2');

  assert.deepEqual(message.meta, {
    codexInterrupted: true,
    codexInterruptedClientMessageId: 'message-2',
  });
});

test('interrupted Codex message records startedAt when client message is unavailable', () => {
  const message = buildCodexInterruptedMessage(
    '2026-08-29T00:01:00.000Z',
    '',
    '2026-08-29T00:00:00.000Z',
  );

  assert.deepEqual(message.meta, {
    codexInterrupted: true,
    codexInterruptedStartedAt: '2026-08-29T00:00:00.000Z',
  });
});

test('Codex checkpoint is replaceable and excluded from retry history', () => {
  const entry = {
    fullText: '已经生成的部分回复',
    toolCalls: [{ id: 'tool-1' }],
    segments: [{ type: 'text', text: '已经生成的部分回复' }],
    model: 'gpt-5-codex',
    firstResponseAt: '2026-08-29T00:02:00.000Z',
  };
  const checkpoint = buildCodexStreamingCheckpoint(entry, 'checkpoint-1', '2026-08-29T00:03:00.000Z');
  const messages = [
    { role: 'user', content: '请完成任务' },
    checkpoint,
    { role: 'system', content: '任务已中断', retryAction: { type: 'codex_interrupted_retry' } },
  ];

  assert.equal(checkpoint.meta.streamingCheckpointId, 'checkpoint-1');
  assert.equal(checkpoint.meta.clientMessageId, undefined);
  assert.deepEqual(removeCodexStreamingCheckpoint(messages, 'checkpoint-1'), [messages[0], messages[2]]);
  assert.deepEqual(filterCodexStreamingCheckpointsForRetry(messages), [messages[0], messages[2]]);
});
