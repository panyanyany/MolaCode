import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppLifecycleController } from '../../src/ui/app-lifecycle';

function runRetryScenario(change: (state: any) => void) {
  const previous = Object.fromEntries(['document', 'window', 'navigator', 'localStorage', 'setTimeout'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const listeners = new Map<string, (event?: any) => void>();
  const timers: Array<() => void> = [];
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    addEventListener: (name: string, listener: (event?: any) => void) => listeners.set(name, listener),
    visibilityState: 'visible',
  } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {} } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { removeItem() {} } });
  Object.defineProperty(globalThis, 'setTimeout', { configurable: true, value: (callback: () => void) => { timers.push(callback); return 1; } });

  const state: any = {
    pending: { clientMessageId: 'message-a', sessionId: 'session-a' },
    sessionState: { currentSessionId: 'session-a' },
    home: false,
    retried: [] as string[],
  };
  const controller = createAppLifecycleController({
    loginForm: { addEventListener() {}, querySelector: () => null } as any,
    loginPassword: { value: '' } as any, loginError: {} as any, loginOverlay: { hidden: false } as any,
    app: { hidden: false } as any, rememberPw: null,
    getLoginPending: () => false, setLoginPendingState() {}, clearLoginPendingState() {},
    getLoginAttemptToken: () => 0, setLoginAttemptToken() {}, setPendingAuthPassword() {}, setLoginTimeoutId() {},
    waitForSocketOpen: async () => {}, getSocket: () => null, send() {}, requestNotificationPermission() {},
    clearRememberedPassword() {}, restoreRememberedPasswordInput() {}, connect() {},
    connectionState: { authToken: 'token', ws: null }, sessionState: state.sessionState,
    composeState: {}, getPendingOutgoingMessage: () => state.pending,
    retryPendingOutgoingMessage: (reason) => state.retried.push(reason || ''),
    requiresSessionBeforeMessageSubmit: () => state.home,
    sessionExportSnapshots: new Map(), deepClone: value => value, maybeConfirmPendingOutgoingMessage() {},
    openSession() {}, getLastVisibilityResyncAt: () => 0, setLastVisibilityResyncAt() {},
    visibilityResyncThrottleMs: 1000, updateCwdBadge() {}, rememberedPasswordStorageKey: 'remembered',
  } as any);
  controller.bindGlobalLifecycleHandlers();
  listeners.get('webcoding-auth-restored')?.();
  change(state);
  timers.forEach((timer) => timer());
  for (const [key, descriptor] of Object.entries(previous)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  return { state, timerCount: timers.length };
}

test('认证恢复重试定时器拒绝首页、已确认和被新消息替换的旧任务，仍保留启动重试', () => {
  const home = runRetryScenario((state) => { state.home = true; state.sessionState.currentSessionId = null; });
  assert.equal(home.timerCount, 1);
  assert.deepEqual(home.state.retried, []);

  const confirmed = runRetryScenario((state) => { state.pending = null; });
  assert.deepEqual(confirmed.state.retried, []);

  const replaced = runRetryScenario((state) => {
    state.pending = { clientMessageId: 'message-b', sessionId: 'session-a' };
  });
  assert.deepEqual(replaced.state.retried, []);

  const startup = runRetryScenario((state) => { state.sessionState.currentSessionId = null; });
  assert.deepEqual(startup.state.retried, ['auth-restored']);
});
