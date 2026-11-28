import assert from 'node:assert/strict';
import test from 'node:test';

import { createPrioritizedWsDispatcher } from '../../srv/ws-message-scheduler';

const nextTick = () => new Promise((resolve) => setImmediate(resolve));

test('权威加载立即执行并取消同会话排队中的 preload', () => {
  const calls: string[] = [];
  const dispatcher = createPrioritizedWsDispatcher((_, msg: any) => {
    calls.push(`${msg.type}:${msg.sessionId}`);
  });
  const ws = {};

  dispatcher.dispatch(ws, { type: 'preload_session', sessionId: 'session-1' });
  dispatcher.dispatch(ws, { type: 'load_session', sessionId: 'session-1' });

  assert.deepEqual(calls, ['load_session:session-1']);
  assert.equal(dispatcher.getQueuedPreloadCount(ws), 0);
});

test('同一会话重复 preload 只保留排队中的一条', async () => {
  const calls: string[] = [];
  const dispatcher = createPrioritizedWsDispatcher((_, msg: any) => {
    calls.push(`${msg.type}:${msg.sessionId}`);
  });
  const ws = {};

  dispatcher.dispatch(ws, { type: 'preload_session', sessionId: 'session-1' });
  dispatcher.dispatch(ws, { type: 'preload_session', sessionId: 'session-1' });
  assert.equal(dispatcher.getQueuedPreloadCount(ws), 1);

  await nextTick();
  assert.deepEqual(calls, ['preload_session:session-1']);
});

test('两个 preload 之间让位给新到达的权威加载', async () => {
  const calls: string[] = [];
  const dispatcher = createPrioritizedWsDispatcher((_, msg: any) => {
    calls.push(`${msg.type}:${msg.sessionId}`);
  });
  const ws = {};

  dispatcher.dispatch(ws, { type: 'preload_session', sessionId: 'preload-a' });
  dispatcher.dispatch(ws, { type: 'preload_session', sessionId: 'preload-b' });
  await nextTick();
  assert.deepEqual(calls, ['preload_session:preload-a']);

  dispatcher.dispatch(ws, { type: 'load_session', sessionId: 'session-hot' });
  assert.deepEqual(calls, ['preload_session:preload-a', 'load_session:session-hot']);

  await nextTick();
  assert.deepEqual(calls, [
    'preload_session:preload-a',
    'load_session:session-hot',
    'preload_session:preload-b',
  ]);
});

test('关闭连接后清空队列且不再分发，其他连接仍可执行', async () => {
  const calls: string[] = [];
  const dispatcher = createPrioritizedWsDispatcher((_, msg) => calls.push(String(msg.sessionId)));
  const closed = {};
  const open = {};
  dispatcher.dispatch(closed, { type: 'preload_session', sessionId: 'closed' });
  dispatcher.dispatch(open, { type: 'preload_session', sessionId: 'open' });
  dispatcher.dispose(closed);
  dispatcher.dispose(closed);
  dispatcher.dispatch(closed, { type: 'preload_session', sessionId: 'late' });
  assert.equal(dispatcher.getQueuedPreloadCount(closed), 0);
  await nextTick();
  assert.deepEqual(calls, ['open']);
});

test('两次预加载之间关闭连接，取消剩余任务', async () => {
  const calls: string[] = [];
  const dispatcher = createPrioritizedWsDispatcher((_, msg) => calls.push(String(msg.sessionId)));
  const ws = {};
  dispatcher.dispatch(ws, { type: 'preload_session', sessionId: 'first' });
  dispatcher.dispatch(ws, { type: 'preload_session', sessionId: 'second' });
  await nextTick();
  dispatcher.dispose(ws);
  await nextTick();
  assert.deepEqual(calls, ['first']);
});
