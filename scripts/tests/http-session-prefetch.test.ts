import assert from 'node:assert/strict';
import test from 'node:test';

import {
  prefetchHttpSessionSnapshot,
  resetHttpSessionSnapshotCache,
} from '../../src/session/http-session-loader';

type FetchCall = { url: string; headers: Record<string, string> };

/** 造一个能把 URL 里的 loadRequestId 回显成合法 envelope 的假 fetch。 */
function createFetch(options: { status?: number; sessions?: number; calls: FetchCall[]; etag?: string | null }) {
  return (async (url: string, init: { headers: Record<string, string> }) => {
    options.calls.push({ url: String(url), headers: init.headers });
    const status = options.status ?? 200;
    if (status === 304) {
      return {
        status,
        ok: false,
        headers: { get: () => options.etag ?? null },
        json: async () => ({}),
      } as any;
    }
    if (status !== 200) {
      return { status, ok: false, headers: { get: () => null }, json: async () => ({}) } as any;
    }
    const requestId = new URL(String(url), 'http://localhost').searchParams.get('loadRequestId') || '';
    const sessionId = decodeURIComponent(String(url).split('/api/sessions/')[1].split('/snapshot')[0]);
    return {
      status: 200,
      ok: true,
      headers: { get: () => options.etag ?? '"etag-1"' },
      json: async () => ({
        ok: true,
        snapshot: {
          sessionId,
          loadRequestId: requestId,
          authoritative: true,
          messages: Array.from({ length: options.sessions ?? 2 }, (_, index) => ({ role: 'assistant', content: `m${index}` })),
        },
      }),
    } as any;
  }) as unknown as typeof fetch;
}

test('预取成功时把快照交给缓存回调，并记住 ETag', async () => {
  resetHttpSessionSnapshotCache();
  const calls: FetchCall[] = [];
  const applied: any[] = [];
  const validators: (string | null | undefined)[] = [];

  prefetchHttpSessionSnapshot({
    sessionId: 'session-1',
    authToken: 'token',
    fetchJson: createFetch({ calls }),
    hasAuthoritativeContent: () => true,
    applyToCache: (snapshot, etag) => { applied.push(snapshot); validators.push(etag); },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/sessions\/session-1\/snapshot\?/);
  assert.match(calls[0].url, /reason=background_prefetch/);
  assert.equal(calls[0].headers.Authorization, 'Bearer token');
  assert.equal(applied.length, 1);
  assert.equal(applied[0].messages.length, 2);
  assert.deepEqual(validators, ['"etag-1"'], '预取 validator 必须与正文一起交给持久缓存');

  // 第二次预取带上 ETag；304 时不应该再写缓存。
  const calls2: FetchCall[] = [];
  const applied2: any[] = [];
  prefetchHttpSessionSnapshot({
    sessionId: 'session-1',
    authToken: 'token',
    fetchJson: createFetch({ calls: calls2, status: 304 }),
    hasAuthoritativeContent: () => true,
    applyToCache: (snapshot) => applied2.push(snapshot),
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls2[0].headers['If-None-Match'], '"etag-1"');
  assert.deepEqual(applied2, []);
});

test('未认证 / 失败响应都不写缓存，也不降级到其它路径', async () => {
  resetHttpSessionSnapshotCache();
  const calls: FetchCall[] = [];
  const applied: any[] = [];

  prefetchHttpSessionSnapshot({ sessionId: 'session-2', authToken: '', fetchJson: createFetch({ calls }), hasAuthoritativeContent: () => true, applyToCache: (s) => applied.push(s) });
  assert.equal(calls.length, 0, '没有 token 时不应该发请求');

  prefetchHttpSessionSnapshot({ sessionId: 'session-2', authToken: 'token', fetchJson: createFetch({ calls, status: 401 }), hasAuthoritativeContent: () => true, applyToCache: (s) => applied.push(s) });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.deepEqual(applied, []);
});

test('同会话已有请求在飞时跳过预取，避免两份快照互相覆盖', async () => {
  resetHttpSessionSnapshotCache();
  const calls: FetchCall[] = [];
  const applied: any[] = [];
  const fetchJson = createFetch({ calls });

  prefetchHttpSessionSnapshot({ sessionId: 'session-3', authToken: 'token', fetchJson, hasAuthoritativeContent: () => true, applyToCache: (s) => applied.push(s) });
  prefetchHttpSessionSnapshot({ sessionId: 'session-3', authToken: 'token', fetchJson, hasAuthoritativeContent: () => true, applyToCache: (s) => applied.push(s) });

  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(applied.length, 1);
});
