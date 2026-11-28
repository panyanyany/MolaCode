import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionCacheStorage, type StoredSessionEntry } from '../../src/session/session-cache-storage';

const entry = (id: string, lastUsed = Date.now(), weight = 10): StoredSessionEntry => ({
  snapshot: { sessionId: id, messages: [{ role: 'assistant', content: id }], historyPending: true } as any,
  version: 'v1', contentAuthority: 'authoritative', weight, lastUsed, etag: '"v1"',
});
const store = (limits?: { count: number; weight: number }) => createSessionCacheStorage(`cache-test-${crypto.randomUUID()}`, limits);

test('真实 IndexedDB 保存正文、版本、validator、分页进度，并按认证分区隔离', async () => {
  const db = store();
  await db.put('one', 's', entry('s'));
  assert.equal((await db.get('one', 's'))?.etag, '"v1"');
  assert.equal((await db.get('one', 's'))?.snapshot.historyPending, true);
  assert.equal(await db.get('two', 's'), undefined);
});

test('LRU 同时受条数和权重限制，读取会更新访问顺序', async () => {
  const db = store({ count: 2, weight: 25 });
  await db.put('one', 'a', entry('a', 1)); await db.put('one', 'b', entry('b', 2));
  await db.get('one', 'a'); await db.put('one', 'c', entry('c', Date.now() + 1));
  assert.equal(await db.get('one', 'b'), undefined);
  assert.ok(await db.get('one', 'a')); assert.ok(await db.get('one', 'c'));
  await db.put('one', 'huge', entry('huge', Date.now(), 30));
  assert.equal(await db.get('one', 'huge'), undefined);
});

test('删除与写入串行，删除前排队的写入不能复活正文；retain 不跨认证分区清理', async () => {
  const db = store();
  const write = db.put('one', 'a', entry('a'));
  const remove = db.remove('one', new Set(['a']));
  await Promise.all([write, remove]);
  assert.equal(await db.get('one', 'a'), undefined);
  await db.put('one', 'a', entry('a')); await db.put('one', 'b', entry('b'));
  await db.put('two', 'b', entry('b')); await db.remove('one', new Set(['a']), true);
  assert.ok(await db.get('one', 'a')); assert.equal(await db.get('one', 'b'), undefined);
  assert.ok(await db.get('two', 'b'));
});

test('数据库写入失败抛出原异常，后续队列仍可继续使用', async () => {
  const db = store();
  const broken = entry('bad'); (broken.snapshot as any).uncloneable = () => {};
  await assert.rejects(db.put('one', 'bad', broken), { name: 'DataCloneError' });
  await db.put('one', 'good', entry('good'));
  assert.ok(await db.get('one', 'good'));
});

test('事务中止保留原始配额异常，不产生未处理的 tx.done 拒绝', async () => {
  const db = store();
  const original = IDBObjectStore.prototype.put;
  const failure = new DOMException('fixture storage quota', 'QuotaExceededError');
  IDBObjectStore.prototype.put = function () { this.transaction.abort(); throw failure; };
  try { await assert.rejects(db.put('one', 'bad', entry('bad')), error => error === failure); }
  finally { IDBObjectStore.prototype.put = original; }
  await db.put('one', 'good', entry('good'));
  assert.ok(await db.get('one', 'good'));
});
