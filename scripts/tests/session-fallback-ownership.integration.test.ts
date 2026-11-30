import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';

/** 贯通真实 manager、事件入口和缓存：确认完成的微任务边界也可能发生用户导航或凭据替换。 */
for (const action of ['navigation', 'credentials']) {
  test(`HTTP失败确认返回时${action}，不得向旧会话发正文请求`, async () => {
    const app = await createFrontendTrafficHarness();
    const cache = await import('../../src/session/cache');
    const debug = await import('../../src/ui/session-debug');
    const previousDebug = debug.getDebugSettings();
    debug.applyDebugSettings({ ...previousDebug, sessionReply: true });
    const originalLog = console.info;
    let confirmations = 0, loads = 0, invalidated = false;
    try {
      app.connectionState.pendingInitialSessionLoad = false;
      app.sessionState.currentSessionId = 'old';
      app.sessionState.sessions = ['old', 'other'].map(id => ({ id, agent: 'codex', updated: 'v1' }));
      for (const id of ['old', 'other']) cache.cacheSessionSnapshot(cache.normalizeSessionSnapshot({
        sessionId: id, authoritative: true, updated: 'v1', eventSequence: 0, agent: 'codex',
        historyTotal: 1, historyBuffered: 1, historyPending: false,
        messages: [{ role: 'assistant', content: `${id}正文` }],
      }));
      globalThis.fetch = async () => { throw new TypeError('network'); };
      app.setPeer(frame => {
        if (frame.type === 'focus_session') {
          const version = frame.sessionId === 'other' ? { updated: 'v1', eventSequence: 0, isRunning: false }
            : (++confirmations === 1 ? {} : { updated: 'v2', eventSequence: 1, isRunning: false });
          app.inbound({ type: 'session_focused', sessionId: frame.sessionId, loadRequestId: frame.loadRequestId, ...version });
        }
        if (frame.type === 'load_session') loads++;
      });
      console.info = (...args) => {
        originalLog(...args);
        if (!invalidated && args.some(value => typeof value === 'string' && value.includes('session-cache:focus-complete'))) {
          invalidated = true;
          queueMicrotask(() => {
            if (action === 'navigation') app.manager.openSession('other', { userInitiatedNavigation: true });
            else app.connectionState.authToken = 'replacement-token';
          });
        }
      };
      app.manager.openSession('old', { forceSync: true, blocking: false, context: { reason: 'active_session_refresh' } });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(invalidated, true);
      assert.equal(loads, 0);
      if (action === 'navigation') assert.equal(app.sessionState.currentSessionId, 'other');
      else assert.equal(app.connectionState.authToken, 'replacement-token');
    } finally { console.info = originalLog; debug.applyDebugSettings(previousDebug); await app.dispose(); }
  });
}

/** 冷加载在快照应用前 currentSessionId 仍为空，活动加载身份才是当前请求的归属。 */
test('无当前会话的冷加载 HTTP 失败仍能通过 WS 完成', async () => {
  const app = await createFrontendTrafficHarness();
  let loads = 0;
  try {
    app.connectionState.pendingInitialSessionLoad = false;
    app.sessionState.currentSessionId = null;
    app.sessionState.sessions = [{ id: 'cold', agent: 'codex' }];
    globalThis.fetch = async () => { throw new TypeError('network'); };
    app.setPeer(frame => {
      if (frame.type === 'focus_session') app.inbound({ type: 'session_focused', sessionId: frame.sessionId,
        loadRequestId: frame.loadRequestId });
      if (frame.type === 'load_session') {
        loads++;
        app.inbound({ ...frame, type: 'session_info', authoritative: true, updated: 'v1', agent: 'codex',
          messages: [{ role: 'assistant', content: '冷加载正文' }] });
      }
    });
    app.manager.openSession('cold', { forceSync: true, blocking: true });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(loads, 1, JSON.stringify({ active: app.sessionState.activeSessionLoad, current: app.sessionState.currentSessionId }));
    assert.equal(app.sessionState.currentSessionId, 'cold');
    assert.equal(app.rendered[0]?.content, '冷加载正文');
  } finally { await app.dispose(); }
});
