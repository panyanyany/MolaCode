import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder } from '../../src/diagnostics/session-recorder';
import { createClientActions } from '../../src/diagnostics/client-actions';

test('预注册诊断动作使用真实录制器，注册绑定、状态/片段/导出与严格白名单', async () => {
  const storage = createRecordingStorage({ name: `actions-${crypto.randomUUID()}` });
  const recorder = createSessionRecorder({ storage, sourceId: 'phone', getInitialState: () => ({ sessions: [] }) });
  const frames: Record<string, unknown>[] = [];
  const uploads: { url: string; init: RequestInit }[] = [];
  const actions = createClientActions({ recorder, getToken: () => 'fixture-token', send: frame => { frames.push(frame); },
    getMetadata: () => ({ label: '手机', sessionId: 'session' }), fetch: async (url, init) => {
      uploads.push({ url: String(url), init: init! });
      const bytes = new TextEncoder().encode(String(init?.body)).byteLength;
      return Response.json({ ok: true, artifact: { id: 'a'.repeat(32), bytes, createdAt: Date.now() } });
    } });
  const call = (requestId: string, method: string, params: unknown = {}) => actions.handleMessage({ type: 'diagnostic_call', version: 1,
    targetId: 'target', requestId, method, params, deadline: Date.now() + 1000 });
  try {
    await recorder.setOwnerToken('fixture-token'); recorder.record('action', { text: '原文' }, { sessionId: 'session' });
    actions.connected();
    assert.deepEqual(frames[0], { type: 'diagnostic_register', version: 1, target: { pageId: 'phone', label: '手机', sessionId: 'session' } });
    actions.handleMessage({ type: 'diagnostic_registered', version: 1, targetId: 'target' });
    call('status', 'recording.getStatus'); await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal((frames.at(-1)?.result as { recording: boolean }).recording, true);
    call('list', 'recording.listSegments'); await recorder.flush(); await new Promise(resolve => setTimeout(resolve, 20));
    call('export', 'recording.export');
    for (let index = 0; index < 100 && !uploads.length; index++) await new Promise(resolve => setTimeout(resolve, 5));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(uploads[0].url, '/api/diagnostics/uploads/export');
    assert.equal(uploads[0].init.redirect, 'error');
    assert.equal((uploads[0].init.headers as Record<string, string>).Authorization, 'Bearer fixture-token');
    assert.equal(JSON.parse(String(uploads[0].init.body)).events[0].data.text, '原文');
    assert.equal(actions.getState().recentCalls.find(row => row.requestId === 'export')?.status, 'completed');
    call('unsafe', 'eval', { code: 'alert(1)' });
    assert.equal(frames.at(-1)?.ok, false);
    call('params', 'recording.getStatus', { token: 'never-send' });
    assert.equal(frames.at(-1)?.ok, false);
    const count = uploads.length; call('export', 'recording.export'); await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(uploads.length, count);
    assert.equal(actions.handleMessage({ type: 'output', text: 'normal' }), false);
  } finally { actions.dispose(); await recorder.dispose(); await storage.close(); }
});

test('取消与断线中断上传，迟到完成不回报成功，错误与过期对面板可见', async () => {
  const storage = createRecordingStorage({ name: `actions-${crypto.randomUUID()}` });
  const recorder = createSessionRecorder({ storage, sourceId: 'page', getInitialState: () => ({ sessions: [] }) });
  const frames: Record<string, unknown>[] = []; let finish: ((response: Response) => void) | undefined, uploadSignal: AbortSignal | undefined;
  const actions = createClientActions({ recorder, getToken: () => 'token', send: frame => { frames.push(frame); },
    fetch: async (_, init) => { uploadSignal = init?.signal ?? undefined; return new Promise<Response>(resolve => { finish = resolve; }); } });
  try {
    await recorder.setOwnerToken('token'); recorder.record('action', {});
    actions.connected(); actions.handleMessage({ type: 'diagnostic_registered', version: 1, targetId: 'target' });
    actions.handleMessage({ type: 'diagnostic_call', version: 1, targetId: 'target', requestId: 'slow', method: 'recording.export', deadline: Date.now() + 1000 });
    for (let index = 0; index < 100 && !finish; index++) await new Promise(resolve => setTimeout(resolve, 5));
    actions.handleMessage({ type: 'diagnostic_cancel', version: 1, requestId: 'slow' });
    assert.equal(uploadSignal?.aborted, true);
    finish!(Response.json({ ok: false })); await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(frames.some(row => row.requestId === 'slow' && row.ok === true), false);
    assert.equal(actions.getState().recentCalls[0].status, 'cancelled');
    actions.handleMessage({ type: 'diagnostic_call', version: 1, targetId: 'target', requestId: 'late', method: 'recording.getStatus', deadline: Date.now() - 1 });
    assert.equal(frames.at(-1)?.ok, false);
    actions.disconnected(); assert.equal(actions.getState().connected, false);
  } finally { actions.dispose(); await recorder.dispose(); await storage.close(); }
});

test('导出异常保留阶段与原始原因，安全回复不回传异常正文', async () => {
  const failure = new Error('private sample text');
  const frames: Record<string, unknown>[] = [];
  const reports: { context: unknown; error: unknown }[] = [];
  const actions = createClientActions({ recorder: {
    getStatus: () => ({ sourceId: 'page', recording: true } as ReturnType<ReturnType<typeof createSessionRecorder>['getStatus']>),
    listSegments: async () => [], exportSample: async () => { throw failure; },
  }, getToken: () => 'token', send: frame => { frames.push(frame); },
  report: (context, error) => { reports.push({ context, error }); } });
  try {
    actions.connected(); actions.handleMessage({ type: 'diagnostic_registered', version: 1, targetId: 'target' });
    actions.handleMessage({ type: 'diagnostic_call', version: 1, targetId: 'target', requestId: 'broken', method: 'recording.export', deadline: Date.now() + 1000 });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(reports, [{ context: { code: 'recording_export_failed', stage: 'recording_export', requestId: 'broken' }, error: failure }]);
    assert.equal(actions.getState().recentCalls[0].error, 'recording_export_failed');
    assert.equal(JSON.stringify(frames).includes('private sample text'), false);
    assert.equal(frames.at(-1)?.ok, false);
  } finally { actions.dispose(); }
});
