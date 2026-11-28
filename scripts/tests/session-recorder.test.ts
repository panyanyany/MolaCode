import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder, type SlowRecordingCapture } from '../../src/diagnostics/session-recorder';
import { validateTrafficSample } from '../../src/shared/traffic-recording';

test('真实存储录制刷新恢复：原文及大消息保留，初态不随每个批次重写', async () => {
  const storage = createRecordingStorage({ name: `recorder-${crypto.randomUUID()}`, now: () => 2000 });
  let initialReads = 0;
  const first = createSessionRecorder({ storage, sourceId: 'tab', now: () => 1000,
    getInitialState: () => { initialReads++; return { sessions: [], authToken: 'secret' }; } });
  try {
    await first.setOwnerToken('fixture-token');
    first.record('ws-receive', { type: 'output', text: '大'.repeat(100_000) }, { sessionId: 's' });
    await first.flush();
    first.record('action', { text: '第二批原文' }, { sessionId: 's' }); await first.flush();
    assert.equal(initialReads, 1); await first.dispose();
    const refreshed = createSessionRecorder({ storage, sourceId: 'tab', now: () => 2000, getInitialState: () => ({ sessions: [] }) });
    try {
      await refreshed.setOwnerToken('fixture-token');
      const restored = await refreshed.exportSample();
      assert.equal(restored.events.length, 2);
      assert.equal((restored.events[0].data as { text: string }).text.length, 100_000);
      assert.ok(!JSON.stringify(restored).includes('secret'));
      assert.equal(validateTrafficSample(restored).sourceId, 'tab');
    } finally { await refreshed.dispose(); }
  } finally { await first.dispose(); await storage.close(); }
});

test('凭据与二进制入队前处理；队列硬限额和未完成HTTP明确不完整', async () => {
  const storage = createRecordingStorage({ name: `recorder-${crypto.randomUUID()}`, now: () => 2000 });
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => 1000, maxQueueBytes: 800,
    getInitialState: () => ({ sessions: [] }) });
  try {
    await recorder.setOwnerToken('secret');
    recorder.record('http-request', { url: '/api/sessions/s/snapshot', Authorization: 'secret' }, { requestId: 'r' });
    recorder.record('action', { image: new Uint8Array([1, 2]), password: 'secret' });
    recorder.record('action', { text: 'x'.repeat(1000) });
    assert.ok(recorder.getStatus().queuedBytes <= 800);
    const result = await recorder.exportSample();
    assert.ok(result.incomplete.includes('binary-excluded'));
    assert.ok(result.incomplete.includes('queue-overflow'));
    assert.ok(result.incomplete.includes('pending-http-request'));
    assert.ok(!JSON.stringify(result).includes('secret'));
    assert.throws(() => validateTrafficSample(result), /incomplete/);
  } finally { await recorder.dispose(); await storage.close(); }
});

test('容量足够容纳最小检查点时，过大的初态以明确缺口保存', async () => {
  const storage = createRecordingStorage({ name: crypto.randomUUID(), now: () => 1000 });
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => 1000, maxQueueBytes: 128,
    getInitialState: () => ({ text: 'x'.repeat(256) }) });
  try {
    await recorder.setOwnerToken('fixture');
    recorder.record('action', { name: 'submit' });
    const sample = await recorder.exportSample();
    assert.deepEqual(sample.initialState, { missing: true });
    assert.deepEqual(sample.incomplete, ['initial-state-too-large']);
    assert.equal(sample.events.length, 1);
  } finally { await recorder.dispose(); await storage.close(); }
});

test('淘汰检查点后导出留下缺口，后续检查点可独立恢复', async () => {
  const storage = createRecordingStorage({ name: `recorder-${crypto.randomUUID()}`, maxBytes: 1500, now: () => 3000 });
  let clock = 1000;
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => clock, checkpointIntervalMs: 1000,
    getInitialState: () => ({ sessions: [], text: 'i'.repeat(700) }) });
  try {
    await recorder.setOwnerToken('fixture');
    recorder.record('action', { text: 'a'.repeat(100) }); await recorder.flush();
    recorder.record('action', { text: 'b'.repeat(500) }); await recorder.flush();
    const missing = await recorder.exportSample();
    assert.ok(missing.incomplete.includes('missing-recording-batch'));
    assert.throws(() => validateTrafficSample(missing));
    clock = 2500; recorder.record('action', { text: 'new' }); await recorder.flush();
    const latest = await recorder.exportSample();
    assert.equal(latest.startedAt, 2500);
  } finally { await recorder.dispose(); await storage.close(); }
});

