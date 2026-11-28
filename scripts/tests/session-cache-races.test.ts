import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';

Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });
Object.defineProperty(globalThis, 'location', { value: { protocol: 'http:', host: 'localhost' }, configurable: true });

/** 保留真实请求生命周期、缓存和 IDB；仅暂停传输，刻意模拟忽略 abort 的迟到响应。 */
async function fixture(run: (input: Awaited<ReturnType<typeof createFixture>>) => Promise<void>) {
  const input = await createFixture();
  try { await run(input); }
  finally { input.http.resetHttpSessionSnapshotCache(); input.connectionState.authToken = null; }
}

async function createFixture() {
  const { sessionState, connectionState } = await import('../../src/state');
  const cache = await import('../../src/session/cache');
  const persistence = await import('../../src/session/session-cache-persistence');
  const http = await import('../../src/session/http-session-loader');
  http.resetHttpSessionSnapshotCache();
  connectionState.authToken = `cache-race-${crypto.randomUUID()}`;
  sessionState.sessionCache.clear(); sessionState.currentSessionId = 'race';
  sessionState.sessions = [{ id: 'race', agent: 'codex', updated: 'v2' }];
  const put = (version: string, projection?: string) => cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({
    sessionId: 'race', agent: 'codex', authoritative: !projection, projection, updated: version,
    messages: [{ role: 'assistant', content: projection ? 'cut' : `body-${version}` }],
  }), { etag: `"${version}"` });
  return { sessionState, connectionState, cache, persistence, http, put };
}

function delayedResponse() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let signal: AbortSignal | undefined;
  const fetchJson: typeof fetch = async (url, init) => {
    signal = init?.signal ?? undefined;
    await pending;
    const loadRequestId = new URL(String(url), 'http://localhost').searchParams.get('loadRequestId');
    return new Response(JSON.stringify({ ok: true, snapshot: { sessionId: 'race', agent: 'codex',
      loadRequestId, authoritative: true, updated: 'v1', messages: [{ role: 'assistant', content: 'old body' }] } }),
    { status: 200, headers: { ETag: '"v1"' } });
  };
  return { release, fetchJson, aborted: () => signal?.aborted };
}

for (const kind of ['prefetch', 'foreground'] as const) {
  for (const action of ['credentials', 'rotation', 'delete', 'reconcile'] as const) {
    test(`${kind} 迟到响应在 ${action} 后不能回写或切换视图`, async () => fixture(async input => {
      const { cache, sessionState, connectionState, persistence, http, put } = input;
      const response = delayedResponse();
      let applied = 0;
      let cancelled = 0;
      const apply = (snapshot: Record<string, unknown>, etag?: string | null) => {
        applied++;
        cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot(snapshot, { preferIncomingMessages: true }), { etag });
      };
      const common = { sessionId: 'race', authToken: connectionState.authToken, fetchJson: response.fetchJson,
        hasAuthoritativeContent: () => cache.getSessionContentAuthority('race') === 'authoritative' };
      if (kind === 'prefetch') http.prefetchHttpSessionSnapshot({ ...common, applyToCache: apply });
      else http.requestHttpSessionSnapshot({ ...common, loadRequestId: 'test-load', sendFocus() {},
        apply, fallback() { throw new Error('失效请求不得重试'); }, onNotChanged() { applied++; },
        onCancelled() { cancelled++; } });
      if (action === 'credentials' || action === 'rotation') {
        // 密码轮换不经过 auth_result；同 token 退出再登录也必须取消旧请求。
        const token = connectionState.authToken;
        if (action === 'credentials') connectionState.authToken = null;
        connectionState.authToken = action === 'rotation' ? `${token}-new` : token;
        put('v2');
      } else if (action === 'delete') cache.invalidateSessionCache('race');
      else { sessionState.sessions = []; cache.reconcileSessionCacheWithSessions(); }
      response.release();
      for (let round = 0; round < 4; round++) await new Promise(resolve => setImmediate(resolve));
      assert.equal(applied, 0);
      assert.equal(response.aborted(), true);
      if (kind === 'foreground') assert.equal(cancelled, 1, '取消请求必须通知所属加载 UI 收尾');
      const disk = await persistence.readPersistedSessionCache('race');
      if (action === 'credentials' || action === 'rotation') assert.equal(disk?.version, 'v2');
      else { assert.equal(sessionState.sessionCache.has('race'), false); assert.equal(disk, undefined); }
    }));
  }
}

test('磁盘恢复期间的 preview 不能否决权威正文，更新的网络正文仍优先', async () => fixture(async input => {
  const { cache, sessionState, persistence, put } = input;
  for (const projection of ['preview', undefined]) {
    put('v1'); await persistence.readPersistedSessionCache('race'); sessionState.sessionCache.clear();
    const read = cache.restoreSessionCache('race', () => true);
    put('v2', projection);
    assert.equal(await read, true);
    assert.equal(cache.getSessionContentAuthority('race'), 'authoritative');
    assert.equal(cache.buildCachedSessionSnapshot('race').updated, projection ? 'v1' : 'v2');
    assert.equal(cache.getSessionCacheValidator('race'), projection ? '"v1"' : '"v2"');
  }
}));

test('真实 session_cleared 通知清除两级缓存和迟到请求，只结束所属会话的加载', async () => fixture(async input => {
  const descriptors = new Map(['document', 'window'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const queue = await import('../../src/session/history-task-queue');
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { readyState: 'loading', addEventListener() {} } });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {} } });
    const { setupMessageHandlers, handleServerMessage } = await import('../../src/ws/handlers');
    const { sessionState, persistence, http, put, connectionState } = input;
    put('v2');
    assert.ok(await persistence.readPersistedSessionCache('race'));
    const old = queue.startHistoryTask('race', { pending: true, total: 20, buffered: 3 });
    const other = queue.startHistoryTask('other', { pending: true, total: 10, buffered: 3 });
    const response = delayedResponse(); let applied = 0; const closed: string[] = [];
    http.prefetchHttpSessionSnapshot({ sessionId: 'race', authToken: connectionState.authToken,
      fetchJson: response.fetchJson, applyToCache() { applied++; } });
    Object.assign(sessionState, { currentSessionId: 'race', currentHistoryRequestSeq: old.requestSeq,
      currentHistoryLoading: true, activeSessionLoad: { sessionId: 'other' } });
    setupMessageHandlers({ sessionState, clearSessionLoading(id: string) { closed.push(id); } } as any);
    handleServerMessage({ type: 'session_cleared', sessionId: 'race' });
    response.release();
    for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(applied, 0); assert.equal(response.aborted(), true);
    assert.equal(sessionState.sessionCache.has('race'), false);
    assert.equal(await persistence.readPersistedSessionCache('race'), undefined);
    assert.equal(sessionState.currentHistoryRequestSeq, 0); assert.equal(sessionState.currentHistoryLoading, false);
    assert.equal(queue.acceptsHistoryResponse('race', old.requestSeq), false);
    assert.equal(queue.acceptsHistoryResponse('other', other.requestSeq), true);
    assert.deepEqual(closed, []);
    sessionState.activeSessionLoad = { sessionId: 'race' } as any;
    handleServerMessage({ type: 'session_cleared', sessionId: 'race' });
    assert.deepEqual(closed, ['race']);
    const fresh = queue.startHistoryTask('race', { pending: true, total: 1, buffered: 0 });
    assert.ok(fresh.requestSeq! > old.requestSeq!);
  } finally {
    queue.clearHistoryTasks(); sessionStateReset();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
  }
  function sessionStateReset() { input.sessionState.activeSessionLoad = null; }
}));
