import assert from 'node:assert/strict';
import test from 'node:test';

import { requestSessionPreviewsOverHttp } from '../../src/session/http-session-previews';

test('HTTP preview client 批量应用预览并在失败时逐个降级', async () => {
  const applied: any[] = [];
  const fallbacks: string[] = [];
  const calls: string[] = [];
  let ok = true;
  const fetchJson = async (input: RequestInfo | URL) => {
    calls.push(String(input));
    if (!ok) return new Response(null, { status: 503 });
    return new Response(JSON.stringify({
      ok: true,
      previews: [
        { sessionId: 'session-a', messages: [], preloadOnly: true },
        { sessionId: 'session-b', messages: [], preloadOnly: true },
      ],
      missing: [],
      failures: [],
    }), { status: 200 });
  };
  const options = {
    ids: ['session-a', 'session-b'],
    authToken: 'token-a',
    fetchJson: fetchJson as any,
    apply: (message: any) => applied.push(message),
    fallback: (sessionId: string) => fallbacks.push(sessionId),
    log: () => {},
  };

  await requestSessionPreviewsOverHttp(options);
  assert.equal(calls.length, 1);
  assert.deepEqual(applied.map((item) => item.type), ['session_info', 'session_info']);

  ok = false;
  await requestSessionPreviewsOverHttp(options);
  assert.deepEqual(fallbacks, ['session-a', 'session-b']);
});

test('HTTP preview client 对 401 强制登出而不批量降级', async () => {
  const applied: any[] = [];
  const fallbacks: string[] = [];
  await requestSessionPreviewsOverHttp({
    ids: ['session-a', 'session-b'],
    authToken: 'expired',
    fetchJson: async () => new Response(null, { status: 401 }),
    apply: (message: any) => applied.push(message),
    fallback: (sessionId: string) => fallbacks.push(sessionId),
    log: () => {},
  });
  assert.deepEqual(fallbacks, []);
  assert.deepEqual(applied, [{ type: 'force_logout', message: '登录状态已失效，请重新登录' }]);
});

test('HTTP preview client 将 missing/failures 作为终态而不 fallback', async () => {
  const applied: any[] = [];
  const fallbacks: string[] = [];
  const skipped: any[] = [];
  await requestSessionPreviewsOverHttp({
    ids: ['session-a', 'missing', 'broken'],
    authToken: 'token-a',
    fetchJson: async () => new Response(JSON.stringify({
      ok: true,
      previews: [{ sessionId: 'session-a', messages: [], preloadOnly: true }],
      missing: ['missing'],
      failures: [{ sessionId: 'broken', reason: 'error' }],
    }), { status: 200 }),
    apply: (message: any) => applied.push(message),
    fallback: (sessionId: string) => fallbacks.push(sessionId),
    onSkipped: (sessionId: string, reason: any) => skipped.push({ sessionId, reason }),
    log: () => {},
  });
  assert.deepEqual(fallbacks, []);
  assert.deepEqual(skipped, [
    { sessionId: 'missing', reason: 'missing' },
    { sessionId: 'broken', reason: 'error' },
  ]);
  assert.equal(applied.length, 1);
});

test('HTTP preview client 对 invalid payload 不批量降级', async () => {
  const fallbacks: string[] = [];
  const skipped: any[] = [];
  await requestSessionPreviewsOverHttp({
    ids: ['session-a'],
    authToken: 'token-a',
    fetchJson: async () => new Response('{"ok":true,"snapshot":{}}', { status: 200 }),
    apply: () => {},
    fallback: (sessionId: string) => fallbacks.push(sessionId),
    onSkipped: (sessionId: string, reason: any) => skipped.push({ sessionId, reason }),
    log: () => {},
  });
  assert.deepEqual(fallbacks, []);
  assert.deepEqual(skipped, [{ sessionId: 'session-a', reason: 'error' }]);
});

test('HTTP preview client 取消被新 batch 替代的旧请求', async () => {
  const applied: any[] = [];
  const fallbacks: string[] = [];
  const fetchJson = async (input: RequestInfo | URL, init?: RequestInit) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    if ((init?.signal as AbortSignal)?.aborted) throw new DOMException('aborted', 'AbortError');
    return new Response(JSON.stringify({
      ok: true,
      previews: [{ sessionId: 'ok', messages: [], preloadOnly: true }],
      missing: [],
      failures: [],
    }), { status: 200 });
  };
  const create = () => ({
    ids: ['ok'],
    authToken: 'token-a',
    fetchJson: fetchJson as any,
    apply: (message: any) => applied.push(message),
    fallback: (sessionId: string) => fallbacks.push(sessionId),
    log: () => {},
  });
  const firstPromise = requestSessionPreviewsOverHttp(create());
  const secondPromise = requestSessionPreviewsOverHttp(create());
  await Promise.all([firstPromise, secondPromise]);
  assert.equal(applied.length, 1);
  assert.deepEqual(fallbacks, []);
});

test('HTTP preview client 分帧应用大批量并记录性能开销', async () => {
  const applied: any[] = [];
  const logs: Array<{ event: string; payload: any }> = [];
  const previews = Array.from({ length: 5 }, (_, index) => ({
    sessionId: `session-${index + 1}`,
    messages: [],
    preloadOnly: true,
  }));
  const rawText = JSON.stringify({ ok: true, previews, missing: [], failures: [] });

  // 用 5 个 preview 触发一次确定的分帧让出；计时器计数能证明循环没有一口气跑完。
  const nativeSetTimeout = globalThis.setTimeout;
  let yieldTimerCount = 0;
  (globalThis as any).setTimeout = ((callback: any, ...rest: any[]) => {
    yieldTimerCount += 1;
    return nativeSetTimeout(callback, ...(rest as [number?]));
  }) as any;
  try {
    await requestSessionPreviewsOverHttp({
      ids: previews.map((preview) => preview.sessionId),
      authToken: 'token-a',
      fetchJson: async () => new Response(rawText, { status: 200 }),
      apply: (message: any) => applied.push(message),
      fallback: () => assert.fail('大批量成功响应不应降级'),
      log: (event, payload) => logs.push({ event, payload }),
    });
  } finally {
    globalThis.setTimeout = nativeSetTimeout;
  }

  assert.equal(applied.length, 5);
  assert.ok(yieldTimerCount >= 1);
  const received = logs.find((item) => item.event === 'session-previews:http-received');
  assert.ok(received);
  assert.equal(received.payload.count, 5);
  assert.equal(received.payload.appliedCount, 5);
  assert.equal(received.payload.payloadBytes, new TextEncoder().encode(rawText).length);
  assert.equal(received.payload.yieldCount, 1);
  assert.ok(received.payload.slowestPreviewSessionId.startsWith('session-'));
  assert.ok(received.payload.jsonParseMs >= 0);
  assert.ok(received.payload.applyMs >= 0);
});
