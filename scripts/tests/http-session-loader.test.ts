import assert from 'node:assert/strict';
import test from 'node:test';

import {
  requestHttpSessionSnapshot,
  resetHttpSessionSnapshotCache,
  shouldUseHttpSessionSnapshot,
} from '../../src/session/http-session-loader';

type Call = { input: RequestInfo | URL; init?: RequestInit };

function createSnapshotPayload(loadRequestId = 'request-1', sessionId = 'session-a') {
  return {
    ok: true,
    snapshot: {
      sessionId,
      loadRequestId,
      authoritative: true,
      messages: [{ role: 'user', content: 'hello' }],
      historyTotal: 1,
      historyBuffered: 1,
      historyPending: false,
    },
  };
}

function createOptions(overrides: Record<string, unknown> = {}) {
  const messages: Record<string, any>[] = [];
  const fallbacks: Record<string, any>[] = [];
  const focusMessages: Record<string, any>[] = [];
  const logs: Array<[string, Record<string, unknown>]> = [];
  const base = {
    sessionId: 'session-a',
    loadRequestId: 'request-1',
    reason: 'foreground_resync',
    authToken: 'token-a',
    hasAuthoritativeContent: () => true,
    sendFocus: (message: Record<string, unknown>) => focusMessages.push(message),
    apply: (message: Record<string, unknown>) => messages.push(message),
    fallback: (message: Record<string, unknown>) => fallbacks.push(message),
    log: (event: string, payload: Record<string, unknown>) => logs.push([event, payload]),
    ...overrides,
  };
  return { base, messages, fallbacks, focusMessages, logs };
}

test('HTTP loader 优先请求快照、复用 ETag 并在 304 时保留当前视图', async () => {
  resetHttpSessionSnapshotCache();
  const calls: Call[] = [];
  const changed = new Response(JSON.stringify({
    ...createSnapshotPayload(),
    snapshot: { ...createSnapshotPayload().snapshot, historyTotal: 10, historyBuffered: 1, historyPending: true },
  }), { status: 200, headers: { ETag: 'W/"etag-1"' } });
  const fetchJson = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return calls.length === 1 ? changed : new Response(null, { status: 304 });
  };
  const first = createOptions({
    fetchJson,
    waitForFocusAck: () => Promise.resolve({ sessionId: 'session-a' }),
  });
  requestHttpSessionSnapshot(first.base as any);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(first.messages[0]?.type, 'session_info');
  assert.equal(first.focusMessages[0]?.type, 'focus_session');
  assert.equal((calls[0].init?.headers as any)['If-None-Match'], undefined);

  const notChanged: any[] = [];
  const second = createOptions({
    fetchJson,
    waitForFocusAck: () => Promise.resolve({ sessionId: 'session-a' }),
    onNotChanged: (value) => notChanged.push(value),
  });
  requestHttpSessionSnapshot(second.base as any);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((calls[1].init?.headers as any)['If-None-Match'], 'W/"etag-1"');
  assert.equal(second.messages.length, 0);
  assert.equal(notChanged[0]?.loadRequestId, 'request-1');
});

test('HTTP loader 只在瞬时错误时回退 WebSocket，确定性错误直接暴露', async () => {
  resetHttpSessionSnapshotCache();
  const serverError = createOptions({
    fetchJson: async () => new Response(null, { status: 503 }),
    waitForFocusAck: () => Promise.resolve(),
  });
  requestHttpSessionSnapshot(serverError.base as any);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(serverError.fallbacks[0]?.type, 'load_session');

  const notFound = createOptions({
    fetchJson: async () => new Response(null, { status: 404 }),
    waitForFocusAck: () => Promise.resolve(),
  });
  requestHttpSessionSnapshot(notFound.base as any);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(notFound.fallbacks.length, 0);
  assert.equal(notFound.messages[0]?.type, 'error');
});

test('HTTP loader 取消被新请求替代的旧请求', async () => {
  resetHttpSessionSnapshotCache();
  const calls: Call[] = [];
  const fetchJson = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    await new Promise((resolve) => setTimeout(resolve, calls.length === 1 ? 30 : 0));
    if ((init?.signal as AbortSignal)?.aborted) throw new DOMException('aborted', 'AbortError');
    return new Response(JSON.stringify({
      ...createSnapshotPayload(),
      snapshot: { ...createSnapshotPayload().snapshot, messages: [], historyTotal: 0, historyBuffered: 0, historyPending: false },
    }), { status: 200 });
  };
  const first = createOptions({ fetchJson, waitForFocusAck: () => Promise.resolve() });
  const second = createOptions({ fetchJson, waitForFocusAck: () => Promise.resolve() });
  requestHttpSessionSnapshot(first.base as any);
  requestHttpSessionSnapshot(second.base as any);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(first.messages.length + first.fallbacks.length, 0);
  assert.equal(second.messages.length, 1);
});

