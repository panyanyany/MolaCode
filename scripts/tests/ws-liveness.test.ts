import assert from 'node:assert/strict';
import test from 'node:test';

import { WS_PROBE_INTERVAL_MS, WS_PROBE_MAX_MISSED, decideProbeAction } from '../../src/ws/liveness';

// 2026-10-01：每台设备前台每 3 秒发一次 WS 探测，连续 2 次没回就重连。
test('探测间隔 3 秒，连续两次没回应才重连', () => {
  assert.equal(WS_PROBE_INTERVAL_MS, 3_000);
  assert.equal(WS_PROBE_MAX_MISSED, 2);

  // 第一次、第二次探测都还继续发；第 3 次进入决策时说明前两次都没回 → 重连。
  assert.equal(decideProbeAction(0), 'probe');
  assert.equal(decideProbeAction(1), 'probe');
  assert.equal(decideProbeAction(2), 'reconnect');

  // 收到任何服务端消息都会把计数清零（调用方负责），阈值同样可覆盖。
  assert.equal(decideProbeAction(1, 3), 'probe');
  assert.equal(decideProbeAction(3, 3), 'reconnect');
});
