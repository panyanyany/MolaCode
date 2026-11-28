import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';

/** 用真实状态 setter 驱动身份切换，传输边界只收集协议帧。 */
test('启动先准备录制身份，认证后注册，换身份清空并撤销旧诊断', async () => {
  const keys = ['localStorage', 'location', 'window', 'document'];
  const previous = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  for (const [key, value] of Object.entries({ localStorage: { getItem: () => null }, location: { protocol: 'http:', host: 'localhost' },
    window: { addEventListener() {} }, document: { readyState: 'loading', addEventListener() {}, dispatchEvent() {} } })) Object.defineProperty(globalThis, key, { value, configurable: true });
  let runtime: any;
  try {
    const { connectionState } = await import('../../src/state');
    const { createSessionDiagnosticsRuntime } = await import('../../src/diagnostics/session-diagnostics-runtime');
    connectionState.authToken = 'fixture-one';
    const sent: any[] = [];
    runtime = createSessionDiagnosticsRuntime({ send: frame => { sent.push(frame); }, sourceId: 'test-page',
      storageName: `runtime-${crypto.randomUUID()}`, getInitialState: () => ({ initial: true }) });
    await runtime.ready;
    assert.equal(runtime.recorder.getStatus().recording, true);
    assert.equal(sent.length, 0);
    await runtime.afterMessage({ type: 'auth_result', success: true });
    assert.equal(sent[0].type, 'diagnostic_register');
    runtime.handleMessage({ type: 'diagnostic_registered', version: 1, targetId: 'server-target' });
    assert.equal(runtime.actions.getState().targetId, 'server-target');
    runtime.recorder.record('action', { name: 'openSession', sessionId: 's' });
    await runtime.recorder.flush();
    connectionState.authToken = null;
    assert.equal(runtime.recorder.getStatus().recording, false, '身份在 setter 返回前失效');
    assert.equal(runtime.actions.getState().connected, false);
    await runtime.readyIdentity();
    connectionState.authToken = 'fixture-one'; await runtime.readyIdentity();
    assert.deepEqual(await runtime.recorder.listSegments(), []);
    connectionState.authToken = 'rotated-fixture';
    await runtime.afterMessage({ type: 'password_changed', success: true });
    assert.equal(runtime.actions.getState().connected, true, '密码轮换的现有连接也须重新注册');
    const lateAuthentication = runtime.afterMessage({ type: 'auth_result', success: true });
    runtime.disconnected(); await lateAuthentication;
    assert.equal(runtime.actions.getState().connected, false, '断线后不得迟到注册');
    runtime.disconnected(); assert.equal(runtime.actions.getState().connected, false);
  } finally {
    await runtime?.dispose();
    keys.forEach((key, index) => previous[index] ? Object.defineProperty(globalThis, key, previous[index]!) : Reflect.deleteProperty(globalThis, key));
  }
});


/** 真正刷新沿用本标签页来源；普通导航或克隆 sessionStorage 的新标签页不能继承来源。 */
test('生产运行时刷新恢复同源录制，普通导航与新标签页生成独立来源', async () => {
  const globals = { localStorage: { getItem: () => null }, location: { protocol: 'http:', host: 'localhost' },
    window: { addEventListener() {}, removeEventListener() {} },
    document: { readyState: 'loading', addEventListener() {}, dispatchEvent() {} } };
  const keys = [...Object.keys(globals), 'sessionStorage', 'performance'];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let navigationType = 'navigate';
  let values = new Map<string, string>();
  const sessionStorage = { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); } };
  for (const [key, value] of Object.entries({ ...globals, sessionStorage,
    performance: { getEntriesByType: () => [{ type: navigationType }] } })) {
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  const { connectionState } = await import('../../src/state');
  const { createSessionDiagnosticsRuntime } = await import('../../src/diagnostics/session-diagnostics-runtime');
  const runtimes: ReturnType<typeof createSessionDiagnosticsRuntime>[] = [];
  const storageName = `runtime-lineage-${crypto.randomUUID()}`;
  const create = async (sourceId?: string) => {
    const runtime = createSessionDiagnosticsRuntime({ send() {}, storageName, sourceId, getInitialState: () => ({ initial: true }) });
    runtimes.push(runtime); await runtime.ready; return runtime;
  };
  try {
    connectionState.authToken = 'same-owner';
    const first = await create(), sourceId = first.recorder.getStatus().sourceId;
    first.recorder.record('action', { text: '本标签页旧正文' }); await first.recorder.flush();
    await first.dispose();
    const cloned = new Map(values);
    navigationType = 'reload';
    const reload = await create();
    assert.equal(reload.recorder.getStatus().sourceId, sourceId);
    assert.equal((await reload.recorder.exportSample()).sourceId, sourceId);
    await reload.dispose();
    for (const type of ['navigate', 'back_forward']) {
      values = new Map(cloned); navigationType = type;
      const newPage = await create();
      assert.notEqual(newPage.recorder.getStatus().sourceId, sourceId);
      await assert.rejects(newPage.recorder.exportSample(), /no recording segments/);
      await newPage.dispose();
    }
    // 显式来源仍为测试/隔离宿主提供稳定注入，不受导航判定改写。
    const injected = await create('injected-source');
    assert.equal(injected.recorder.getStatus().sourceId, 'injected-source');
  } finally {
    for (const runtime of runtimes) await runtime.dispose();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
  }
});
