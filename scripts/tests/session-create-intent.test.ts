import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('返回首页后迟到的新建回执不会抢占视图并解除过期绑定', async () => {
  const app = await createFrontendTrafficHarness();
  const frames: any[] = [];
  app.connectionState.ws = { readyState: 1, send: (data: string) => frames.push(JSON.parse(data)) } as any;
  try {
    app.connection.send({ type: 'new_session', projectId: 'project-1', agent: 'codex' });
    app.manager.returnToHomeView();

    app.inbound({ type: 'session_created', sessionId: 'created-before-home' });

    assert.equal(app.manager.getSessionViewTarget(), null, '迟到回执保留首页选择');
    assert.ok(frames.some(frame => frame.type === 'detach_view' && frame.sessionId === 'created-before-home'), '服务端已绑定的过期视图被解除');
  } finally { await app.dispose(); }
});

test('返回首页后主动新建仍然打开对应会话', async () => {
  const app = await createFrontendTrafficHarness();
  const frames: any[] = [];
  app.connectionState.ws = { readyState: 1, send: (data: string) => frames.push(JSON.parse(data)) } as any;
  try {
    app.manager.returnToHomeView();
    app.connection.send({ type: 'new_session', projectId: 'project-1', agent: 'codex' });

    app.inbound({ type: 'session_created', sessionId: 'created-after-home' });

    assert.equal(app.manager.getSessionViewTarget(), 'created-after-home', '首页之后发出的新建请求继续显式导航');
    assert.ok(!frames.some(frame => frame.type === 'detach_view' && frame.sessionId === 'created-after-home'));
  } finally { await app.dispose(); }
});

test('主动选择 B 后，旧创建回执只解绑旧 ID，后发的新建仍可打开', async () => {
  const app = await createFrontendTrafficHarness();
  const frames: any[] = [];
  app.connectionState.ws = { readyState: 1, send: (data: string) => frames.push(JSON.parse(data)) } as any;
  try {
    app.connection.send({ type: 'new_session', projectId: 'project-1', agent: 'codex' });
    app.manager.openSession('picked-B');

    app.inbound({ type: 'session_info', sessionId: 'old-created-C', agent: 'codex', title: '旧创建', messages: [], complete: true });
    app.inbound({ type: 'session_list', sessions: [] });
    app.inbound({ type: 'session_created', sessionId: 'old-created-C' });
    assert.equal(app.manager.getSessionViewTarget(), 'picked-B', '旧回执不能覆盖用户主动选中的会话');
    assert.ok(frames.some(frame => frame.type === 'detach_view' && frame.sessionId === 'old-created-C'));

    app.connection.send({ type: 'new_session', projectId: 'project-1', agent: 'codex' });
    app.inbound({ type: 'session_created', sessionId: 'new-created-D' });
    assert.equal(app.manager.getSessionViewTarget(), 'new-created-D', '较新的创建请求仍拥有导航资格');
    assert.ok(!frames.some(frame => frame.type === 'detach_view' && frame.sessionId === 'new-created-D'));
  } finally { await app.dispose(); }
});

test('连续新建时旧回执不会淘汰较新的请求', async () => {
  const app = await createFrontendTrafficHarness();
  const frames: any[] = [];
  app.connectionState.ws = { readyState: 1, send: (data: string) => frames.push(JSON.parse(data)) } as any;
  try {
    app.manager.returnToHomeView();
    app.connection.send({ type: 'new_session', projectId: 'project-1', agent: 'codex' });
    app.connection.send({ type: 'new_session', projectId: 'project-1', agent: 'codex' });

    app.inbound({ type: 'session_created', sessionId: 'older-created' });
    assert.equal(app.manager.getSessionViewTarget(), null, '较早创建回执不导航');
    assert.ok(frames.some(frame => frame.type === 'detach_view' && frame.sessionId === 'older-created'));

    app.inbound({ type: 'session_created', sessionId: 'latest-created' });
    assert.equal(app.manager.getSessionViewTarget(), 'latest-created');
    assert.ok(!frames.some(frame => frame.type === 'detach_view' && frame.sessionId === 'latest-created'));
  } finally { await app.dispose(); }
});

test('过期创建回执 ID 与当前目标相同时不会误解除绑定', async () => {
  const app = await createFrontendTrafficHarness();
  const frames: any[] = [];
  app.connectionState.ws = { readyState: 1, send: (data: string) => frames.push(JSON.parse(data)) } as any;
  try {
    app.connection.send({ type: 'new_session', projectId: 'project-1', agent: 'codex' });
    app.manager.openSession('same-id');
    app.inbound({ type: 'session_created', sessionId: 'same-id' });

    assert.equal(app.manager.getSessionViewTarget(), 'same-id');
    assert.ok(!frames.some(frame => frame.type === 'detach_view' && frame.sessionId === 'same-id'));
  } finally { await app.dispose(); }
});

