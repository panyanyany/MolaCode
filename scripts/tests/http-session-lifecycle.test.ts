import assert from 'node:assert/strict';
import test from 'node:test';
import { requestHttpSessionSnapshot, prefetchHttpSessionSnapshot, resetHttpSessionSnapshotCache } from '../../src/session/http-session-loader';

const tick = () => new Promise(resolve => setImmediate(resolve));
const snapshot = (requestId = 'request-1') => new Response(JSON.stringify({ ok: true,
  snapshot: { sessionId: 'session-a', loadRequestId: requestId, authoritative: true, messages: [] },
}), { headers: { ETag: '"fresh"' } });

/** 用真实 loader 验证两条并行链路的先后顺序，不模拟其内部状态。 */
function fixture(overrides = {}) {
  const applied: unknown[] = [];
  const fallback: unknown[] = [];
  const focus: unknown[] = [];
  const recovered: unknown[] = [];
  const logs: Array<[string, Record<string, unknown>]> = [];
  const options = { sessionId: 'session-a', loadRequestId: 'request-1', authToken: 'token',
    hasAuthoritativeContent: () => true,
    fetchJson: async () => snapshot(),
    sendFocus: (value: unknown) => { focus.push(value); },
    waitForFocusAck: async () => { await tick(); throw new Error('ack timeout'); },
    apply: (value: unknown) => { applied.push(value); },
    fallback: (value: unknown) => { fallback.push(value); },
    onFocusFailure: (value: unknown) => { recovered.push(value); },
    log: (event: string, payload: Record<string, unknown>) => { logs.push([event, payload]); },
    ...overrides,
  };
  return { options, applied, fallback, focus, recovered, logs };
}

test.afterEach(() => resetHttpSessionSnapshotCache());

for (const status of [400, 404, 503]) {
  test(`HTTP ${status} 内部收尾不能提前通知外部取消并丢失错误或恢复归属`, async () => {
    let cancellations = 0;
    const f = fixture({ fetchJson: async () => new Response(null, { status }),
      onCancelled: () => { cancellations++; } });
    requestHttpSessionSnapshot(f.options);
    for (let i = 0; i < 6; i++) await tick();
    assert.equal(cancellations, 0);
    assert.equal(f.applied.length, status === 503 ? 0 : 1);
    assert.equal(f.fallback.length, status === 503 ? 1 : 0);
  });
}

for (const status of [200, 304]) {
  test(`HTTP ${status} 先成功时，focus 仍重试三次且只恢复一次`, async () => {
    const f = fixture({ fetchJson: async () => status === 200 ? snapshot() : new Response(null, { status }) });
    requestHttpSessionSnapshot(f.options);
    for (let i = 0; i < 6; i++) await tick();
    assert.equal(f.focus.length, 3);
    assert.equal(f.recovered.length, 1);
    assert.equal(f.fallback.length, 0);
    assert.equal(f.applied.length, status === 200 ? 1 : 0);
  });
}

test('HTTP 已落地但 focus 尚未完成时，新请求取消旧 focus 恢复', async () => {
  let rejectAck: (error: Error) => void;
  const old = fixture({ waitForFocusAck: () => new Promise((_resolve, reject) => { rejectAck = reject; }) });
  requestHttpSessionSnapshot(old.options);
  await tick();
  assert.equal(old.applied.length, 1);
  const next = fixture({ loadRequestId: 'request-2', fetchJson: async () => snapshot('request-2'), waitForFocusAck: async () => {} });
  requestHttpSessionSnapshot(next.options);
  rejectAck!(new Error('old ack timeout'));
  await tick();
  assert.equal(next.applied.length, 1);
  assert.equal(old.recovered.length, 0);
  assert.equal(old.focus.length, 1);
});

for (const phase of ['apply', 'onNotChanged', 'fallback', 'onFocusFailure'] as const) {
  test(`${phase} 异常保留原始堆栈并收尾，不冒充取消或再发网络恢复`, async () => {
    const original = new Error(`broken ${phase}`);
    const failures: unknown[] = [];
    const consoleErrors: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...args) => { consoleErrors.push(args); };
    try {
      const f = fixture({
        fetchJson: async () => phase === 'fallback' ? new Response(null, { status: 503 })
          : phase === 'onNotChanged' ? new Response(null, { status: 304 }) : snapshot(),
        [phase]: () => { throw original; },
        onApplicationError: (value: unknown) => { failures.push(value); },
      });
      requestHttpSessionSnapshot(f.options);
      for (let i = 0; i < 6; i++) await tick();
      assert.equal(failures.length, 1);
      assert.equal((failures[0] as { error: Error }).error, original);
      assert.ok(consoleErrors.some(args => args.includes(original)));
      assert.equal(f.logs.filter(([event]) => event.endsWith(':cancelled')).length, 0);
      assert.equal(f.logs.filter(([event]) => event.endsWith(':application-error')).length, 1);
      assert.equal(f.fallback.length, 0);
    } finally { console.error = originalConsoleError; }
  });
}

for (const interruption of ['reset', 'foreground'] as const) {
  test(`预取读取正文期间 ${interruption}，迟到结果不能写缓存或旧 ETag`, async () => {
    let release: () => void;
    let signal: AbortSignal;
    const cached: unknown[] = [];
    prefetchHttpSessionSnapshot({ sessionId: 'session-a', authToken: 'old-token', hasAuthoritativeContent: () => true,
      fetchJson: (async (url, init) => {
        signal = init!.signal as AbortSignal;
        const requestId = new URL(String(url), 'http://fixture').searchParams.get('loadRequestId');
        return new Response(new ReadableStream({ start(controller) {
          release = () => {
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ ok: true, snapshot: {
              sessionId: 'session-a', loadRequestId: requestId, authoritative: true, messages: [],
            } })));
            controller.close();
          };
        } }), { headers: { ETag: '"stale"' } });
      }) as typeof fetch,
      applyToCache: value => { cached.push(value); },
    });
    await tick();
    if (interruption === 'reset') resetHttpSessionSnapshotCache();
    else {
      const f = fixture({ waitForFocusAck: async () => {} });
      requestHttpSessionSnapshot(f.options);
      await tick();
    }
    assert.equal(signal!.aborted, true);
    // 故意忽略 abort 的延迟响应，锁定回写前的身份检查。
    release!();
    await tick();
    assert.equal(cached.length, 0);
    const headers: HeadersInit[] = [];
    const next = fixture({ waitForFocusAck: async () => {}, fetchJson: async (_url, init) => {
      headers.push(init.headers); return snapshot();
    } });
    requestHttpSessionSnapshot(next.options);
    await tick();
    assert.equal((headers[0] as Record<string, string>)['If-None-Match'], interruption === 'reset' ? undefined : '"fresh"');
  });
}
