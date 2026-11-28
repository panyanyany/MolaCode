import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveFileContext, readMessageFileContext } from '../../src/ui/files/context';

test('路径上下文优先会话所属项目根，工作子目录不改变相对路径基准', () => {
  const projects = [{ id: 'one', path: '/one' }, { id: 'two', path: '/two' }];
  assert.deepEqual(resolveFileContext({ cwd: '/one/src', projectId: 'one', projects }), { projectId: 'one', root: '/one' });
  assert.deepEqual(resolveFileContext({ cwd: '/two', projects }), { projectId: 'two', root: '/two' });
  assert.deepEqual(resolveFileContext({ cwd: '/two/src', projects }), { projectId: '', root: '/two/src' });
  assert.deepEqual(resolveFileContext({ cwd: '/outside', projects }), { projectId: '', root: '/outside' });
  assert.equal(resolveFileContext({ projects }), undefined);
});

test('消息上的不可变上下文不依赖之后的活动项目，缺失归属不猜当前项目', () => {
  const captured = { fileProjectId: 'one', fileRoot: '/one' };
  const context = readMessageFileContext(captured);
  captured.fileRoot = '/two';
  assert.deepEqual(context, { projectId: 'one', root: '/one' });
  assert.equal(readMessageFileContext({}), null);
});

test('项目、会话归属和 cwd 显式通知最终上下文，同一轮更新只同步一次', async () => {
  const previousStorage = globalThis.localStorage;
  const previousLocation = globalThis.location;
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null }, configurable: true });
  Object.defineProperty(globalThis, 'location', { value: { protocol: 'http:', host: 'local' }, configurable: true });
  const { sessionState, setProjects, subscribeWorkspaceContext } = await import('../../src/state');
  const { getCurrentFileContext } = await import('../../src/ui/files/current-context');
  const received: unknown[] = [];
  const unsubscribe = subscribeWorkspaceContext(() => received.push(getCurrentFileContext()));
  try {
    setProjects([{ id: 'one', path: '/one' }, { id: 'two', path: '/two' }]);
    sessionState.sessions = [{ id: 'session', projectId: 'one' } as any];
    sessionState.currentSessionId = 'session'; sessionState.currentCwd = '/one/src';
    await Promise.resolve();
    assert.deepEqual(received, [{ projectId: 'one', root: '/one' }]);
    sessionState.sessions = [{ id: 'session', projectId: 'two' } as any];
    sessionState.currentCwd = '/two/src'; await Promise.resolve();
    assert.deepEqual(received[1], { projectId: 'two', root: '/two' });
    unsubscribe(); setProjects([]); await Promise.resolve(); assert.equal(received.length, 2);
  } finally {
    unsubscribe();
    Object.defineProperty(globalThis, 'localStorage', { value: previousStorage, configurable: true });
    Object.defineProperty(globalThis, 'location', { value: previousLocation, configurable: true });
  }
});
