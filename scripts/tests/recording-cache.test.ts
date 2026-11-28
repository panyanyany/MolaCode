import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import { createSessionRecorder, installSessionRecorder } from '../../src/diagnostics/session-recorder';
import type { SessionCacheEntry } from '../../src/session/session-cache-types';

Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: 'localhost' } });
const entry: SessionCacheEntry = { snapshot: { sessionId: 's', agent: 'codex', messages: [{ role: 'assistant', content: '磁盘原文' }] },
  version: 'v1', etag: '"v1"', contentAuthority: 'authoritative', weight: 200, lastUsed: 1000 };

test('真实持久缓存读取录制原文及ETag，刷新回放不依赖未来正文预填', async () => {
  const { connectionState } = await import('../../src/state');
  const persistence = await import('../../src/session/session-cache-persistence');
  connectionState.authToken = `cache-capture-${crypto.randomUUID()}`;
  persistence.persistSessionCache('s', entry); await persistence.readPersistedSessionCache('s');
  const storage = createRecordingStorage({ name: `cache-recording-${crypto.randomUUID()}`, now: () => 2000 });
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => 1000, getInitialState: () => ({ cache: [] }) });
  try {
    await recorder.setOwnerToken('fixture'); installSessionRecorder(recorder);
    assert.equal((await persistence.readPersistedSessionCache('s'))?.etag, '"v1"');
    const sample = await recorder.exportSample();
    assert.deepEqual(sample.events.map(event => event.kind), ['cache-request', 'cache-result']);
    const restored = (sample.events[1].data as { entry: SessionCacheEntry }).entry;
    assert.equal(restored.snapshot.messages[0].content, '磁盘原文');
    assert.equal(restored.etag, '"v1"');
    assert.equal(sample.events[0].requestId, sample.events[1].requestId);
  } finally { installSessionRecorder(null); await recorder.dispose(); await storage.close(); connectionState.authToken = null; }
});

test('外部回放承诺驱动真实persistence，结果到达前不预填正文且不访问真实数据库', async () => {
  const { connectionState } = await import('../../src/state');
  const { readPersistedSessionCache } = await import('../../src/session/session-cache-persistence');
  const { installTrafficCacheReplay } = await import('../../src/diagnostics/recording-cache');
  let resolve!: (value: SessionCacheEntry) => void, calls = 0, gets = 0;
  let entered!: () => void;
  const nextRead = () => new Promise<void>(done => { entered = done; });
  const original = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (...args: Parameters<IDBObjectStore['get']>) { gets++; return original.apply(this, args); };
  try {
    connectionState.authToken = `replay-${crypto.randomUUID()}`;
    installTrafficCacheReplay(async id => { calls++; assert.equal(id, 's'); entered(); return new Promise(done => { resolve = done; }); });
    let settled = false;
    const firstRead = nextRead();
    const pending = readPersistedSessionCache('s').then(value => { settled = true; return value; });
    // SHA-256 身份计算在工作线程完成；不能假定一个 setImmediate 就一定进入回放读取。
    await firstRead;
    assert.equal(settled, false); assert.equal(calls, 1); assert.equal(gets, 0);
    resolve(entry); assert.equal((await pending)?.etag, '"v1"'); assert.equal(gets, 0);
    const secondRead = nextRead();
    const stale = readPersistedSessionCache('s'); await secondRead;
    connectionState.authToken = 'rotated'; resolve(entry);
    assert.equal(await stale, undefined, '真实代际守卫必须丢弃旧身份回放结果');
    connectionState.authToken = null;
    assert.equal(await readPersistedSessionCache('s'), undefined); assert.equal(calls, 2);
  } finally { IDBObjectStore.prototype.get = original; installTrafficCacheReplay(null); connectionState.authToken = null; }
});

test('cache捕获绑定开始时身份，迟到结果不进入新身份；错误保留原promise并录制结果', async () => {
  const { readRecordedCache } = await import('../../src/diagnostics/recording-cache');
  const storage = createRecordingStorage({ name: `cache-recording-${crypto.randomUUID()}`, now: () => 2000 });
  const recorder = createSessionRecorder({ storage, sourceId: 'tab', now: () => 1000, getInitialState: () => ({ cache: [] }) });
  let resolve!: (value: SessionCacheEntry) => void;
  try {
    await recorder.setOwnerToken('old'); installSessionRecorder(recorder);
    const pending = readRecordedCache('s', () => new Promise(done => { resolve = done; }));
    await recorder.setOwnerToken('new'); resolve(entry); await pending;
    recorder.record('action', { name: 'new owner' });
    const failure = new Error('fixture disk failed');
    await assert.rejects(readRecordedCache('s', () => Promise.reject(failure)), error => error === failure);
    const sample = await recorder.exportSample();
    assert.deepEqual(sample.events.map(event => event.kind), ['action', 'cache-request', 'cache-result']);
    assert.deepEqual(sample.events[2].data, { entry: null, error: 'cache-read-failed' });
  } finally { installSessionRecorder(null); await recorder.dispose(); await storage.close(); }
});
