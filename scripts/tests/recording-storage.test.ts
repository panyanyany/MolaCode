import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordingStorage } from '../../src/diagnostics/recording-storage';
import type { TrafficSample } from '../../src/shared/traffic-recording';

const owner = 'a'.repeat(64), other = 'b'.repeat(64);
const name = () => `recording-${crypto.randomUUID()}`;
const sample = (startedAt = 1000): TrafficSample => ({ version: 1, sourceId: 'phone', startedAt,
  initialState: { sessions: [] }, incomplete: [], events: [{ seq: 1, at: 10, kind: 'action', sessionId: 's', data: { text: '原文' } }] });

test('真实事务跨实例共同限额，重开保留原文及元数据并隔离身份', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(sample())).byteLength;
  const dbName = name();
  const one = createRecordingStorage({ name: dbName, maxBytes: bytes * 2, now: () => 2000 });
  const two = createRecordingStorage({ name: dbName, maxBytes: bytes * 2, now: () => 2000 });
  try {
    await Promise.all([one.put(owner, 'old', sample(1000)), two.put(other, 'middle', sample(1100)), one.put(owner, 'new', sample(1200))]);
    assert.equal(await one.get(owner, 'old'), undefined);
    assert.equal((await two.list(other))[0].id, 'middle');
    assert.equal((await one.list(owner))[0].id, 'new');
    await one.close();
    const reopened = createRecordingStorage({ name: dbName, maxBytes: bytes * 2, now: () => 2000 });
    try {
      assert.equal((await reopened.get(owner, 'new'))?.events[0].sessionId, 's');
      assert.equal(await reopened.get(other, 'new'), undefined);
      assert.equal((await reopened.list(owner, { sessionId: 's', from: 1205, to: 1220 }))[0].bytes, bytes);
    } finally { await reopened.close(); }
  } finally { await Promise.all([one.close(), two.close()]); }
});

test('超大片段拒绝且不淘汰有效数据；过期数据不读取并可清理', async () => {
  let clock = 2000;
  const bytes = new TextEncoder().encode(JSON.stringify(sample())).byteLength;
  const db = createRecordingStorage({ name: name(), maxBytes: bytes * 2, ttlMs: 2000, now: () => clock });
  try {
    await db.put(owner, 'kept', sample());
    const huge = sample(); huge.events[0].data = { text: 'x'.repeat(bytes * 3) };
    assert.equal(await db.put(owner, 'huge', huge), false);
    assert.ok(await db.get(owner, 'kept'));
    clock = 3010;
    assert.equal(await db.get(owner, 'kept'), undefined);
    await assert.rejects(db.readMany(owner, ['kept']), /unavailable/);
    assert.deepEqual(await db.list(owner), []);
    assert.equal(await db.put(owner, 'expired', sample()), false);
  } finally { await db.close(); }
});

test('清理隔离同页面排队写入及其他页面持有的旧代际，不影响其他身份', async () => {
  const dbName = name(); const db = createRecordingStorage({ name: dbName, now: () => 2000 });
  const second = createRecordingStorage({ name: dbName, now: () => 2000 });
  try {
    const oldRevision = await second.revision(owner);
    const pending = db.put(owner, 'late', sample()); const clear = db.clear(owner);
    await Promise.all([pending, clear]);
    assert.equal(await db.get(owner, 'late'), undefined);
    assert.equal(await second.put(owner, 'other-late', sample(), oldRevision), false);
    assert.equal(await second.put(owner, 'fresh', sample(), await second.revision(owner)), true);
    await db.put(other, 'unrelated', sample()); await db.clear(owner);
    assert.equal(await second.get(owner, 'fresh'), undefined);
    assert.ok(await second.get(other, 'unrelated'));
  } finally { await Promise.all([db.close(), second.close()]); }
});

test('原子导出冻结多个正文；缺失片段明确报错且不返回部分成功', async () => {
  const db = createRecordingStorage({ name: name(), now: () => 2000 });
  try {
    await db.put(owner, 'first', sample()); await db.put(owner, 'second', sample(1100));
    const snapshot = await db.readMany(owner, ['first', 'second']);
    await db.clear(owner);
    assert.equal(snapshot.length, 2); assert.equal(snapshot[1].startedAt, 1100);
    await assert.rejects(db.readMany(owner, ['first', 'missing']), /unavailable/);
  } finally { await db.close(); }
});

test('配额异常原样传播，失败后下一次事务可以正常提交', async () => {
  const db = createRecordingStorage({ name: name(), now: () => 2000 });
  const original = IDBObjectStore.prototype.put;
  const failure = new DOMException('fixture quota', 'QuotaExceededError');
  try {
    IDBObjectStore.prototype.put = function () { this.transaction.abort(); throw failure; };
    await assert.rejects(db.put(owner, 'failed', sample()), error => error === failure);
    IDBObjectStore.prototype.put = original;
    assert.equal(await db.put(owner, 'retry', sample()), true);
    assert.ok(await db.get(owner, 'retry'));
  } finally { IDBObjectStore.prototype.put = original; await db.close(); }
});
