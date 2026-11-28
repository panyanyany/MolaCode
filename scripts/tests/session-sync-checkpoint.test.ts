import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionSynchronizer } from '../../src/session/session-synchronizer';

/** 录制初态保留缺口队列，恢复后仍由真实同步器推进连续事件。 */
test('同步检查点保留序号、缺口与去重，且不共享可变对象', () => {
  const first = new SessionSynchronizer();
  first.acceptSnapshot('s', 3);
  const event = (n: number) => ({ type: 'session_event', sessionId: 's', sessionSeq: n, event: { type: 'text_delta', text: String(n) } }) as any;
  first.receive(event(5));
  const snapshot = first.captureCheckpoint();
  const restored = new SessionSynchronizer();
  restored.restoreCheckpoint(snapshot);
  snapshot[0].pending.length = 0;
  assert.equal(restored.getStatus('s'), 'syncing');
  assert.deepEqual(restored.receive(event(4)).apply.map(item => item.sessionSeq), [4, 5]);
  assert.equal(restored.receive(event(5)).ignored, true);
  assert.equal(first.getLastAppliedSeq('s'), 3);
  assert.throws(() => restored.restoreCheckpoint([{ sessionId: 's', lastAppliedSeq: -1, pending: [], status: 'synced' }]));
  assert.equal(restored.getLastAppliedSeq('s'), 5, '坏初态不得部分覆盖真实同步状态');
});

/** 浏览器替身只提供环境，正文、ETag和同步初态均走生产状态。 */
test('前端初态跨JSON保存正文与validator，不携带连接凭据', async () => {
  const names = ['localStorage', 'location', 'document', 'window'];
  const previous = names.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  const globals = { localStorage: { getItem: () => null }, location: { protocol: 'http:', host: 'localhost' },
    window: { addEventListener() {} }, document: { readyState: 'loading', addEventListener() {}, dispatchEvent() {} } };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  try {
    const { sessionState, connectionState } = await import('../../src/state');
    const { snapshotEtags } = await import('../../src/session/http-session-lifecycle');
    const { captureTrafficRuntimeState, restoreTrafficRuntimeState } = await import('../../src/diagnostics/recording-runtime-state');
    connectionState.authToken = 'private-token';
    sessionState.sessionCache.set('s', { snapshot: { sessionId: 's', messages: [{ role: 'assistant', content: '原文' }] },
      version: 'v1', contentAuthority: 'authoritative', weight: 10, lastUsed: 1, etag: 'e1' } as any);
    snapshotEtags.set('s', 'e1'); snapshotEtags.set('orphan', 'invalid-validator');
    const body = JSON.stringify(captureTrafficRuntimeState());
    assert.equal(body.includes('private-token'), false);
    sessionState.sessionCache.clear(); snapshotEtags.clear();
    restoreTrafficRuntimeState(JSON.parse(body));
    assert.equal(sessionState.sessionCache.get('s')?.snapshot.messages[0].content, '原文');
    assert.equal(snapshotEtags.get('s'), 'e1'); assert.equal(snapshotEtags.has('orphan'), false);
  } finally {
    for (let index = 0; index < names.length; index++) {
      if (previous[index]) Object.defineProperty(globalThis, names[index], previous[index]!);
      else Reflect.deleteProperty(globalThis, names[index]);
    }
  }
});
