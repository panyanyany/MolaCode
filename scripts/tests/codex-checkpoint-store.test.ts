import assert from 'node:assert/strict';
import test from 'node:test';

import { createCodexCheckpointStore } from '../../srv/codex-checkpoint-store';

function createEntry() {
  return {
    sessionId: 's1',
    codexAppServer: true,
    codexCheckpointId: 'checkpoint-1',
    fullText: '运行中',
    toolCalls: [],
    segments: [],
  };
}

test('checkpoint debounce persists once after 500ms', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const persisted: string[] = [];
  const queues = new Map();
  const store = createCodexCheckpointStore({
    codexCheckpointSaveQueues: queues,
    loadSession: () => ({ id: 's1', messages: [] }),
    saveSession: () => persisted.push('saved'),
    buildCodexStreamingCheckpoint: () => ({ role: 'assistant' }),
    removeCodexStreamingCheckpoint: (messages) => messages,
  });
  const entry = createEntry();

  store.scheduleCodexCheckpoint(entry);
  store.scheduleCodexCheckpoint(entry);
  t.mock.timers.tick(499);
  assert.equal(persisted.length, 0);
  t.mock.timers.tick(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(persisted.length, 1);
  assert.equal(entry.codexCheckpointTimer, null);
  t.mock.timers.reset();
});

test('finalized entries are not overwritten by delayed checkpoints', () => {
  let loaded = 0;
  const store = createCodexCheckpointStore({
    codexCheckpointSaveQueues: new Map(),
    loadSession: () => {
      loaded += 1;
      return { id: 's1', messages: [] };
    },
    saveSession: () => {
      throw new Error('should not save finalized entry');
    },
    buildCodexStreamingCheckpoint: () => ({}),
    removeCodexStreamingCheckpoint: (messages) => messages,
  });
  const entry = { ...createEntry(), finalized: true };

  store.persistCodexCheckpoint(entry);
  assert.equal(loaded, 0);
});

test('queued checkpoint failures do not block the next save', async () => {
  const queues = new Map<string, Promise<void>>();
  const saved: string[] = [];
  const store = createCodexCheckpointStore({
    codexCheckpointSaveQueues: queues,
    loadSession: () => ({ id: 's1', messages: [] }),
    saveSession: () => saved.push('saved'),
    buildCodexStreamingCheckpoint: () => ({}),
    removeCodexStreamingCheckpoint: (messages) => messages,
  });
  queues.set('s1', Promise.reject(new Error('previous failed')));
  const entry = createEntry();

  store.persistCodexCheckpoint(entry);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(saved, ['saved']);
  assert.equal(queues.has('s1'), false);
});