test('自动同步不会使待处理的新建意图过期', async () => {
  const app = await createFrontendTrafficHarness();
  const frames: any[] = [];
  app.connectionState.ws = { readyState: 1, send: (data: string) => frames.push(JSON.parse(data)) } as any;
  try {
    app.connection.send({ type: 'new_session', projectId: 'project-1', agent: 'codex' });
    app.manager.openSession('auto-sync-target', {
      forceSync: true,
      context: { reason: 'reconnect_resync' },
    });
    app.inbound({ type: 'session_created', sessionId: 'created-current' });

    assert.equal(app.manager.getSessionViewTarget(), 'created-current');
    assert.ok(!frames.some(frame => frame.type === 'detach_view' && frame.sessionId === 'created-current'));
  } finally { await app.dispose(); }
});

test('新建期间重选已确认会话会重新绑定，迟到解绑不会移除当前订阅', async () => {
  const app = await createFrontendTrafficHarness();
  const cache = await import('../../src/session/cache');
  const { bindSessionView, detachSessionView } = await import('../../srv/session-view');
  const sent: any[] = [];
  const viewerBindings = new Map<any, string>();
  const runtimes = new Map<string, { ws?: any }>([['session-A', { ws: null }], ['session-C', { ws: null }]]);
  const sessionA = 'session-A';
  const sessionC = 'session-C';
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    app.manager.returnToHomeView();
    app.sessionState.sessions = [{ id: sessionA, agent: 'codex', updated: 'v1' }];
    cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({
      sessionId: sessionA, agent: 'codex', updated: 'v1', authoritative: true, complete: true,
      messages: [{ role: 'assistant', timestamp: 'tail-A', content: '会话 A' }],
    }));
    app.setPeer(frame => {
      sent.push(frame);
      const viewer = app.connectionState.ws!;
      if (frame.type === 'focus_session') {
        bindSessionView(viewerBindings, runtimes, viewer, frame.sessionId);
        queueMicrotask(() => app.inbound({ type: 'session_focused', sessionId: frame.sessionId,
          loadRequestId: frame.loadRequestId, updated: 'v1', eventSequence: 0 }));
      } else if (frame.type === 'new_session') {
        // 服务端创建会话时立即把 viewer 从 A 改绑到 C，回执稍后到达。
        bindSessionView(viewerBindings, runtimes, viewer, sessionC);
      } else if (frame.type === 'detach_view') {
        detachSessionView(viewerBindings, runtimes, viewer, frame.sessionId);
      }
    });

    app.manager.openSession(sessionA, { closeSidebarOnApply: true });
    await flush();
    assert.equal(app.manager.isSessionViewConfirmed(sessionA), true, '先确认 A 的强缓存订阅');
    assert.equal(viewerBindings.get(app.connectionState.ws), sessionA);

    app.connection.send({ type: 'new_session', projectId: 'project-1', agent: 'codex' });
    assert.equal(viewerBindings.get(app.connectionState.ws), sessionC, '新建时服务端先将 viewer 绑定到 C');
    app.manager.openSession(sessionA, { closeSidebarOnApply: true });
    await flush();

    assert.equal(app.manager.isSessionViewConfirmed(sessionA), true, '重选 A 后取得新的 focus 确认');
    assert.equal(sent.filter(frame => frame.type === 'focus_session' && frame.sessionId === sessionA).length, 2,
      '同目标重选会复用现有 focus 路径重新绑定');
    assert.equal(viewerBindings.get(app.connectionState.ws), sessionA);

    app.inbound({ type: 'session_info', sessionId: sessionC, agent: 'codex', updated: 'v1', title: '会话 C', messages: [], complete: true });
    app.inbound({ type: 'session_list', sessions: [sessionA, sessionC].map(id => ({ id, agent: 'codex', updated: 'v1' })) });
    app.inbound({ type: 'session_created', sessionId: sessionC });

    assert.equal(app.manager.getSessionViewTarget(), sessionA);
    assert.equal(app.sessionState.currentSessionId, sessionA);
    assert.equal(app.manager.isSessionViewConfirmed(sessionA), true);
    assert.equal(viewerBindings.get(app.connectionState.ws), sessionA,
      '迟到的 C detach 只清理 C，不会删除已重绑到 A 的 viewer');
  } finally { await app.dispose(); }
});