test('跨检查点范围不混合初态，活跃HTTP跨检查点明确不完整', async () => {
  const storage = createRecordingStorage({ name: `recorder-${crypto.randomUUID()}`, now: () => 4000 });
  let clock = 1000;
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => clock, checkpointIntervalMs: 1000,
    getInitialState: () => ({ sessions: [] }) });
  try {
    await recorder.setOwnerToken('fixture'); recorder.record('http-request', { url: '/snapshot' }, { requestId: 'r' }); await recorder.flush();
    clock = 2500; recorder.record('http-headers', { status: 200 }, { requestId: 'r' }); await recorder.flush();
    await assert.rejects(recorder.exportSample({ from: 0, to: 3000 }), /ambiguous/);
    assert.ok((await recorder.exportSample()).incomplete.includes('checkpoint-during-http'));
  } finally { await recorder.dispose(); await storage.close(); }
});

test('无效导出范围的错误可见，但不污染原本完整的录制', async () => {
  const storage = createRecordingStorage({ name: `recorder-${crypto.randomUUID()}`, now: () => 4000 });
  let clock = 1000;
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => clock, checkpointIntervalMs: 1000,
    getInitialState: () => ({ sessions: [] }) });
  try {
    await recorder.setOwnerToken('fixture'); recorder.record('action', { text: 'first' }); await recorder.flush();
    clock = 2500; recorder.record('action', { text: 'second' }); await recorder.flush();
    await assert.rejects(recorder.exportSample({ from: 0, to: 3000 }), /ambiguous/);
    assert.match(recorder.getStatus().error ?? '', /ambiguous/);
    assert.deepEqual((await recorder.exportSample()).incomplete, []);
  } finally { await recorder.dispose(); await storage.close(); }
});

test('切换身份及清空隔离迟到写入；同token重复设置保留片段', async () => {
  const storage = createRecordingStorage({ name: `recorder-${crypto.randomUUID()}`, now: () => 2000 });
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => 1000, getInitialState: () => ({ sessions: [] }) });
  try {
    await recorder.setOwnerToken('old'); recorder.record('action', { text: 'old' });
    const flushing = recorder.flush(); await recorder.setOwnerToken('new'); await flushing;
    assert.deepEqual(await recorder.listSegments(), []);
    recorder.record('action', { text: 'new' }); await recorder.flush();
    await recorder.setOwnerToken('new'); assert.equal((await recorder.listSegments()).length, 1);
    recorder.record('action', { text: 'queued' }); await recorder.clear();
    assert.deepEqual(await recorder.listSegments(), []);
    assert.equal(recorder.getStatus().queuedBytes, 0);
    recorder.record('action', { text: 'after clear' }); await recorder.flush();
    assert.equal((await recorder.exportSample()).events.length, 1);
  } finally { await recorder.dispose(); await storage.close(); }
});

test('配额失败可见且不抛入record，重试后样本保留失败标记', async () => {
  const storage = createRecordingStorage({ name: `recorder-${crypto.randomUUID()}`, now: () => 2000 });
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => 1000, getInitialState: () => ({ sessions: [] }) });
  const original = IDBObjectStore.prototype.put;
  try {
    await recorder.setOwnerToken('fixture');
    assert.doesNotThrow(() => recorder.record('action', { text: 'retained' }));
    IDBObjectStore.prototype.put = function () { this.transaction.abort(); throw new DOMException('fixture quota', 'QuotaExceededError'); };
    await assert.rejects(recorder.flush(), { name: 'QuotaExceededError' });
    assert.equal(recorder.getStatus().error, 'storage-quota-exceeded');
    IDBObjectStore.prototype.put = original; await recorder.flush();
    const restored = await recorder.exportSample();
    assert.equal(restored.events.length, 1); assert.ok(restored.incomplete.includes('storage-quota-exceeded'));
  } finally { IDBObjectStore.prototype.put = original; await recorder.dispose(); await storage.close(); }
});

