import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder } from '../../src/diagnostics/session-recorder';
import { validateTrafficSample } from '../../src/shared/traffic-recording';

/** 本地读与网络读一样必须有起终点，跨检查点不能伪装完整。 */
test('缓存读未完成、孤儿结果与跨检查点明确保留缺口', async () => {
  let clock = 1000;
  const storage = createRecordingStorage({ name: crypto.randomUUID(), now: () => clock });
  const recorder = createSessionRecorder({ storage, sourceId: 'cache', now: () => clock,
    checkpointIntervalMs: 1000, getInitialState: () => ({ initial: true }) });
  try {
    await recorder.setOwnerToken('fixture');
    recorder.record('cache-request', { sessionId: 's' }, { requestId: 'read', sessionId: 's' });
    assert.ok((await recorder.exportSample()).incomplete.includes('pending-cache-request'));
    clock = 2500;
    recorder.record('cache-result', { entry: null }, { requestId: 'read', sessionId: 's' });
    assert.ok((await recorder.exportSample()).incomplete.includes('checkpoint-during-io'));
    clock = 4000;
    recorder.record('cache-result', { entry: null }, { requestId: 'orphan', sessionId: 's' });
    assert.ok((await recorder.exportSample()).incomplete.includes('orphan-cache-response'));
  } finally { await recorder.dispose(); await storage.close(); }
});

/** 多标签页同一 owner 共用容量，但指定页面不能被另一页的较新记录冒领。 */
test('同身份多页面严格绑定来源，过滤条件不匹配时不能导出另一活跃页', async () => {
  const storage = createRecordingStorage({ name: crypto.randomUUID(), now: () => 2000 });
  const first = createSessionRecorder({ storage, sourceId: 'page-a', now: () => 1000, getInitialState: () => ({ initial: 'a' }) });
  const second = createSessionRecorder({ storage, sourceId: 'page-b', now: () => 1500, getInitialState: () => ({ initial: 'b' }) });
  const refreshed = createSessionRecorder({ storage, sourceId: 'page-b', now: () => 2000, getInitialState: () => ({ initial: 'new' }) });
  try {
    await first.setOwnerToken('shared'); await second.setOwnerToken('shared'); await refreshed.setOwnerToken('shared');
    first.record('action', { name: 'a' }, { sessionId: 'phone-session' }); await first.flush();
    second.record('action', { name: 'b' }, { sessionId: 'desktop-session' }); await second.flush();
    assert.equal((await first.exportSample()).sourceId, 'page-a');
    assert.equal((await first.exportSample({ sessionId: 'phone-session' })).sourceId, 'page-a');
    assert.equal((await second.exportSample()).sourceId, 'page-b');
    assert.equal((await refreshed.exportSample()).sourceId, 'page-b');
    await assert.rejects(second.exportSample({ sessionId: 'phone-session' }), /no recording segments/);
    await assert.rejects(first.exportSample({ sessionId: 'desktop-session' }), /no recording segments/);
  } finally { await first.dispose(); await second.dispose(); await refreshed.dispose(); await storage.close(); }
});

/** 另一个标签页清空后，不仅拒绝旧事务，也要撤销旧请求捕获回调。 */
test('跨页面清空被发现后旧请求capture不能继续产生新片段', async () => {
  const name = crypto.randomUUID();
  const a = createRecordingStorage({ name }), b = createRecordingStorage({ name });
  const first = createSessionRecorder({ storage: a, sourceId: 'a', getInitialState: () => ({ initial: true }) });
  const second = createSessionRecorder({ storage: b, sourceId: 'b', getInitialState: () => ({ initial: true }) });
  try {
    await first.setOwnerToken('same'); await second.setOwnerToken('same');
    const old = second.createCapture();
    old('http-request', { url: '/snapshot' }, { requestId: 'old' });
    await first.clear(); await second.flush();
    assert.equal(second.getStatus().queuedBytes, 0);
    old('http-chunk', { text: '迟到正文' }, { requestId: 'old' });
    assert.equal(second.getStatus().queuedBytes, 0);
    second.record('action', { name: 'new' }); await second.flush();
    assert.equal((await second.exportSample()).events.length, 1);
  } finally { await first.dispose(); await second.dispose(); await a.close(); await b.close(); }
});

/** 未回复探测跨检查点时，单独导出的 pong 没有对应 ping，必须明确拒绝完整回放。 */
test('跨检查点探测与孤儿pong保留缺口，清空和换身份撤销旧探测关联', async () => {
  let clock = 1000;
  const storage = createRecordingStorage({ name: crypto.randomUUID(), now: () => clock });
  const recorder = createSessionRecorder({ storage, sourceId: 'probe', now: () => clock,
    getInitialState: () => ({ initial: true }) });
  try {
    await recorder.setOwnerToken('fixture'); recorder.record('action', { name: 'start' });
    clock = 60_999; recorder.record('ws-send', { type: 'ping', ts: clock }); await recorder.flush();
    clock = 61_001; recorder.record('ws-receive', { type: 'pong', ts: 60_999 });
    const crossed = await recorder.exportSample();
    assert.ok(crossed.incomplete.includes('checkpoint-during-probe'));
    assert.equal(crossed.events.length, 1);
    assert.throws(() => validateTrafficSample(crossed), /incomplete/);
    for (const reset of [() => recorder.clear(), () => recorder.setOwnerToken('next-owner')]) {
      recorder.record('ws-send', { type: 'ping', ts: ++clock });
      await reset(); recorder.record('ws-receive', { type: 'pong', ts: clock });
      const orphan = await recorder.exportSample();
      assert.ok(orphan.incomplete.includes('orphan-probe-response'));
      assert.throws(() => validateTrafficSample(orphan), /incomplete/);
    }
    await recorder.clear();
    for (let index = 0; index < 65; index++) recorder.record('ws-send', { type: 'ping', ts: ++clock });
    assert.ok((await recorder.exportSample()).incomplete.includes('probe-tracking-overflow'));
  } finally { await recorder.dispose(); await storage.close(); }
});