test('HTTP loader 请求超时必须回退一次，不能把超时当作主动取消', async () => {
  resetHttpSessionSnapshotCache();
  const options = createOptions({
    timeoutMs: 10,
    waitForFocusAck: () => Promise.resolve(),
    // 原生 fetch 使用 signal.reason 拒绝；不能仅按 AbortError 名称识别超时。
    fetchJson: (_input: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    }),
  });
  requestHttpSessionSnapshot(options.base as any);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(options.fallbacks.length, 1);
  assert.equal(options.fallbacks[0].type, 'load_session');
  assert.equal(options.logs.find(([event]) => event === 'http-session-snapshot:fallback-ws')?.[1].reason, 'timeout');
  assert.ok(!options.logs.some(([event]) => event === 'http-session-snapshot:cancelled'));
  const timeout = options.logs.find(([event]) => event === 'http-session-snapshot:timeout')?.[1];
  assert.equal(timeout?.phase, 'waiting_headers');
  assert.equal(timeout?.headersWaitMs, null);
  assert.equal(timeout?.decodedBodyBytes, 0);
});

test('HTTP loader 已收到响应头但正文下载超时也必须恢复，不能误报协议错误', async () => {
  resetHttpSessionSnapshotCache();
  const options = createOptions({
    timeoutMs: 10,
    waitForFocusAck: () => Promise.resolve(),
    fetchJson: async (_input: unknown, init: RequestInit) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":true,"snapshot":'));
        init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true });
      },
    }), { status: 200 }),
  });
  requestHttpSessionSnapshot(options.base as any);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(options.fallbacks.length, 1);
  assert.equal(options.messages.length, 0);
  assert.equal(options.logs.find(([event]) => event === 'http-session-snapshot:fallback-ws')?.[1].reason, 'timeout');
  const timeout = options.logs.find(([event]) => event === 'http-session-snapshot:timeout')?.[1];
  assert.equal(timeout?.phase, 'reading_body');
  assert.equal(timeout?.status, 200);
  assert.equal(timeout?.bodyComplete, false);
  assert.equal(timeout?.decodedBodyBytes, new TextEncoder().encode('{"ok":true,"snapshot":').byteLength);
  assert.equal(options.logs.filter(([event]) => event === 'http-session-snapshot:response-headers').length, 1);
});

for (const failure of ['network', 'json'] as const) {
  test(`HTTP loader 区分正文传输失败与非法 JSON：${failure}`, async () => {
    resetHttpSessionSnapshotCache();
    const options = createOptions({
      fetchJson: async () => failure === 'json' ? new Response('{invalid') : new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('connection reset while reading body')); },
      })),
    });
    requestHttpSessionSnapshot(options.base as any);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(options.fallbacks.length, failure === 'network' ? 1 : 0);
    assert.equal(options.messages[0]?.type, failure === 'json' ? 'error' : undefined);
  });
}

test('HTTP loader 旧正文迟到的错误不能清理新请求或覆盖视图', async () => {
  resetHttpSessionSnapshotCache();
  let failOldBody: (error: Error) => void;
  let finishNewRequest: (response: Response) => void;
  const first = createOptions({ fetchJson: async () => new Response(new ReadableStream({
    start(controller) { failOldBody = error => controller.error(error); },
  })) });
  const second = createOptions({ fetchJson: () => new Promise(resolve => { finishNewRequest = resolve; }) });
  requestHttpSessionSnapshot(first.base as any);
  await new Promise(resolve => setTimeout(resolve, 0));
  requestHttpSessionSnapshot(second.base as any);
  failOldBody(new SyntaxError('late body error'));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(first.messages.length + first.fallbacks.length, 0);
  finishNewRequest(new Response(JSON.stringify(createSnapshotPayload())));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(second.messages[0]?.type, 'session_info');
});