test('请求开始绑定的capture在身份切换及清空后失效', async () => {
  const storage = createRecordingStorage({ name: `recorder-${crypto.randomUUID()}`, now: () => 2000 });
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => 1000, getInitialState: () => ({ sessions: [] }) });
  try {
    await recorder.setOwnerToken('old'); const old = recorder.createCapture();
    await recorder.setOwnerToken('new'); old('action', { text: 'old auth' });
    const beforeClear = recorder.createCapture(); await recorder.clear(); beforeClear('action', { text: 'old clear' });
    recorder.createCapture()('action', { text: 'current' }); await recorder.flush();
    assert.equal((await recorder.exportSample()).events.length, 1);
  } finally { await recorder.dispose(); await storage.close(); }
});

test('身份初始化期间丢帧与运行入口声明的检查点缺口都不能冒充完整', async () => {
  const storage = createRecordingStorage({ name: `recorder-${crypto.randomUUID()}`, now: () => 2000 });
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => 1000,
    getInitialState: () => ({ sessions: [], recordingGaps: ['checkpoint-during-session-load'] }) });
  try {
    const ready = recorder.setOwnerToken('fixture'); recorder.record('action', { text: 'before identity ready' }); await ready;
    recorder.record('action', { text: 'captured' }); const sample = await recorder.exportSample();
    assert.ok(sample.incomplete.includes('recording-identity-initializing'));
    assert.ok(sample.incomplete.includes('checkpoint-during-session-load'));
    assert.throws(() => validateTrafficSample(sample));
  } finally { await recorder.dispose(); await storage.close(); }
});

test('导出边界包含调用前已入队但首轮flush尚未提交的事件', async () => {
  const storage = createRecordingStorage({ name: `recorder-${crypto.randomUUID()}`, now: () => 2000 });
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => 1000, getInitialState: () => ({ sessions: [] }) });
  try {
    await recorder.setOwnerToken('fixture'); recorder.record('action', { text: 'first' });
    const firstFlush = recorder.flush(); recorder.record('action', { text: 'second' });
    const exported = await recorder.exportSample(); await firstFlush;
    assert.equal(exported.events.length, 2);
  } finally { await recorder.dispose(); await storage.close(); }
});

/** TTL/单片容量硬拒绝不能反复重排旧组，后续检查点须继续落盘并保留丢失标记。 */
for (const reason of ['expired', 'oversized']) test(`存储明确拒绝${reason}片段后丢弃旧队列，后续事件仍可保存`, async () => {
  let clock = 1000;
  const storage = createRecordingStorage({ name: crypto.randomUUID(), now: () => clock,
    ...(reason === 'oversized' ? { maxBytes: 700 } : {}) });
  const recorder = createSessionRecorder({ storage, sourceId: 'recovery', now: () => clock,
    getInitialState: () => ({ sessions: [] }) });
  try {
    await recorder.setOwnerToken('fixture');
    recorder.record('action', { text: reason === 'oversized' ? 'x'.repeat(1000) : '过期正文' });
    if (reason === 'expired') clock += 600_001;
    await assert.rejects(recorder.flush(), /recording-storage-rejected/);
    assert.equal(recorder.getStatus().queuedBytes, 0);
    assert.ok(recorder.getStatus().incomplete.includes('recording-storage-rejected'));
    recorder.record('action', { text: '后续正文' }); await recorder.flush();
    const recovered = await recorder.exportSample();
    assert.equal(recovered.startedAt, clock);
    assert.deepEqual(recovered.events.map(event => event.data), [{ text: '后续正文' }]);
    assert.ok(recovered.incomplete.includes('recording-storage-rejected'));
    assert.throws(() => validateTrafficSample(recovered), /incomplete/);
    assert.equal(recorder.getStatus().queuedBytes, 0);
    // clear 与身份变更均建立独立边界，不能让旧身份的丢失标记污染新录制。
    if (reason === 'expired') await recorder.clear(); else await recorder.setOwnerToken('next-owner');
    assert.deepEqual(recorder.getStatus().incomplete, []);
    recorder.record('action', { text: '新边界' });
    assert.deepEqual((await recorder.exportSample()).incomplete, []);
  } finally { await recorder.dispose(); await storage.close(); }
});

