import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';

Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });
Object.defineProperty(globalThis, 'location', { value: { protocol: 'http:', host: 'localhost' }, configurable: true });

test('大会话当前窗口不得因超过普通 LRU 单条上限而立即变成 miss', async () => {
  const { sessionState } = await import('../../src/state');
  const cache = await import('../../src/session/cache');
  sessionState.sessionCache = new Map();
  sessionState.sessions = [{ id: 'large', agent: 'codex', updated: 'v1' }];
  sessionState.currentSessionId = 'large';
  cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'large', authoritative: true,
    updated: 'v1', messages: [{ role: 'assistant', content: 'x'.repeat(6_000_000) }],
    historyPending: true, historyBuffered: 1, historyTotal: 121 }));
  assert.equal(cache.getSessionCacheDisposition('large'), 'strong');
  assert.equal(cache.buildCachedSessionSnapshot('large').complete, false, '窗口可复用不代表全部历史已加载');
  assert.equal(cache.getSessionContentAuthority('large'), 'authoritative');
  assert.equal(cache.buildCachedSessionSnapshot('large').historyPending, true);
});

test('大会话离开后从 IndexedDB 恢复；preview 不覆盖磁盘正文与 ETag', async () => {
  const { connectionState, sessionState } = await import('../../src/state');
  const cache = await import('../../src/session/cache');
  connectionState.authToken = 'large-cache-fixture';
  sessionState.sessionCache.clear();
  sessionState.sessions = [{ id: 'a', agent: 'codex', updated: 'v1' }, { id: 'b', agent: 'codex' }];
  sessionState.currentSessionId = 'a';
  cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'a', authoritative: true, updated: 'v1',
    messages: [{ role: 'assistant', content: 'a'.repeat(6_000_000) }], historyPending: true, historyBuffered: 1, historyTotal: 121 }));
  cache.setSessionCacheValidator('a', '"v1"');
  sessionState.currentSessionId = 'b'; cache.pruneSessionCache();
  assert.equal(cache.getSessionCacheDisposition('a'), 'miss');
  cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'a', projection: 'preview', updated: 'v2',
    messages: [{ role: 'assistant', content: 'truncated' }], historyPending: true, historyBuffered: 1, historyTotal: 121 }));
  assert.equal(await cache.restoreSessionCache('a', () => true), true);
  const restored = cache.buildCachedSessionSnapshot('a');
  assert.equal(restored.messages[0].content.length, 6_000_000);
  assert.equal(restored.historyPending, true); assert.equal(restored.historyTotal, 121);
  assert.equal(cache.getSessionCacheValidator('a'), '"v1"');
  assert.equal(cache.getSessionCacheDisposition('a'), 'strong');
  // 已持有权威正文后的 preview 也不能丢失正文对应的 validator、冒领新版本。
  sessionState.currentSessionId = 'a';
  cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'a', projection: 'preview', updated: 'v2',
    messages: [{ role: 'assistant', content: 'truncated' }], historyPending: true, historyBuffered: 1, historyTotal: 121 }));
  assert.equal(cache.getSessionCacheValidator('a'), '"v1"');
  assert.equal(cache.buildCachedSessionSnapshot('a').updated, 'v1');
});

test('迟到读取、删除、登出不能重新注入旧正文；后续权威更新不带旧 ETag', async () => {
  const { connectionState, sessionState } = await import('../../src/state');
  const cache = await import('../../src/session/cache');
  connectionState.authToken = 'race-fixture'; sessionState.sessionCache.clear();
  sessionState.sessions = [{ id: 'race', agent: 'codex', updated: 'v1' }];
  sessionState.currentSessionId = 'race';
  const snapshot = () => cache.normalizeSessionSnapshot({ sessionId: 'race', authoritative: true, updated: 'v1',
    messages: [{ role: 'assistant', content: 'old body' }], historyTotal: 1, historyBuffered: 1 });
  cache.cacheSessionSnapshot(snapshot()); cache.setSessionCacheValidator('race', '"v1"');
  sessionState.sessionCache.clear();
  assert.equal(await cache.restoreSessionCache('race', () => false), false);
  const read = cache.restoreSessionCache('race', () => true);
  cache.invalidateSessionCache('race');
  assert.equal(await read, false);
  assert.equal(await cache.restoreSessionCache('race', () => true), false);
  cache.cacheSessionSnapshot(snapshot()); sessionState.sessionCache.clear();
  const logoutRead = cache.restoreSessionCache('race', () => connectionState.authToken === 'race-fixture');
  connectionState.authToken = null;
  assert.equal(await logoutRead, false); assert.equal(sessionState.sessionCache.size, 0);
  connectionState.authToken = 'race-fixture';
  assert.equal(await cache.restoreSessionCache('race', () => true), false);
  cache.cacheSessionSnapshot(snapshot()); cache.setSessionCacheValidator('race', '"v1"');
  cache.updateCachedSession('race', body => { body.messages[0].content = 'new body'; });
  assert.equal(cache.getSessionCacheValidator('race'), null);
  sessionState.sessionCache.clear();
  const sameCredentialRead = cache.restoreSessionCache('race', () => true);
  connectionState.authToken = null;
  connectionState.authToken = 'race-fixture';
  assert.equal(await sameCredentialRead, false, '同凭据重新登录也必须淘汰旧认证世代的读取');
  connectionState.authToken = null;
});

test('后台预取大会话立即离开 LRU 后仍能恢复正文和对应 validator', async () => {
  const { connectionState, sessionState } = await import('../../src/state');
  const cache = await import('../../src/session/cache');
  connectionState.authToken = 'prefetch-fixture'; sessionState.sessionCache.clear();
  sessionState.sessions = [{ id: 'background', agent: 'codex', updated: 'v1' }];
  sessionState.currentSessionId = 'other';
  cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'background', authoritative: true,
    updated: 'v1', messages: [{ role: 'assistant', content: 'x'.repeat(6_000_000) }],
    historyPending: true, historyBuffered: 1, historyTotal: 121 }), { etag: '"background-v1"' });
  assert.equal(cache.getSessionCacheDisposition('background'), 'miss');
  assert.equal(await cache.restoreSessionCache('background', () => true), true);
  assert.equal(cache.getSessionCacheValidator('background'), '"background-v1"');
  connectionState.authToken = null;
});

test('流式增量不逐 token 落盘，终态再提交新正文', async () => {
  const { connectionState, sessionState } = await import('../../src/state');
  const { readPersistedSessionCache } = await import('../../src/session/session-cache-persistence');
  const cache = await import('../../src/session/cache');
  connectionState.authToken = 'stream-fixture'; sessionState.sessionCache.clear();
  sessionState.sessions = [{ id: 'stream', agent: 'codex', updated: 'v1' }];
  sessionState.currentSessionId = 'stream';
  cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId: 'stream', authoritative: true, updated: 'v1',
    messages: [{ role: 'assistant', content: 'initial' }], historyTotal: 1, historyBuffered: 1 }));
  cache.updateCachedSession('stream', snapshot => { snapshot.isRunning = true; snapshot.messages[0].content = 'delta'; });
  assert.equal((await readPersistedSessionCache('stream'))?.snapshot.messages[0].content, 'initial');
  cache.updateCachedSession('stream', snapshot => { snapshot.isRunning = false; snapshot.messages[0].content = 'final'; });
  assert.equal((await readPersistedSessionCache('stream'))?.snapshot.messages[0].content, 'final');
  connectionState.authToken = null;
});
