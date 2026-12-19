import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const nextFrame = () => new Promise<void>(resolve => setTimeout(resolve, 0));

async function waitFor(condition: () => boolean, message: string) {
  for (let attempt = 0; attempt < 40 && !condition(); attempt++) await new Promise<void>(resolve => setTimeout(resolve, 0));
  assert.ok(condition(), message);
}

/** 写入后清空内存缓存，确保后续打开走真实 IndexedDB 恢复路径。 */
async function seedDiskWindow(app: Awaited<ReturnType<typeof createFrontendTrafficHarness>>, sessionId: string) {
  const cache = await import('../../src/session/cache');
  const persistence = await import('../../src/session/session-cache-persistence');
  const messages = Array.from({ length: 26 }, (_, index) => ({ role: 'assistant', timestamp: `m-${index}`, content: `body-${index}` }));
  cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({ sessionId, agent: 'codex', authoritative: true,
    complete: false, historyPending: true, historyTotal: 118, historyBuffered: 26, updated: 'v1',
    eventSequence: 9, notificationVersion: 4, readVersion: 3, hasUnread: true, messages }));
  assert.ok(await persistence.readPersistedSessionCache(sessionId));
  app.sessionState.sessionCache.clear();
}

/** 收集真正发给 unread-state 的阅读候选事件。 */
function capturePresentations() {
  const presentations: any[] = [];
  const document = globalThis.document as unknown as { dispatchEvent(event: any): void };
  const dispatchEvent = document.dispatchEvent.bind(document);
  document.dispatchEvent = (event: any) => {
    if (event.type === 'webcoding-session-notification-presented') presentations.push(event.detail);
    dispatchEvent(event);
  };
  return presentations;
}

test('磁盘恢复同版权威 26 条窗口经严格 focus 确认后原样展示', async () => {
  const app = await createFrontendTrafficHarness();
  const frames: any[] = [];
  const presentations = capturePresentations();
  let downloads = 0;
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    app.sessionState.sessions = [{ id: 'disk-window', agent: 'codex', updated: 'v1', notificationVersion: 4,
      readVersion: 3, hasUnread: true } as any];
    await seedDiskWindow(app, 'disk-window');
    globalThis.fetch = async () => { downloads++; throw new Error('同版 focus 不应下载正文'); };
    app.setPeer(frame => {
      frames.push(frame);
      if (frame.type === 'focus_session') {
        assert.equal(presentations.length, 0, 'focus 回执前不得发布磁盘正文阅读候选');
        app.inbound({ type: 'session_focused', sessionId: frame.sessionId, loadRequestId: frame.loadRequestId,
          updated: 'v1', eventSequence: 9, notificationVersion: 4, isRunning: false });
      }
    });
    app.manager.openSession('disk-window');
    await waitFor(() => app.rendered.length === 26, 'IndexedDB 窗口应恢复并绘制');
    await waitFor(() => presentations.length === 1, '严格确认后的阅读候选应跨过 RAF 发布');
    assert.equal(app.rendered.length, 26);
    assert.equal(app.rendered[0].content, 'body-0');
    assert.equal(app.sessionState.currentHistoryPending, true);
    assert.equal(app.sessionState.currentHistoryTotal, 118);
    assert.equal(app.sessionState.currentHistoryBuffered, 26);
    assert.equal(downloads, 0);
    assert.equal(frames.filter(frame => frame.type === 'focus_session').length, 1);
    assert.equal(presentations.length, 1, '确认成功后发布一次阅读候选');
    assert.equal(app.sessionState.activeSessionLoad, null);
  } finally { await app.dispose(); }
});

test('重选磁盘窗口期间不提前发布候选，A→B→A 必须等 A 的严格确认', async () => {
  const app = await createFrontendTrafficHarness();
  const presentations = capturePresentations();
  const focuses: any[] = [];
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    app.sessionState.sessions = ['disk-a', 'disk-b'].map(id => ({ id, agent: 'codex', updated: 'v1',
      notificationVersion: 4, readVersion: 3, hasUnread: true } as any));
    await seedDiskWindow(app, 'disk-a');
    await seedDiskWindow(app, 'disk-b');
    app.setPeer(frame => { if (frame.type === 'focus_session') focuses.push(frame); });

    app.manager.openSession('disk-a');
    await waitFor(() => app.rendered.length === 26 && focuses.some(frame => frame.sessionId === 'disk-a'), 'A 应恢复磁盘窗口并发出 focus');
    await nextFrame();
    assert.equal(presentations.length, 0, '磁盘正文尚未严格确认');
    app.manager.openSession('disk-b');
    await waitFor(() => app.rendered[0]?.content === 'body-0' && focuses.some(frame => frame.sessionId === 'disk-b'),
      'B 也必须真实恢复磁盘窗口并发出 focus 后再切回 A');
    await nextFrame();
    assert.equal(presentations.length, 0, '离开 A 不能把未确认窗口变成已确认');
    app.manager.openSession('disk-a');
    await waitFor(() => focuses.filter(frame => frame.sessionId === 'disk-a').length >= 2,
      '返回 A 后必须观察到新的 focus 请求');
    await nextFrame();
    assert.equal(presentations.length, 0, 'A→B→A 的新 focus 回执前不得发布候选');

    const aFocuses = focuses.filter(frame => frame.sessionId === 'disk-a');
    assert.ok(aFocuses.length >= 2, '返回 A 应重新绑定 focus');
    const latestA = aFocuses.at(-1);
    app.inbound({ type: 'session_focused', sessionId: 'disk-a', loadRequestId: latestA.loadRequestId,
      updated: 'v1', eventSequence: 9, notificationVersion: 4, isRunning: false });
    await waitFor(() => presentations.length === 1, '最新 A 请求严格确认后候选跨过 RAF 发布');
  } finally { await app.dispose(); }
});

