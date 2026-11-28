const assert = require('node:assert/strict');
require('tsx/cjs');
const { cachedStreamingAssistantMatchesSnapshotMessage } = require('../src/session/streaming-assistant-match.ts');

const cachedAssistant = {
  role: 'assistant',
  content: 'streaming answer',
  timestamp: '2026-05-09T10:00:00.000Z',
  firstResponseAt: '2026-05-09T10:00:00.000Z',
  lastAppendedAt: '2026-05-09T10:00:02.000Z',
  isRunning: true,
};

const sameAssistant = {
  role: 'assistant',
  content: 'streaming answer',
  timestamp: '2026-05-09T10:00:00.000Z',
  firstResponseAt: '2026-05-09T10:00:00.000Z',
  isRunning: true,
};

const differentAssistant = {
  role: 'assistant',
  content: 'final answer',
  timestamp: '2026-05-09T10:00:00.000Z',
  firstResponseAt: '2026-05-09T10:00:00.000Z',
  isRunning: false,
};

assert.equal(cachedStreamingAssistantMatchesSnapshotMessage(cachedAssistant, sameAssistant), true);
assert.equal(cachedStreamingAssistantMatchesSnapshotMessage(cachedAssistant, differentAssistant), false);

console.log('cache streaming regression passed');
