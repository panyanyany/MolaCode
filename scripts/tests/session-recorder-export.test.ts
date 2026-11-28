import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder } from '../../src/diagnostics/session-recorder';

test('公开列表限制1000条不能截断同组导出尾部或把旧记录当作最新', async () => {
  const storage = createRecordingStorage({ name: `export-${crypto.randomUUID()}`, now: () => 2000 });
  let clock = 1000;
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => clock, checkpointIntervalMs: 1000, getInitialState: () => ({ sessions: [] }) });
  try {
    await recorder.setOwnerToken('fixture');
    for (let index = 0; index < 1001; index++) { recorder.record('action', { index }); await recorder.flush(); }
    assert.equal((await recorder.listSegments()).length, 1000);
    const sample = await recorder.exportSample();
    assert.equal(sample.events.length, 1001);
    assert.equal((sample.events[1000].data as { index: number }).index, 1000);
    clock = 2500; recorder.record('action', { index: 'latest group' }); await recorder.flush();
    const latest = await recorder.exportSample();
    assert.equal(latest.startedAt, 2500); assert.equal(latest.events.length, 1);
  } finally { await recorder.dispose(); await storage.close(); }
});
