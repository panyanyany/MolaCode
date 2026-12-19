import assert from 'node:assert/strict';
import test from 'node:test';

function installBrowserMocks(): void {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, String(value)),
      removeItem: (key: string) => storage.delete(key),
      clear: () => storage.clear(),
    },
  });
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { protocol: 'http:', host: 'localhost:8001' },
  });
}

// 回归：2026-10-06 会话 4570a125（仅 2 条消息 ≤ 预览窗口 3 条）。
// 空缓存时侧边栏 preview 会把截断正文写进缓存；随后带旧 ETag 重开命中 304，
// 客户端信任截断缓存而不再拉全量，导致「一开始完整、过段时间再点开变成截断」。
test('空缓存写入 preview 时内容权威标记为 lossy，且缓存不会因此被判 strong', async () => {
  installBrowserMocks();
  const { normalizeSessionSnapshot, cacheSessionSnapshot, getSessionCacheDisposition, getSessionContentAuthority } =
    await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');

  sessionState.sessions = [{
    id: 'session-preview-authority',
    title: 't',
    agent: 'opencode',
    updated: '2026-10-05T15:31:00.000Z',
    hasUnread: false,
    isRunning: false,
  }] as any;
  sessionState.sessionCache = new Map();

  // 服务端侧边栏预览：正文截断到 800（+省略号）、segments 只留尾部 20 条。
  const preview = normalizeSessionSnapshot({
    sessionId: 'session-preview-authority',
    agent: 'opencode',
    preloadOnly: true,
    projection: 'preview',
    messages: [
      { role: 'user', content: '问题', clientMessageId: 'u1' },
      {
        role: 'assistant',
        content: `${'A'.repeat(800)}…`,
        segments: Array.from({ length: 20 }, (_, i) => ({ type: 'text', text: `seg-${i}` })),
        timestamp: '2026-10-05T15:31:00.000Z',
      },
    ],
    historyBuffered: 2,
    historyTotal: 2,
    historyPending: false,
    updated: '2026-10-05T15:31:00.000Z',
  });
  cacheSessionSnapshot(preview);

  const cached = sessionState.sessionCache.get('session-preview-authority')!.snapshot as any;
  assert.equal(cached.messages[1].content.length, 801, 'preview 正文本身就是截断的，缓存如实保存 lossy 内容');
  assert.equal(cached.complete, false);
  // 关键不变量：内容权威固化在缓存条目上；lossy 条目绝不能被当成权威内容。
  assert.equal(getSessionContentAuthority('session-preview-authority'), 'lossy');
  assert.equal(getSessionCacheDisposition('session-preview-authority'), 'weak');
});

test('权威快照写入后内容权威为 authoritative 且可判 strong', async () => {
  installBrowserMocks();
  const { normalizeSessionSnapshot, cacheSessionSnapshot, getSessionCacheDisposition, getSessionContentAuthority } =
    await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');

  sessionState.sessions = [{
    id: 'session-authoritative',
    title: 't',
    agent: 'opencode',
    updated: '2026-10-05T15:31:00.000Z',
    hasUnread: false,
    isRunning: false,
  }] as any;
  sessionState.sessionCache = new Map();

  const authoritative = normalizeSessionSnapshot({
    sessionId: 'session-authoritative',
    agent: 'opencode',
    authoritative: true,
    replaceMessages: true,
    messages: [{ role: 'user', content: '问题', clientMessageId: 'u1' }],
    historyBuffered: 1,
    historyTotal: 1,
    historyPending: false,
    updated: '2026-10-05T15:31:00.000Z',
  });
  cacheSessionSnapshot(authoritative);

  assert.equal(getSessionContentAuthority('session-authoritative'), 'authoritative');
  assert.equal(getSessionCacheDisposition('session-authoritative'), 'strong');
});

