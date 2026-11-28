import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder, getRecordingCapture } from '../../src/diagnostics/session-recorder';

/** 私有原文只能存在请求闭包；预留槽位先固定时序，并为该组提供落盘屏障。 */
test('pending槽位不落盘；异步提交保持HTTP与并发WS原序和原到达时间，导出不阻塞timer', async () => {
  let clock = 1000;
  const storage = createRecordingStorage({ name: crypto.randomUUID(), now: () => clock });
  const recorder = createSessionRecorder({ storage, sourceId: 'reservation', now: () => clock, getInitialState: () => ({ initial: true }) });
  try {
    await recorder.setOwnerToken('fixture'); const capture = recorder.createCapture();
    capture('http-request', { url: '/snapshot' }, { requestId: 'r' });
    clock += 10; const slot = capture.reserve('http-chunk', { requestId: 'r' }, 100); assert.ok(slot);
    clock += 10; recorder.record('ws-receive', { type: 'text_delta', text: '并发正文' });
    await recorder.flush(); assert.deepEqual(await recorder.listSegments(), []);
    const exported = recorder.exportSample();
    setTimeout(() => { slot.commit({ text: '{"token":"[redacted]","text":"safe"}' }); capture('http-end', {}, { requestId: 'r' }); }, 5);
    const sample = await exported;
    assert.deepEqual(sample.events.map(event => [event.kind, event.seq, event.at]),
      [['http-request', 1, 0], ['http-chunk', 2, 10], ['ws-receive', 3, 20], ['http-end', 4, 20]]);
    assert.equal((sample.events[1].data as { text: string }).text, '{"token":"[redacted]","text":"safe"}');
    assert.deepEqual(sample.incomplete, []); assert.equal(recorder.getStatus().queuedBytes, 0);
  } finally { await recorder.dispose(); await storage.close(); }
});

test('预留原文字节纳入全局硬预算；拒绝占位留下缺口且discard释放预算', async () => {
  const storage = createRecordingStorage({ name: crypto.randomUUID() });
  const recorder = createSessionRecorder({ storage, sourceId: 'budget', maxQueueBytes: 512, getInitialState: () => ({ initial: true }) });
  try {
    await recorder.setOwnerToken('fixture'); const capture = recorder.createCapture();
    const slot = capture.reserve('http-chunk', {}, 250); assert.ok(slot);
    assert.ok(recorder.getStatus().queuedBytes >= 250 && recorder.getStatus().queuedBytes <= 512);
    assert.equal(capture.reserve('http-chunk', {}, 250), null);
    assert.ok(recorder.getStatus().incomplete.includes('queue-overflow'));
    slot.discard('http-body-incomplete');
    assert.ok(recorder.getStatus().queuedBytes < 250);
    const sample = await recorder.exportSample();
    assert.ok(sample.incomplete.includes('http-body-incomplete'));
    assert.ok(!JSON.stringify(sample).includes('pending'));
    slot.commit({ text: '迟到原文' }); assert.equal(recorder.getStatus().queuedBytes, 0);
  } finally { await recorder.dispose(); await storage.close(); }
});

/** 清空必须同步清除请求闭包中的原文，同时唤醒正在等待结算的导出。 */
for (const action of ['clear', 'owner', 'dispose']) test(`${action}同步撤销占位和外部原文，晚提交无效且等待导出结束`, async () => {
  const storage = createRecordingStorage({ name: crypto.randomUUID() });
  const recorder = createSessionRecorder({ storage, sourceId: action, getInitialState: () => ({ initial: true }) });
  try {
    await recorder.setOwnerToken('fixture'); const capture = recorder.createCapture();
    let privateRaw = '不得进入事件的秘密正文';
    capture.onInvalidate(() => { privateRaw = ''; });
    const slot = capture.reserve('http-chunk', {}, 100); assert.ok(slot);
    const exported = recorder.exportSample();
    const rejected = assert.rejects(exported, /identity changed|cleared/);
    const cancellation = action === 'clear' ? recorder.clear() : action === 'owner' ? recorder.setOwnerToken('next') : recorder.dispose();
    assert.equal(privateRaw, ''); await cancellation; await rejected;
    slot.commit({ text: '迟到正文' }); assert.equal(recorder.getStatus().queuedBytes, 0);
  } finally { await recorder.dispose(); await storage.close(); }
});

