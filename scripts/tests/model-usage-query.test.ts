import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createModelUsageQuery } from '../../src/ui/model-usage-query';
import type { QuotaResult, UsageResult } from '../../src/shared/model-usage';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const tick = () => new Promise(resolve => setTimeout(resolve, 15));
const quota = (agent: 'codex' | 'agy', checkedAt = Date.now()): QuotaResult => ({ agent, windows: [], checkedAt });
const usage = (checkedAt = Date.now()): UsageResult => ({ rows: [], missing: 0, errors: [], checkedAt });
const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;

test('同一个额度键由 Query Core 去重并在通知失效后刷新', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return json(quota('codex', calls)); };
  const query = createModelUsageQuery({ getToken: () => 'secret', onChange() {} });
  query.setActive(['codex'], null);
  await tick();
  query.setActive(['codex'], null);
  await tick();
  assert.equal(calls, 1);
  query.invalidate({ type: 'model_usage_updated', resource: 'quota', agent: 'codex' });
  await tick();
  assert.equal(calls, 2);
  query.dispose();
});

test('在途失效不会丢通知，包含初次加载', async () => {
  let calls = 0;
  let release!: () => void;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) await new Promise<void>(resolve => { release = resolve; });
    return json(quota('agy', calls));
  };
  const query = createModelUsageQuery({ getToken: () => 't', onChange() {} });
  query.setActive(['agy'], null);
  await tick();
  query.invalidate({ type: 'model_usage_updated', resource: 'quota', agent: 'agy' });
  release();
  await tick(); await tick();
  assert.equal(calls, 2);
  query.dispose();
});

test('未观察的键标记失效，重订阅读取更新值', async () => {
  let calls = 0;
  globalThis.fetch = async (_input, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token');
    calls++;
    return json(quota('codex', calls));
  };
  const query = createModelUsageQuery({ getToken: () => 'token', onChange() {} });
  query.setActive(['codex'], null);
  await tick();
  query.setActive([], null);
  query.invalidate({ type: 'model_usage_updated', resource: 'quota', agent: 'codex' });
  assert.equal(calls, 1);
  query.setActive(['codex'], null);
  await tick();
  assert.equal(calls, 2);
  query.dispose();
});

test('切换凭据会取消并清空旧缓存，queryKey 不携带 token', async () => {
  let token = 'one';
  let calls = 0;
  globalThis.fetch = async (_input, init) => {
    calls++;
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${token}`);
    return json(quota('codex', calls));
  };
  const query = createModelUsageQuery({ getToken: () => token, onChange() {} });
  query.setActive(['codex'], null);
  await tick();
  token = 'two';
  assert.equal(query.getQuota('codex'), undefined);
  query.setActive(['codex'], null);
  await tick();
  assert.equal(calls, 2);
  assert.equal(query.getQuota('codex')?.checkedAt, 2);
  query.dispose();
});

test('会话用量键隔离旧会话，保留旧结果并拒绝较旧 checkedAt', async () => {
  let checkedAt = 200;
  globalThis.fetch = async input => String(input).includes('scope=') ? json(usage(checkedAt)) : json(quota('codex'));
  const query = createModelUsageQuery({ getToken: () => 't', onChange() {} });
  query.setActive([], { scope: 'session', sessionId: 'a' });
  await tick();
  assert.equal(query.getUsage().data?.checkedAt, 200);
  query.setActive([], { scope: 'session', sessionId: 'b' });
  await tick();
  assert.equal(query.getUsage().data?.checkedAt, 200);
  checkedAt = 150;
  query.refreshUsage();
  await tick();
  assert.equal(query.getUsage().data?.checkedAt, 200);
  assert.equal(query.getUsage().data?.stale, true);
  query.dispose();
});

test('失败保留旧值并标 stale，响应异常和取消不污染缓存', async () => {
  let fail = false;
  globalThis.fetch = async () => {
    if (fail) throw new Error('offline');
    return json(quota('codex', 100));
  };
  const query = createModelUsageQuery({ getToken: () => 't', onChange() {} });
  query.setActive(['codex'], null);
  await tick();
  fail = true;
  query.invalidate({ type: 'model_usage_updated', resource: 'quota', agent: 'codex' });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(query.getQuota('codex')?.checkedAt, 100);
  assert.equal(query.getQuota('codex')?.stale, true);
  query.clear();
  assert.equal(query.getQuota('codex'), undefined);
  query.dispose();
});

test('dispose 解除观察者，后续状态不再触发通知', async () => {
  let changes = 0;
  globalThis.fetch = async () => json(quota('agy'));
  const query = createModelUsageQuery({ getToken: () => 't', onChange() { changes++; } });
  query.setActive(['agy'], null);
  query.dispose();
  const afterDispose = changes;
  await tick();
  assert.equal(changes, afterDispose);
});

test('clear 取消在途请求并清空其结果', async () => {
  let aborted = false;
  globalThis.fetch = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => { aborted = true; reject(new DOMException('aborted', 'AbortError')); }, { once: true });
  });
  const query = createModelUsageQuery({ getToken: () => 't', onChange() {} });
  query.setActive(['codex'], null);
  await tick();
  query.clear();
  await tick();
  assert.equal(aborted, true);
  assert.equal(query.getQuota('codex'), undefined);
  query.dispose();
});

test('认证前不查询，退出后通知和重连不能带回旧凭据数据', async () => {
  let calls = 0, token = '';
  globalThis.fetch = async () => { calls++; return json(quota('codex')); };
  const query = createModelUsageQuery({ getToken: () => token, onChange() {} });
  try {
    query.setActive(['codex'], null);
    query.reconnect();
    await tick();
    assert.equal(calls, 0);
    token = 'first';
    query.setActive(['codex'], null);
    await tick();
    assert.ok(query.getQuota('codex')?.checkedAt);
    token = '';
    query.clear();
    query.invalidate({ type: 'model_usage_updated', resource: 'quota', agent: 'codex' });
    query.reconnect();
    await tick();
    assert.equal(calls, 1);
    assert.equal(query.getQuota('codex'), undefined);
  } finally { query.dispose(); }
});

test('全部范围跨会话复用，推送只重读当前范围，其余范围下次打开时更新', async () => {
  const reads: string[] = [];
  globalThis.fetch = async input => {
    const params = new URL(String(input), 'http://localhost').searchParams;
    reads.push(params.get('scope') + '/' + (params.get('sessionId') ?? ''));
    return json(usage());
  };
  const query = createModelUsageQuery({ getToken: () => 'test', onChange() {} });
  try {
    query.setActive([], { scope: 'session', sessionId: 'a' });
    await tick();
    query.setActive([], { scope: 'all', sessionId: 'a' });
    await tick();
    query.setActive([], { scope: 'all', sessionId: 'b' });
    await tick();
    assert.deepEqual(reads, ['session/a', 'all/']);
    query.invalidate({ type: 'model_usage_updated', resource: 'usage' });
    await tick();
    assert.deepEqual(reads, ['session/a', 'all/', 'all/']);
    query.setActive([], { scope: 'session', sessionId: 'a' });
    await tick();
    assert.deepEqual(reads, ['session/a', 'all/', 'all/', 'session/a']);
  } finally { query.dispose(); }
});
