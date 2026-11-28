import assert from 'node:assert/strict';
import test from 'node:test';
import { requestHttpSessionSnapshot, resetHttpSessionSnapshotCache } from '../../src/session/http-session-loader';

/** 替换浏览器环境，保留真实 manager 的遮罩、输入框状态与真实消息入口。 */
test('加载错误贯通 HTTP → 消息分发 → manager 收尾', async t => {
  const descriptors = new Map(['document', 'window', 'location', 'localStorage', 'CustomEvent', 'HTMLElement']
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const classes = new Set<string>();
  class Element {
    hidden = true; disabled = false; textContent = ''; attributes = new Map<string, string>();
    setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  }
  const nodes = new Map(['session-loading-overlay', 'session-loading-label', 'msg-input', 'mode-select', 'send-btn', 'abort-btn']
    .map(id => [id, new Element()]));
  const globals = {
    HTMLElement: Element,
    location: { protocol: 'http:', host: 'localhost' },
    localStorage: { getItem: () => 'false', setItem() {}, removeItem() {} },
    document: { readyState: 'loading', activeElement: null, addEventListener() {}, dispatchEvent() {},
      querySelectorAll: () => [], querySelector: () => null, getElementById: (id: string) => nodes.get(id) || null,
      body: { classList: { toggle: (name: string, enabled: boolean) => enabled ? classes.add(name) : classes.delete(name) } } },
    window: { addEventListener() {} }, CustomEvent: class { constructor(public type: string) {} },
  };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  try {
    const { sessionState, composeState } = await import('../../src/state');
    const { setSessionLoading, clearSessionLoading } = await import('../../src/session/manager');
    const { setupMessageHandlers, handleServerMessage } = await import('../../src/ws/handlers');
    const errors: string[] = [];
    let generationFinishes = 0;
    setupMessageHandlers({ sessionState, composeState, clearSessionLoading,
      appendError: (message: string) => { errors.push(message); },
      finishGenerating: () => { generationFinishes++; }, setCurrentSessionRunningState() {},
    } as any);
    for (const [name, currentId, status] of [['冷打开 404', null, 404], ['切换会话 400', 'old', 400], ['同会话非法 JSON', 'target', 200]] as const) {
      await t.test(name, async () => {
        Object.assign(sessionState, { currentSessionId: currentId, activeSessionLoad: null });
        composeState.isGenerating = true;
        setSessionLoading('target', { blocking: true, loadRequestId: 'load-current' });
        assert.equal(nodes.get('msg-input')!.disabled, true);
        assert.equal(classes.has('session-loading-active'), true);
        const before = errors.length;
        requestHttpSessionSnapshot({ sessionId: 'target', loadRequestId: 'load-current', authToken: 'token',
          hasAuthoritativeContent: () => false, sendFocus() {}, waitForFocusAck: async () => {},
          fetchJson: async () => new Response(status === 200 ? '{invalid' : null, { status }),
          apply: handleServerMessage, fallback: () => assert.fail('确定性错误不应恢复'),
        });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(errors.length, before + 1);
        assert.equal(sessionState.activeSessionLoad, null);
        assert.equal(nodes.get('session-loading-overlay')!.hidden, true);
        assert.equal(nodes.get('session-loading-overlay')!.attributes.get('aria-hidden'), 'true');
        assert.equal(nodes.get('msg-input')!.disabled, false);
        assert.equal(classes.has('session-loading-active'), false);
        assert.equal(generationFinishes, 0, '读取失败不得终止正在生成的回复');
      });
    }
    await t.test('旧请求和别的会话错误均不能清理新加载', () => {
      sessionState.currentSessionId = 'target';
      setSessionLoading('target', { blocking: true, loadRequestId: 'load-new' });
      const before = errors.length;
      for (const [sessionId, loadRequestId] of [['target', 'load-old'], ['other', 'load-new']]) {
        handleServerMessage({ type: 'error', sessionId, loadRequestId, message: 'stale' });
        assert.equal(sessionState.activeSessionLoad?.sessionId, 'target');
        assert.equal(nodes.get('msg-input')!.disabled, true);
        assert.equal(errors.length, before);
      }
      handleServerMessage({ type: 'error', sessionId: 'target', loadRequestId: 'load-new:authoritative-recovery', message: 'missing' });
      assert.equal(sessionState.activeSessionLoad, null);
      assert.equal(errors.length, before + 1);
    });
    await t.test('运行时错误仍按原规则结束当前生成', () => {
      sessionState.currentSessionId = 'target';
      composeState.isGenerating = true;
      handleServerMessage({ type: 'error', sessionId: 'target', message: 'runtime failed' });
      assert.equal(generationFinishes, 1);
    });
    clearSessionLoading();
    composeState.isGenerating = false;
  } finally {
    resetHttpSessionSnapshotCache();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
