import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket } from 'ws';

import {
  WS_HEARTBEAT_MAX_MISSED,
  decideHeartbeatAction,
  handleClientProbe,
  setupWsHeartbeat,
} from '../../srv/ws-heartbeat';

/** 最小 WebSocketServer 替身：只需要 clients / on('connection') 与 client 上的 pong/send/terminate。 */
function createHarness() {
  const logs: Array<[string, string, any]> = [];
  const client: any = {
    readyState: WebSocket.OPEN,
    missedHeartbeats: 0,
    terminated: false,
    frames: [],
    pingCount: 0,
    ping() { this.pingCount += 1; },
    send(payload: string) { this.frames.push(payload); },
    terminate() { this.terminated = true; },
    on(event: string, cb: () => void) { if (event === 'pong') this.pong = cb; },
  };
  let connectionCb: ((ws: any) => void) | null = null;
  const wss = {
    clients: new Set([client]),
    on(event: string, cb: (ws: any) => void) {
      if (event === 'connection') connectionCb = cb;
    },
  };
  const stop = setupWsHeartbeat(wss as any, (level, event, payload) => logs.push([level, event, payload]));
  connectionCb?.(client);
  return { client, logs, stop };
}

test('心跳决策：连续错过达到上限才判死', () => {
  assert.equal(decideHeartbeatAction(0), 'ping');
  assert.equal(decideHeartbeatAction(WS_HEARTBEAT_MAX_MISSED - 1), 'ping');
  assert.equal(decideHeartbeatAction(WS_HEARTBEAT_MAX_MISSED), 'terminate');
});

// 回归：2026-10-01 生产日志里这台设备每 1~2 分钟就被 ws_heartbeat_timeout 踢掉一次，
// 而客户端此时仍是「半开」状态收不到内容。一次丢 pong 不该直接断开。
test('丢一次 pong 不断开，连续错过上限才 terminate；每次探活都带应用层 keepalive', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { client, logs, stop } = createHarness();

  t.mock.timers.tick(25_000);
  assert.equal(client.terminated, false);
  assert.equal(client.frames.length, 1);
  assert.equal(JSON.parse(client.frames[0]).type, 'heartbeat');

  t.mock.timers.tick(25_000);
  assert.equal(client.terminated, false, '少一次 pong 还应该继续探活');

  t.mock.timers.tick(25_000);
  assert.equal(client.terminated, true);
  assert.ok(logs.some(([, event, payload]) => (
    event === 'ws_heartbeat_timeout' && payload.missedHeartbeats === WS_HEARTBEAT_MAX_MISSED
  )));

  stop();
  t.mock.timers.reset();
});

test('收到 pong 立刻清零，不会被误判死亡', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { client, stop } = createHarness();

  t.mock.timers.tick(25_000);
  client.pong?.();
  t.mock.timers.tick(25_000);
  client.pong?.();
  t.mock.timers.tick(25_000);

  assert.equal(client.terminated, false);
  assert.equal(client.missedHeartbeats, 1);
  stop();
  t.mock.timers.reset();
});

// 客户端探针必须在认证之前就能得到回应，否则登录期间会被判「连不通」。
test('收到 ping 立刻在同一连接回 pong，其它消息类型不受影响', () => {
  const frames: string[] = [];
  const ws = { send: (payload: string) => frames.push(payload) };

  assert.equal(handleClientProbe(ws, { type: 'ping', ts: 1790850000000 }), true);
  const { serverTime, ...pong } = JSON.parse(frames[0]);
  assert.ok(Number.isFinite(serverTime));
  assert.deepEqual(pong, { type: 'pong', ts: 1790850000000 });

  assert.equal(handleClientProbe(ws, { type: 'auth' }), false);
  assert.equal(handleClientProbe(ws, null), false);
  assert.equal(frames.length, 1);
});