test('已有权威正文时，随后的 preview 不降级内容权威', async () => {
  installBrowserMocks();
  const { normalizeSessionSnapshot, cacheSessionSnapshot, getSessionContentAuthority, getSessionCacheAssessment } =
    await import('../../src/session/cache');
  const { sessionState } = await import('../../src/state');

  sessionState.sessions = [{
    id: 'session-preserve',
    title: 't',
    agent: 'opencode',
    updated: '2026-10-05T15:31:00.000Z',
    hasUnread: false,
    isRunning: false,
  }] as any;
  sessionState.sessionCache = new Map();

  const full = normalizeSessionSnapshot({
    sessionId: 'session-preserve',
    agent: 'opencode',
    authoritative: true,
    replaceMessages: true,
    messages: [{ role: 'user', content: '问题', clientMessageId: 'u1' }, { role: 'assistant', content: 'B'.repeat(820) }],
    historyBuffered: 2,
    historyTotal: 2,
    historyPending: false,
    updated: '2026-10-05T15:31:00.000Z',
  });
  cacheSessionSnapshot(full);

  const preview = normalizeSessionSnapshot({
    sessionId: 'session-preserve',
    agent: 'opencode',
    preloadOnly: true,
    projection: 'preview',
    messages: [{ role: 'user', content: '问题', clientMessageId: 'u1' }, { role: 'assistant', content: `${'B'.repeat(800)}…` }],
    historyBuffered: 2,
    historyTotal: 2,
    historyPending: false,
    updated: '2026-10-05T15:31:00.000Z',
  });
  cacheSessionSnapshot(preview);

  const cached = sessionState.sessionCache.get('session-preserve')!.snapshot as any;
  assert.equal(cached.messages[1].content.length, 820, 'preview 不能覆盖已缓存的权威正文');
  assert.equal(getSessionContentAuthority('session-preserve'), 'authoritative');
  assert.equal(getSessionCacheAssessment('session-preserve').windowReady, true, '保留正文时也保留最新窗口资格');
});

test('预览提前合并后写缓存仍保留原正文 ETag，换正文后清除旧 ETag', async () => {
  installBrowserMocks();
  const { normalizeSessionSnapshot, cacheSessionSnapshot, getSessionCacheValidator } = await import('../../src/session/cache');
  const { mergeSnapshotMetadataPreservingMessagesWithResult } = await import('../../src/ws/handlers');
  const { getSnapshotBodyPreservationReason } = await import('../../src/session/history-window-policy');
  const { sessionState } = await import('../../src/state');
  const sessionId = 'preview-preserved-etag';
  sessionState.sessions = [{ id: sessionId, title: 't', agent: 'opencode', updated: 'body-v1', hasUnread: false, isRunning: false }] as any;
  sessionState.sessionCache = new Map();

  const full = normalizeSessionSnapshot({
    sessionId, agent: 'opencode', authoritative: true, replaceMessages: true,
    messages: [
      { role: 'user', content: '问题', clientMessageId: 'u1' },
      { role: 'assistant', content: '完整正文'.repeat(100), messageId: 'a1' },
    ],
    historyBuffered: 2, historyTotal: 2, historyPending: false, updated: 'body-v1', eventSequence: 5,
  });
  cacheSessionSnapshot(full, { etag: '"body-v1"' });

  const rawPreview = {
    sessionId, agent: 'opencode', preloadOnly: true, projection: 'preview',
    messages: [{ role: 'assistant', content: '另一条截断预览', messageId: 'preview-only' }],
    historyBuffered: 1, historyTotal: 3, historyPending: true, updated: 'body-v1', eventSequence: 5,
  };
  // 真实预加载先 normalize；无法对齐时它已提前保留旧正文并还原投影。
  const rawPreservationReason = getSnapshotBodyPreservationReason(full, rawPreview);
  assert.equal(rawPreservationReason, 'lossy_preview');
  const normalizedPreview = normalizeSessionSnapshot(rawPreview);
  assert.deepEqual(normalizedPreview.messages, full.messages);
  assert.equal(normalizedPreview.projection, null);
  const merged = mergeSnapshotMetadataPreservingMessagesWithResult(normalizedPreview, rawPreservationReason);
  assert.equal(merged.bodyPreservationReason, 'lossy_preview');
  cacheSessionSnapshot(merged.snapshot, { bodyPreservationReason: merged.bodyPreservationReason });
  assert.equal(getSessionCacheValidator(sessionId), '"body-v1"');

  const replacement = normalizeSessionSnapshot({
    sessionId, agent: 'opencode', authoritative: true, replaceMessages: true,
    messages: [{ role: 'assistant', content: '真实的新正文', messageId: 'a2' }],
    historyBuffered: 1, historyTotal: 1, historyPending: false, updated: 'body-v2', eventSequence: 6,
  }, { preferIncomingMessages: true });
  cacheSessionSnapshot(replacement);
  assert.equal(getSessionCacheValidator(sessionId), null, 'ETag 不得跨到实际替换后的正文');
});