test('所有终态均结算原槽，commit二次清理字段且只移除自身失效订阅', async () => {
  const storage = createRecordingStorage({ name: crypto.randomUUID() });
  const recorder = createSessionRecorder({ storage, sourceId: 'terminal', getInitialState: () => ({ initial: true }) });
  try {
    await recorder.setOwnerToken('fixture'); const capture = recorder.createCapture();
    let called = 0; const unsubscribe = capture.onInvalidate(() => { called++; });
    const first = capture.reserve('http-chunk', {}, 200), last = capture.reserve('http-chunk', {}, 100);
    assert.ok(first); assert.ok(last);
    first.commit({ text: '安全原文', token: '不保存' }, ['body-sanitized']); last.discard('http-body-aborted');
    const sample = await recorder.exportSample();
    assert.equal(sample.events.length, 2); assert.ok(!JSON.stringify(sample).includes('不保存'));
    assert.ok(sample.incomplete.includes('body-sanitized')); assert.ok(sample.incomplete.includes('http-body-aborted'));
    unsubscribe(); await recorder.clear(); assert.equal(called, 0);
    const noop = getRecordingCapture(); assert.equal(noop.reserve('http-chunk', {}, 10), null); noop.onInvalidate(() => {} )();
  } finally { await recorder.dispose(); await storage.close(); }
});

/** 暂存正文期间也检查持久代际；不能因禁止落盘而一直看不见另一页的清空。 */
test('远程清空撤销pending槽；inflight硬拒绝只清理相关capture并释放原文字节', async () => {
  const name = crypto.randomUUID();
  const storage = createRecordingStorage({ name, maxBytes: 700 }), otherStorage = createRecordingStorage({ name });
  const recorder = createSessionRecorder({ storage, sourceId: 'invalidations', getInitialState: () => ({ initial: true }) });
  const other = createSessionRecorder({ storage: otherStorage, sourceId: 'other', getInitialState: () => ({ initial: true }) });
  try {
    await recorder.setOwnerToken('fixture'); await other.setOwnerToken('fixture');
    let raw = '私有正文'; const capture = recorder.createCapture(); capture.onInvalidate(() => { raw = ''; });
    const slot = capture.reserve('http-chunk', {}, 100); assert.ok(slot);
    await other.clear(); await recorder.flush();
    assert.equal(raw, ''); assert.equal(recorder.getStatus().queuedBytes, 0);
    slot.commit({ text: '迟到正文' }); assert.equal(recorder.getStatus().queuedBytes, 0);
    recorder.record('action', { text: 'x'.repeat(1000) }); const saving = recorder.flush();
    const fresh = recorder.createCapture(); raw = '新私有正文'; fresh.onInvalidate(() => { raw = ''; });
    const pending = fresh.reserve('http-chunk', {}, 100); assert.ok(pending);
    await assert.rejects(saving, /recording-storage-rejected/);
    assert.equal(raw, ''); assert.equal(recorder.getStatus().queuedBytes, 0);
    pending.commit({ text: '不得复活' }); recorder.record('action', { text: '恢复录制' }); await recorder.flush();
    assert.deepEqual((await recorder.exportSample()).events.map(event => event.data), [{ text: '恢复录制' }]);
  } finally { await recorder.dispose(); await other.dispose(); await storage.close(); await otherStorage.close(); }
});

test('等待结算有界超时撤销请求闭包，安全缺口替代pending且导出结束', async () => {
  let clock = 1000;
  const storage = createRecordingStorage({ name: crypto.randomUUID(), now: () => clock });
  const recorder = createSessionRecorder({ storage, sourceId: 'deadline', now: () => clock, getInitialState: () => ({ initial: true }),
    setTimer: (fn, delay) => setTimeout(() => { clock += delay; fn(); }, delay > 1000 ? 5 : delay) });
  try {
    await recorder.setOwnerToken('fixture'); const capture = recorder.createCapture();
    let raw = '私有正文'; capture.onInvalidate(() => { raw = ''; });
    assert.ok(capture.reserve('http-chunk', {}, 100));
    const sample = await recorder.exportSample();
    assert.equal(raw, ''); assert.ok(sample.incomplete.includes('recording-reservation-timeout'));
    assert.ok(!JSON.stringify(sample).includes('pending')); assert.equal(recorder.getStatus().queuedBytes, 0);
  } finally { await recorder.dispose(); await storage.close(); }
});

