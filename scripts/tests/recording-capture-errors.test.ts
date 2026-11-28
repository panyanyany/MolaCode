import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder } from '../../src/diagnostics/session-recorder';
import { describeDiagnosticFailure, type DiagnosticFailureContext } from '../../src/shared/diagnostic-errors';

/** 录制故障隔离聊天，但内部原因链必须可定位，且不能进入可导出样本。 */
for (const stage of ['recording_initial_state', 'recording_capture'] as const) test(`${stage}异常保留原因链、标记缺口并限制重复报告`, async () => {
  const storage = createRecordingStorage({ name: `capture-errors-${crypto.randomUUID()}`, now: () => 2000 });
  const cause = new Error('synthetic-private-content', { cause: Object.assign(new Error('synthetic-private-cause'), { code: 'EIO' }) });
  const reports: { context: DiagnosticFailureContext; error: unknown }[] = [];
  const recorder = createSessionRecorder({ storage, sourceId: 'synthetic', now: () => 1000,
    getInitialState: () => { if (stage === 'recording_initial_state') throw cause; return { sessions: [] }; },
    report: (context, error) => reports.push({ context, error }) });
  try {
    await recorder.setOwnerToken('synthetic-token');
    const data = stage === 'recording_capture' ? Object.defineProperty({}, 'content', { enumerable: true, get() { throw cause; } }) : { text: 'safe' };
    for (let index = 0; index < 3; index++) assert.doesNotThrow(() => recorder.record('action', data));
    assert.equal(reports.length, 1);
    assert.equal(reports[0].context.stage, stage);
    assert.equal(reports[0].error, cause);
    const safe = describeDiagnosticFailure(reports[0].error);
    assert.match(safe.causes[0].stack.join('\n'), /recording-capture-errors/);
    assert.equal(safe.causes[1].systemCode, 'EIO');
    const sample = await recorder.exportSample();
    assert.ok(sample.incomplete.includes(stage === 'recording_capture' ? 'recording-capture-failed' : 'initial-state-failed'));
    assert.doesNotMatch(JSON.stringify({ sample, safe }), /synthetic-private/);
  } finally { await recorder.dispose(); await storage.close(); }
});