test('未认证或后台路径直接使用旧链路', () => {
  assert.equal(shouldUseHttpSessionSnapshot({ authToken: null }), false);
  assert.equal(shouldUseHttpSessionSnapshot({ authToken: 'token', reason: 'background_refresh' }), false);
  assert.equal(shouldUseHttpSessionSnapshot({ authToken: 'token', reason: 'foreground_resync' }), true);
});

test('HTTP loader 401 触发登录态清理而不 fallback', async () => {
  resetHttpSessionSnapshotCache();
  const options = createOptions({
    fetchJson: async () => new Response(null, { status: 401 }),
    waitForFocusAck: () => Promise.resolve(),
  });
  requestHttpSessionSnapshot(options.base as any);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(options.fallbacks.length, 0);
  assert.equal(options.messages[0]?.type, 'force_logout');
});

test('HTTP loader 校验 snapshot 会话与请求 ID', async () => {
  resetHttpSessionSnapshotCache();
  for (const payload of [
    createSnapshotPayload('wrong-request'),
    createSnapshotPayload('request-1', 'wrong-session'),
  ]) {
    const options = createOptions({
      fetchJson: async () => new Response(JSON.stringify(payload), { status: 200 }),
      waitForFocusAck: () => Promise.resolve(),
    });
    requestHttpSessionSnapshot(options.base as any);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(options.messages[0]?.type, 'error');
    assert.equal(options.fallbacks.length, 0);
  }
});

test('HTTP loader schema 错误不触发 WebSocket fallback', async () => {
  resetHttpSessionSnapshotCache();
  const options = createOptions({
    fetchJson: async () => new Response('{"ok":true,"snapshot":{}}', { status: 200 }),
    waitForFocusAck: () => Promise.resolve(),
  });
  requestHttpSessionSnapshot(options.base as any);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(options.fallbacks.length, 0);
  assert.equal(options.messages[0]?.type, 'error');
});

// 回归：持有截断预览（lossy）时不得发 If-None-Match，否则 304 会让截断内容永远无法自愈。
test('HTTP loader 仅在持有权威内容时才发送 If-None-Match', async () => {
  resetHttpSessionSnapshotCache();
  const calls: Call[] = [];
  const fetchJson = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return new Response(JSON.stringify(createSnapshotPayload()), {
      status: 200,
      headers: { ETag: 'W/"etag-1"' },
    });
  };

  // 第一次：建立 ETag 缓存。
  const prime = createOptions({ fetchJson, waitForFocusAck: () => Promise.resolve() });
  requestHttpSessionSnapshot(prime.base as any);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((calls[0].init?.headers as any)['If-None-Match'], undefined);

  // 手里只有 lossy 预览：必须放弃条件请求，强制拿全量。
  const lossy = createOptions({
    fetchJson,
    waitForFocusAck: () => Promise.resolve(),
    hasAuthoritativeContent: () => false,
  });
  requestHttpSessionSnapshot(lossy.base as any);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((calls[1].init?.headers as any)['If-None-Match'], undefined);

  // 重新持有权威内容：恢复条件请求。
  const authoritative = createOptions({
    fetchJson,
    waitForFocusAck: () => Promise.resolve(),
    hasAuthoritativeContent: () => true,
  });
  requestHttpSessionSnapshot(authoritative.base as any);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((calls[2].init?.headers as any)['If-None-Match'], 'W/"etag-1"');
});

for (const updated of ['v1', 'v2']) {
  test(`HTTP网络失败后轻量确认 ${updated} 决定是否下载WS正文`, async () => {
    resetHttpSessionSnapshotCache();
    let unchanged = 0;
    let complete!: () => void;
    const settled = new Promise<void>(resolve => { complete = resolve; });
    try {
      const options = createOptions({ cachedVersion: { updated: 'v1', eventSequence: 1 },
        isCurrent: () => true, canReuseCachedVersion: () => true,
        fetchJson: async () => { throw new TypeError('Failed to fetch'); },
        waitForFocusAck: async () => ({ updated, eventSequence: 1, isRunning: false }),
        onNotChanged: () => { unchanged++; complete(); },
      });
      const fallback = options.base.fallback;
      options.base.fallback = message => { const result = fallback(message); complete(); return result; };
      requestHttpSessionSnapshot(options.base as any);
      await settled;
      assert.equal(unchanged, updated === 'v1' ? 1 : 0);
      assert.equal(options.fallbacks.length, updated === 'v1' ? 0 : 1);
    } finally { resetHttpSessionSnapshotCache(); }
  });
}