/** 调用边界之后新增的槽仍会阻挡同组flush，导出也必须等待它而不是微任务忙等。 */
test('导出期间新增更晚序号的pending槽也让出事件循环等待结算', async () => {
  const storage = createRecordingStorage({ name: crypto.randomUUID() });
  const put = storage.put, revision = storage.revision;
  let revisionReads = 0;
  storage.revision = async (...args) => { revisionReads++; return revision(...args); };
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  storage.put = async (...args) => { await gate; return put(...args); };
  const recorder = createSessionRecorder({ storage, sourceId: 'late-slot', getInitialState: () => ({ initial: true }) });
  try {
    await recorder.setOwnerToken('fixture'); revisionReads = 0; recorder.record('action', { text: '首轮' });
    const saving = recorder.flush(); recorder.record('action', { text: '导出边界' });
    const exported = recorder.exportSample();
    const slot = recorder.createCapture().reserve('http-chunk', {}, 100); assert.ok(slot);
    release(); setTimeout(() => slot.commit({ text: '安全迟到块' }), 200);
    const sample = await exported; await saving;
    assert.ok(revisionReads <= 2, `不能轮询未结算槽，实际读取代际${revisionReads}次`);
    assert.deepEqual(sample.events.map(event => event.data), [{ text: '首轮' }, { text: '导出边界' }, { text: '安全迟到块' }]);
  } finally { release(); await recorder.dispose(); await storage.close(); }
});

/** 无关槽持续完成只应唤醒检查，不能让旧正文每次再获得完整30秒。 */
test('持续无关结算不能续期单次导出的绝对截止点', async () => {
  let clock = 1000, timerId = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const storage = createRecordingStorage({ name: crypto.randomUUID(), now: () => clock });
  const recorder = createSessionRecorder({ storage, sourceId: 'absolute-deadline', now: () => clock,
    checkpointIntervalMs: 1_000_000, getInitialState: () => ({ initial: true }),
    setTimer: (run, delay) => { const id = ++timerId; timers.set(id, { at: clock + delay, run }); return id; },
    clearTimer: id => { timers.delete(Number(id)); } });
  const drain = async () => { for (let index = 0; index < 8; index++) await new Promise<void>(resolve => setImmediate(resolve)); };
  let completed: Promise<void> | undefined;
  try {
    await recorder.setOwnerToken('fixture');
    const old = recorder.createCapture(); let privateRaw = '旧私有正文', invalidatedAt: number | undefined;
    old.onInvalidate(() => { privateRaw = ''; invalidatedAt = clock; });
    const oldSlot = old.reserve('http-chunk', {}, 100); assert.ok(oldSlot);
    let sample: Awaited<ReturnType<typeof recorder.exportSample>> | undefined, failure: unknown;
    completed = recorder.exportSample().then(value => { sample = value; }, cause => { failure = cause; });
    await drain();
    for (let step = 1; step <= 5; step++) {
      const unrelated = recorder.createCapture().reserve('http-chunk', {}, 100); assert.ok(unrelated);
      unrelated.commit({ text: '无关结算' }); await drain();
      clock += 10_000;
      for (const [id, timer] of [...timers]) if (timer.at <= clock && timers.delete(id)) timer.run();
      await drain();
      if (step === 3) assert.equal(privateRaw, '', '首次导出30秒后必须释放旧原文，不能被无关结算延长');
    }
    await completed;
    assert.equal(failure, undefined); assert.equal(invalidatedAt, 31_000);
    assert.ok(sample?.incomplete.includes('recording-reservation-timeout'));
    oldSlot.commit({ text: '迟到正文不得复活' }); await recorder.flush();
    assert.equal(recorder.getStatus().queuedBytes, 0);
  } finally { await recorder.dispose(); await completed; await storage.close(); }
});