for (const missing of ['notificationVersion', 'eventSequence'] as const) {
  test(`磁盘窗口 HTTP 失败后 focus 缺少 ${missing} 必须继续请求 WS 权威正文`, async () => {
    const app = await createFrontendTrafficHarness();
    const presentations = capturePresentations();
    const sent: any[] = [];
    let downloads = 0;
    try {
      app.connectionState.pendingInitialSessionLoad = false;
      const sessionId = `missing-${missing}`;
      app.sessionState.sessions = [{ id: sessionId, agent: 'codex', updated: 'v1', notificationVersion: 4,
        readVersion: 3, hasUnread: true } as any];
      await seedDiskWindow(app, sessionId);
      globalThis.fetch = async () => { downloads++; throw new TypeError('Failed to fetch'); };
      app.setPeer(frame => {
        sent.push(frame);
        if (frame.type === 'focus_session') {
          const reply: any = { type: 'session_focused', sessionId: frame.sessionId, loadRequestId: frame.loadRequestId,
            updated: 'v1', eventSequence: 9, notificationVersion: 4, isRunning: false };
          delete reply[missing];
          app.inbound(reply);
        }
      });
      app.manager.openSession(sessionId);
      await waitFor(() => app.rendered.length === 26 && sent.some(frame => frame.type === 'focus_session'),
        '普通导航应先展示 IndexedDB 窗口并发出 focus');
      // 两次 focus 都缺少同一个身份字段：首次触发 HTTP，HTTP 失败后的复用和重发仍须严格。
      await waitFor(() => sent.some(frame => frame.type === 'load_session'),
        'HTTP 失败并再次缺证后必须退回 WS 权威正文');
      await nextFrame();
      assert.equal(downloads, 1);
      assert.equal(sent.filter(frame => frame.type === 'focus_session').length,
        missing === 'notificationVersion' ? 2 : 3, 'HTTP 故障后应沿严格证据规则重试 focus');
      assert.equal(presentations.length, 0, 'HTTP 故障和缺证 focus 都不能确认磁盘窗口');
      assert.equal(sent.some(frame => frame.type === 'session_event_ack'), false, '缺证据时不得确认事件基线');

      const load = sent.find(frame => frame.type === 'load_session');
      app.inbound({ ...load, type: 'session_info', authoritative: true, agent: 'codex', updated: 'v2',
        eventSequence: 10, notificationVersion: 5, readVersion: 3, hasUnread: true, isRunning: false,
        messages: [{ role: 'assistant', content: 'WS 权威正文' }] });
      await waitFor(() => app.rendered[0]?.content === 'WS 权威正文', 'WS 权威正文应应用');
      await waitFor(() => presentations.length === 1, '权威正文接管后候选应跨过 RAF 发布');
      assert.equal(app.rendered[0]?.content, 'WS 权威正文');
      assert.equal(app.sessionState.activeSessionLoad, null);
      assert.equal(presentations.length, 1, '权威正文接管后候选最多发布一次');
    } finally { await app.dispose(); }
  });
}