/** 保存期间已进入下一检查点时，只丢弃被拒绝的组，不能吞掉新组或算错队列字节。 */
test('硬拒绝旧组时保留异步保存期间新增的独立检查点', async () => {
  let clock = 1000;
  const storage = createRecordingStorage({ name: crypto.randomUUID(), now: () => clock, maxBytes: 700 });
  const recorder = createSessionRecorder({ storage, sourceId: 'recovery', now: () => clock,
    checkpointIntervalMs: 1000, getInitialState: () => ({ sessions: [] }) });
  try {
    await recorder.setOwnerToken('fixture'); recorder.record('action', { text: 'x'.repeat(1000) });
    const saving = recorder.flush();
    clock += 1000; recorder.record('action', { text: '独立检查点正文' });
    await assert.rejects(saving, /recording-storage-rejected/);
    assert.ok(recorder.getStatus().queuedBytes > 0 && recorder.getStatus().queuedBytes < 700);
    await recorder.flush();
    const result = await recorder.exportSample();
    assert.deepEqual(result.events.map(event => event.data), [{ text: '独立检查点正文' }]);
    assert.ok(result.incomplete.includes('recording-storage-rejected'));
    assert.equal(recorder.getStatus().queuedBytes, 0);
  } finally { await recorder.dispose(); await storage.close(); }
});

/** 初态编码耗时计入首事件相对时间，才能与初态中的剩余探测/超时相位对齐。 */
test('检查点时间取初态读取前，首事件保留初态准备耗时且片段身份使用同一时基', async () => {
  let clock = 1000;
  const storage = createRecordingStorage({ name: crypto.randomUUID(), now: () => clock });
  const recorder = createSessionRecorder({ storage, sourceId: 'phase', now: () => clock,
    getInitialState: () => { clock += 100; return { connection: { probeInMs: 500 } }; } });
  try {
    await recorder.setOwnerToken('fixture');
    recorder.record('ws-send', { type: 'ping', ts: clock });
    const sample = await recorder.exportSample();
    assert.equal(sample.startedAt, 1000);
    assert.equal(sample.events[0].at, 100);
    const rows = await recorder.listSegments();
    assert.equal(rows.length, 1);
    assert.ok(rows[0].id.startsWith(`phase:${sample.startedAt.toString(36)}-`));
  } finally { await recorder.dispose(); await storage.close(); }
});

test('慢录制只记录同步耗时、检查点和字节摘要，并限频', async () => {
  const storage = createRecordingStorage({ name: `recorder-slow-${crypto.randomUUID()}` });
  const samples: SlowRecordingCapture[] = [];
  const clock = [100, 110, 122, 150, 175, 2200, 2250];
  const recorder = createSessionRecorder({
    storage, sourceId: 'tab', getInitialState: () => ({ text: '不得出现在日志中' }),
    performanceNow: () => clock.shift() ?? 2250,
    onSlowCapture: sample => samples.push(sample),
  });
  try {
    await recorder.setOwnerToken('fixture-token');
    for (let index = 0; index < 3; index++) {
      recorder.record('ws-receive', { type: 'session_info', text: '现场正文' }, { sessionId: 's' });
    }
    assert.equal(samples.length, 2);
    assert.deepEqual(samples.map(({ durationMs, checkpointMs }) => [durationMs, checkpointMs]), [[22, 10], [50, null]]);
    assert.ok(samples.every(sample => (sample.sampleBytes ?? 0) > 0));
    assert.doesNotMatch(JSON.stringify(samples), /现场正文|不得出现在日志中|fixture-token/);
  } finally {
    await recorder.dispose();
    await storage.close();
  }
});
