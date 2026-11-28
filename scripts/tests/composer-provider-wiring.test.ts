import assert from 'node:assert/strict';
import test from 'node:test';

import { setupWsDispatch } from '../../srv/ws-dispatch';

test('set_session_provider 使用独立 WebSocket 分发入口', () => {
  const calls: any[] = [];
  const ws = { readyState: 1 };
  const dispatch = setupWsDispatch({
    handleSetSessionProvider: (client: any, message: any) => calls.push({ client, message }),
  });

  dispatch(ws, {
    type: 'set_session_provider',
    sessionId: 'session-provider',
    agent: 'codex',
    provider: 'Oneleaf',
  });

  assert.deepEqual(calls, [{
    client: ws,
    message: {
      type: 'set_session_provider',
      sessionId: 'session-provider',
      agent: 'codex',
      provider: 'Oneleaf',
    },
  }]);
});
