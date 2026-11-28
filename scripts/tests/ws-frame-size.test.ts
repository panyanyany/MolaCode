import assert from 'node:assert/strict';
import test from 'node:test';

import {
  captureSessionInfoFrameBytes,
  getSessionInfoFrameBytes,
} from '../../src/ws/frame-size';

test('session_info 使用精确 UTF-8 字节数，其他消息不采样', () => {
  const sessionInfo = { type: 'session_info', sessionId: 'session-a' };
  const raw = '{"type":"session_info","title":"中文"}';
  captureSessionInfoFrameBytes(sessionInfo, raw);

  assert.equal(getSessionInfoFrameBytes(sessionInfo), new TextEncoder().encode(raw).length);

  const delta = { type: 'text_delta', text: '中文' };
  captureSessionInfoFrameBytes(delta, raw);
  assert.equal(getSessionInfoFrameBytes(delta), null);
});
