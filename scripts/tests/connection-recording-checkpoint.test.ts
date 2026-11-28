import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrontendTrafficHarness } from '../replay/session-traffic-frontend';

/** 中途录制要恢复真实探活的剩余时间，不能重新等待完整三秒或直接注入ping。 */
test('连接检查点恢复中途探活相位与未回复次数，后续仍走真实重连', async t => {
  const app = await createFrontendTrafficHarness();
  const original = globalThis.WebSocket;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  class Socket {
    static OPEN = 1; static CONNECTING = 0;
    readyState = 0; sent: { type: string }[] = [];
    onopen?: () => void; onclose?: () => void;
    send(raw: string) { this.sent.push(JSON.parse(raw)); }
    close() { this.readyState = 3; this.onclose?.(); }
  }
  const connection = await import('../../src/ws/connection');
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: Socket });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } });
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  connection.setupConnectionHandlers({ handleMessage() {}, clearSessionLoading() {}, appendError() {}, getPendingAuthPassword: () => null });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 });
  try {
    app.connectionState.ws = null; connection.connect();
    const socket = app.connectionState.ws as unknown as Socket; socket.readyState = 1; socket.onopen?.();
    t.mock.timers.tick(724);
    const capture = connection.captureConnectionCheckpoint();
    assert.equal(capture.probeInMs, 2276);
    t.mock.timers.setTime(10_000); connection.restoreConnectionCheckpoint(capture);
    const count = () => socket.sent.filter(frame => frame.type === 'ping').length;
    t.mock.timers.tick(2275); assert.equal(count(), 0);
    t.mock.timers.tick(1); assert.equal(count(), 1);
    const pending = connection.captureConnectionCheckpoint(); assert.equal(pending.pendingProbes, 1);
    connection.restoreConnectionCheckpoint(pending);
    t.mock.timers.tick(3000); assert.equal(count(), 2);
    t.mock.timers.tick(3000); assert.notEqual(app.connectionState.ws, socket);
  } finally {
    connection.restoreConnectionCheckpoint({ version: 1, watching: false, probeInMs: 3000, pendingProbes: 0, visibilityState: 'visible' });
    t.mock.timers.reset(); globalThis.WebSocket = original;
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor); else Reflect.deleteProperty(globalThis, 'navigator');
    await app.dispose();
  }
});