test('重连接管待确认磁盘窗口后，严格确认补发且只补发一次阅读候选', async () => {
  const app = await createFrontendTrafficHarness();
  const presentations = capturePresentations();
  const focuses: any[] = [];
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    app.sessionState.sessions = [{ id: 'disk-reconnect', agent: 'codex', updated: 'v1', notificationVersion: 4,
      readVersion: 3, hasUnread: true } as any];
    await seedDiskWindow(app, 'disk-reconnect');
    app.setPeer(frame => { if (frame.type === 'focus_session') focuses.push(frame); });
    app.manager.openSession('disk-reconnect');
    await waitFor(() => app.rendered.length === 26 && focuses.length > 0, '先真实恢复磁盘窗口并发出首次 focus');
    await nextFrame();
    assert.equal(presentations.length, 0);

    app.manager.openSession('disk-reconnect', { forceSync: true, blocking: false,
      context: { reason: 'reconnect_resync' } });
    await flush();
    assert.equal(presentations.length, 0, '恢复请求自己的严格回执前不能发布');
    const latest = focuses.at(-1);
    app.inbound({ type: 'session_focused', sessionId: latest.sessionId, loadRequestId: latest.loadRequestId,
      updated: 'v1', eventSequence: 9, notificationVersion: 4, isRunning: false });
    await waitFor(() => presentations.length === 1, '重连确认应跨过 RAF 补发候选');
    assert.equal(app.rendered.length, 26, '重连确认保留磁盘窗口正文');
  } finally { await app.dispose(); }
});

test('前台恢复缺少严格 focus 证据时加载 WS 权威正文，不确认磁盘候选', async () => {
  const app = await createFrontendTrafficHarness();
  const presentations = capturePresentations();
  const sent: any[] = [];
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    app.sessionState.sessions = [{ id: 'disk-foreground', agent: 'codex', updated: 'v1', notificationVersion: 4,
      readVersion: 3, hasUnread: true } as any];
    await seedDiskWindow(app, 'disk-foreground');
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    app.setPeer(frame => {
      sent.push(frame);
      if (frame.type === 'focus_session' && sent.filter(item => item.type === 'focus_session').length >= 2) {
        app.inbound({ type: 'session_focused', sessionId: frame.sessionId, loadRequestId: frame.loadRequestId,
          updated: 'v1', eventSequence: 9, isRunning: false });
      }
    });
    app.manager.openSession('disk-foreground');
    await waitFor(() => app.rendered.length === 26 && sent.some(frame => frame.type === 'focus_session'),
      '前台恢复前先呈现磁盘正文并发出首次 focus');
    await nextFrame();
    app.manager.openSession('disk-foreground', { forceSync: true, blocking: false,
      context: { reason: 'foreground_resync' } });
    await waitFor(() => sent.filter(frame => frame.type === 'focus_session').length >= 2,
      '前台恢复请求应独立发起新的 focus');
    await waitFor(() => sent.some(frame => frame.type === 'load_session'), '前台恢复缺少通知版本时继续取 WS 正文');
    await nextFrame();
    assert.equal(presentations.length, 0);
  } finally { await app.dispose(); }
});

test('HTTP 失败前列表推进版本后，旧 focus 回执不能复用磁盘窗口', async () => {
  const app = await createFrontendTrafficHarness();
  const presentations = capturePresentations();
  const sent: any[] = [];
  let rejectFetch!: (error: unknown) => void;
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    const sessionId = 'disk-list-advances';
    app.sessionState.sessions = [{ id: sessionId, agent: 'codex', updated: 'v1', notificationVersion: 4,
      readVersion: 3, hasUnread: true } as any];
    await seedDiskWindow(app, sessionId);
    globalThis.fetch = async () => new Promise<Response>((_resolve, reject) => { rejectFetch = reject; });
    app.setPeer(frame => {
      sent.push(frame);
      if (frame.type !== 'focus_session') return;
      const attempt = sent.filter(item => item.type === 'focus_session').length;
      app.inbound(attempt === 1
        ? { type: 'session_focused', sessionId, loadRequestId: frame.loadRequestId,
          updated: 'v1', eventSequence: 9, isRunning: false }
        : { type: 'session_focused', sessionId, loadRequestId: frame.loadRequestId,
          updated: 'v1', eventSequence: 9, notificationVersion: 4, isRunning: false });
    });

    app.manager.openSession(sessionId);
    await waitFor(() => sent.filter(frame => frame.type === 'focus_session').length >= 2 && !!rejectFetch,
      '首次缺证 focus 应启动 HTTP，并收到 HTTP 并发 focus');
    app.inbound({ type: 'session_list', sessions: [{ id: sessionId, agent: 'codex', updated: 'v2',
      notificationVersion: 5, readVersion: 3, hasUnread: true }] });
    rejectFetch(new TypeError('Failed to fetch'));
    await waitFor(() => sent.some(frame => frame.type === 'load_session'),
      '列表推进版本后 HTTP 失败必须转为 WS 权威正文');
    await nextFrame();
    assert.equal(presentations.length, 0, '旧 v1/通知4 正文不能发布阅读候选');
    assert.equal(sent.some(frame => frame.type === 'session_event_ack'), false,
      '列表已到 v2 时不能用旧 focus 确认事件基线');

    const load = sent.find(frame => frame.type === 'load_session');
    app.inbound({ ...load, type: 'session_info', authoritative: true, agent: 'codex', updated: 'v2',
      eventSequence: 10, notificationVersion: 5, readVersion: 3, hasUnread: true,
      messages: [{ role: 'assistant', content: '列表新版本正文' }] });
    await waitFor(() => app.rendered[0]?.content === '列表新版本正文', 'WS 应应用列表新版本的权威正文');
  } finally { await app.dispose(); }
});

