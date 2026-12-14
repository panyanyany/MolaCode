import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createNativeHistoryGc } from '../../srv/native-history-gc';

test('Outbox 仅入队 delete 策略目标，拒绝未知 Agent 和非法 ID，忽略 detach', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-gc-'));
  const gc = createNativeHistoryGc({
    sessionsDir: dir,
    deleteNativeHistory: async () => {},
  });
  try {
    assert.throws(() => gc.enqueue({ id: 's1' }, [{ agent: 'unknown', id: 'abc' }]), /尚不支持/);
    assert.throws(() => gc.enqueue({ id: 's1' }, [{ agent: 'agy', id: '../bad' }]), /无效/);
    assert.equal(gc.enqueue({ id: 's1' }, [{ agent: 'relay', id: 'r1' }]), 0);
    assert.equal(gc.listPending().length, 0);

    assert.equal(gc.enqueue({ id: 's1', cwd: '/proj' }, [
      { agent: 'relay', id: 'r1' },
      { agent: 'agy', id: 'conv-1' },
    ]), 1);
    assert.equal(gc.listPending().length, 1);
    assert.equal(gc.listPending()[0].agent, 'agy');
  } finally {
    gc.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('失败按指数退避，达到最大重试上限后标记 abandoned 并停止继续重试', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-gc-retry-'));
  let now = 1_000_000;
  let calls = 0;
  const errors: Array<{ attempts: number; abandoned?: boolean }> = [];
  const gc = createNativeHistoryGc({
    sessionsDir: dir,
    now: () => now,
    baseRetryDelayMs: 1_000,
    maxAttempts: 3,
    deleteNativeHistory: async () => {
      calls++;
      throw new Error('cli offline');
    },
    onError: entry => errors.push({ attempts: entry.attempts, abandoned: entry.abandoned }),
  });
  try {
    gc.enqueue({ id: 's1' }, [{ agent: 'agy', id: 'conv-1' }]);

    await gc.drain(); // attempt 1 -> next_retry_at = now + 1000
    assert.equal(calls, 1);
    assert.equal(gc.listPending()[0].nextRetryAt, now + 1_000);
    assert.equal(errors[0].abandoned, undefined);

    // 未到退避时间不会提前重试。
    now += 500;
    await gc.drain();
    assert.equal(calls, 1);

    // 到达退避时间：attempt 2 -> next_retry_at = now + 2000
    now += 500;
    await gc.drain();
    assert.equal(calls, 2);
    assert.equal(gc.listPending()[0].nextRetryAt, now + 2_000);

    // attempt 3 -> 达到上限，标记 abandoned，不再继续尝试。
    now += 2_000;
    const third = await gc.drain();
    assert.equal(calls, 3);
    assert.equal(third.pending, 0);
    assert.equal(errors[2].abandoned, true);

    now += 60_000;
    await gc.drain({ force: true });
    assert.equal(calls, 3);
  } finally {
    gc.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('close() 期间在途 drain 安静退出不误报 onError，损坏 session_context 回退最小对象', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-gc-close-'));
  let release!: () => void;
  let receivedSession: unknown;
  const reported: unknown[] = [];
  const gc = createNativeHistoryGc({
    sessionsDir: dir,
    deleteNativeHistory: async session => {
      receivedSession = session;
      await new Promise<void>(resolve => { release = resolve; });
      throw new Error('interrupted by shutdown');
    },
    onError: (_entry, err) => reported.push(err),
  });
  try {
    gc.enqueue({ id: 's1' }, [{ agent: 'agy', id: 'conv-1' }]);
    // 人工写入非对象 JSON "null"，验证反序列化安全回退。
    const db = new DatabaseSync(join(dir, 'native-history-gc.sqlite'));
    db.prepare('UPDATE pending_native_deletions SET session_context = ?').run('null');
    db.close();

    const draining = gc.drain({ force: true });
    while (!release) await new Promise(resolve => setImmediate(resolve));
    gc.close();
    release();
    const res = await draining;
    assert.deepEqual(receivedSession, { id: 's1' });
    assert.equal(res.deleted, 0);
    assert.deepEqual(reported, []);
  } finally {
    gc.close();
    await rm(dir, { recursive: true, force: true });
  }
});
