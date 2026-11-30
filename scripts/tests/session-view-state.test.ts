import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionViewState } from '../../src/session/session-view-state';

test('会话相同且请求相同的回执也只能确认登记时的连接', () => {
  const oldSocket = {}, socket = {};
  const view = createSessionViewState<object>(() => {});
  view.select('session');
  view.record({ type: 'focus_session', sessionId: 'session', loadRequestId: 'request' }, oldSocket);
  const ack = { type: 'session_focused', sessionId: 'session', loadRequestId: 'request' };
  view.confirm(ack, socket);
  assert.equal(view.isConfirmed('session', socket), false);
  view.record({ type: 'focus_session', sessionId: 'session', loadRequestId: 'request' }, socket);
  view.confirm(ack, oldSocket);
  assert.equal(view.isConfirmed('session', socket), false);
  view.confirm(ack, socket);
  assert.equal(view.isConfirmed('session', socket), true);
});