test('待确认磁盘窗口的 HTTP focus 忽略无请求 ID 回执，后续正确 ID 才能确认', async () => {
  const app = await createFrontendTrafficHarness();
  const presentations = capturePresentations();
  const sent: any[] = [];
  let rejectFetch!: (error: unknown) => void;
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    const sessionId = 'disk-focus-request-id';
    app.sessionState.sessions = [{ id: sessionId, agent: 'codex', updated: 'v1', notificationVersion: 4,
      readVersion: 3, hasUnread: true } as any];
    await seedDiskWindow(app, sessionId);
    globalThis.fetch = async () => new Promise<Response>((_resolve, reject) => { rejectFetch = reject; });
    app.setPeer(frame => { sent.push(frame); });
    app.manager.openSession(sessionId);
    await waitFor(() => app.rendered.length === 26 && sent.some(frame => frame.type === 'focus_session'),
      '首次导航应展示磁盘正文并开始 focus');

    app.manager.openSession(sessionId, { forceSync: true, blocking: false,
      context: { reason: 'active_session_refresh' } });
    await waitFor(() => sent.filter(frame => frame.type === 'focus_session').length >= 2 && !!rejectFetch,
      'HTTP 校验应发出自己的 focus 请求');
    const httpFocus = sent.filter(frame => frame.type === 'focus_session').at(-1);
    app.inbound({ type: 'session_focused', sessionId, updated: 'v1', eventSequence: 9,
      notificationVersion: 4, isRunning: false });
    await nextFrame();
    assert.equal(presentations.length, 0, '没有 loadRequestId 的回执不能确认磁盘正文');
    assert.equal(sent.some(frame => frame.type === 'session_event_ack'), false);

    rejectFetch(new TypeError('Failed to fetch'));
    await waitFor(() => sent.filter(frame => frame.type === 'focus_session').length >= 3,
      'HTTP 失败后应发新的、可精确匹配的 focus');
    const retry = sent.filter(frame => frame.type === 'focus_session').at(-1);
    assert.equal(retry.loadRequestId, httpFocus.loadRequestId, '同一次 HTTP 校验的 focus 重试沿用其请求身份');
    assert.equal(presentations.length, 0, '无 ID 回执不能抢先确认');
    app.inbound({ type: 'session_focused', sessionId, loadRequestId: retry.loadRequestId,
      updated: 'v1', eventSequence: 9, notificationVersion: 4, isRunning: false });
    await waitFor(() => presentations.length === 1, '正确请求 ID 的严格回执才发布一次候选');
    assert.equal(sent.some(frame => frame.type === 'session_event_ack'), true);
  } finally { await app.dispose(); }
});

test('HTTP 403 后普通重选仍重新 focus 并确认待确认磁盘窗口', async () => {
  const app = await createFrontendTrafficHarness();
  const presentations = capturePresentations();
  const focuses: any[] = [];
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    const sessionId = 'disk-reselect-after-forbidden';
    app.sessionState.sessions = [{ id: sessionId, agent: 'codex', updated: 'v1', notificationVersion: 4,
      readVersion: 3, hasUnread: true } as any];
    await seedDiskWindow(app, sessionId);
    globalThis.fetch = async () => new Response('Forbidden', { status: 403 });
    app.setPeer(frame => {
      if (frame.type !== 'focus_session') return;
      focuses.push(frame);
      if (focuses.length <= 2) app.inbound({ type: 'session_focused', sessionId,
        loadRequestId: frame.loadRequestId, updated: 'v1', eventSequence: 9, isRunning: false });
    });

    app.manager.openSession(sessionId);
    await waitFor(() => focuses.length >= 2 && app.sessionState.activeSessionLoad === null,
      '两次缺通知版 focus 与 HTTP 403 后应结束加载，但保留磁盘确认门槛');
    await nextFrame();
    assert.equal(presentations.length, 0);
    app.manager.openSession(sessionId);
    await waitFor(() => focuses.length >= 3, '普通重选仍须对待确认磁盘窗口发起新 focus');
    const retry = focuses.at(-1);
    app.inbound({ type: 'session_focused', sessionId, loadRequestId: retry.loadRequestId,
      updated: 'v1', eventSequence: 9, notificationVersion: 4, isRunning: false });
    await waitFor(() => presentations.length === 1, '重选后的严格确认应发布一次候选');
  } finally { await app.dispose(); }
});
