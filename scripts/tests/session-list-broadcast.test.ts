import assert from 'node:assert/strict';
import test from 'node:test';

import { broadcastPrebuiltSessionList } from '../../srv/session-list-broadcast';

test('预构建列表去重分发，且不携带 forceRefresh', () => {
  const sent: Array<{ socket: any; options: any }> = [];
  const sendSessionList = (socket: any, options: any) => sent.push({ socket, options });
  const viewer = { readyState: 1 };
  const client = { readyState: 1 };
  const closed = { readyState: 0 };
  const sessions = [{ id: 'session-a' }];

  const result = broadcastPrebuiltSessionList({
    targetViewers: [viewer, viewer, closed],
    authenticatedClients: [viewer, client],
    sessions,
    sendSessionList,
  });

  assert.equal(result.uniqueClientCount, 2);
  assert.deepEqual(sent.map((item) => item.socket), [viewer, client]);
  assert.ok(sent.every((item) => 'forceRefresh' in item.options === false));
  assert.equal(sent[0].options.sessions, sessions);
});
