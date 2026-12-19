import test from 'node:test';
import { assessSessionCache } from '../../src/session/session-cache-read-policy';
import assert from 'node:assert/strict';
import { createSessionReadConfirmer, createSessionReadPresentationLifecycle, mergeUnreadState, resetUnreadState } from '../../src/session/unread-state';

test('未读版本只单调前进，旧列表或快照不能把新版本回退', () => {
  resetUnreadState();
  assert.deepEqual(mergeUnreadState('s', { notificationVersion: 9, readVersion: 6 }), {
    notificationVersion: 9, readVersion: 6, hasUnread: true,
  });
  assert.deepEqual(mergeUnreadState('s', { notificationVersion: 7, readVersion: 8, hasUnread: false }), {
    notificationVersion: 9, readVersion: 8, hasUnread: true,
  });
});

test('旧服务端数据继续采用 hasUnread 布尔字段', () => {
  resetUnreadState();
  assert.equal(mergeUnreadState('s', { hasUnread: true }).hasUnread, true);
  assert.equal(mergeUnreadState('s', { hasUnread: false }).hasUnread, false);
});

test('仅实际可见并呈现的版本发送，合并重复通知，重连补发未确认版本', () => {
  let eligible = false;
  resetUnreadState();
  const sent: number[] = [];
  const reader = createSessionReadConfirmer({ send: (_id, version) => sent.push(version), isEligible: () => eligible });
  reader.presented('s', 3);
  assert.deepEqual(sent, []);
  eligible = true;
  reader.retry('s');
  assert.deepEqual(sent, []);
  reader.presented('s', 3);
  assert.deepEqual(sent, [3]);
  reader.reconnect('s');
  assert.deepEqual(sent, [3, 3]);
  reader.acknowledged('s', 3);
  reader.reconnect('s');
  assert.deepEqual(sent, [3, 3]);
});

test('已上翻时保持候选，不发送；滚到末尾后才确认', () => {
  let atEnd = false;
  resetUnreadState();
  const sent: number[] = [];
  const reader = createSessionReadConfirmer({ send: (_id, version) => sent.push(version), isEligible: () => atEnd });
  reader.presented('s', 11);
  assert.deepEqual(sent, []);
  atEnd = true;
  reader.presented('s', 11);
  assert.deepEqual(sent, [11]);
});

test('断线恢复时不可发送则保留补发标记，回到可见前台后重发', () => {
  let eligible = true;
  resetUnreadState();
  const sent: number[] = [];
  const reader = createSessionReadConfirmer({ send: (_id, version) => sent.push(version), isEligible: () => eligible });
  reader.presented('s', 17);
  eligible = false;
  reader.reconnect('s');
  assert.deepEqual(sent, [17]);
  eligible = true;
  reader.retry('s');
  assert.deepEqual(sent, [17, 17]);
});

test('有未读的同版缓存可以直接复用，旧版缓存不能冒领通知', () => {
  const meta = { id: 's', agent: 'codex', hasUnread: true, updated: 'now', notificationVersion: 3 };
  const entry = { version: 'now', contentAuthority: 'authoritative' as const, weight: 0, lastUsed: 0,
    snapshot: { sessionId: 's', messages: [], authoritative: true, historyPending: true } };
  assert.equal(assessSessionCache(entry, meta).disposition, 'weak');
  assert.equal(assessSessionCache({ ...entry, snapshot: { ...entry.snapshot, notificationVersion: 3 } }, meta).disposition, 'strong');
});

/** 用可控 RAF 验证阅读候选必须跨帧保持同一视图与稳定底部几何。 */
function withReadPresentationHarness(run: (harness: {
  emitPresented(version: number): void;
  emitViewChanging(): void;
  scroll(): void;
  frame(): void;
  root: { scrollTop: number; scrollHeight: number; clientHeight: number; dataset: Record<string, string> };
  sent: number[];
  lifecycle: ReturnType<typeof createSessionReadPresentationLifecycle>;
}) => void) {
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const listeners = new Map<string, (event: any) => void>();
  const scrollListeners = new Map<string, () => void>();
  const frames = new Map<number, FrameRequestCallback>();
  let nextHandle = 1;
  const fakeDocument = {
    addEventListener: (name: string, listener: (event: any) => void) => listeners.set(name, listener),
    removeEventListener: (name: string) => listeners.delete(name),
  };
  const fakeWindow = {
    addEventListener: (name: string, listener: () => void) => listeners.set(`window:${name}`, listener),
    removeEventListener: (name: string) => listeners.delete(`window:${name}`),
  };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDocument });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
  const root = { scrollTop: 500, scrollHeight: 1000, clientHeight: 500,
    dataset: { renderSessionId: 's', renderComplete: 'true', sessionPresentationRevision: '7' },
    addEventListener: (name: string, listener: () => void) => scrollListeners.set(name, listener),
    removeEventListener: (name: string) => scrollListeners.delete(name),
  };
  const sent: number[] = [];
  const lifecycle = createSessionReadPresentationLifecycle({ send: (_id, version) => sent.push(version),
    getCurrentSessionId: () => 's', getRoot: () => root as unknown as HTMLElement,
    isVisibleAndFocused: () => true,
    requestFrame: callback => { const handle = nextHandle++; frames.set(handle, callback); return handle; },
    cancelFrame: handle => frames.delete(handle),
  });
  try {
    run({ emitPresented: version => listeners.get('webcoding-session-notification-presented')!({ detail: {
      sessionId: 's', notificationVersion: version, presentationRevision: 7,
    } }),
    emitViewChanging: () => listeners.get('webcoding-session-view-changing')!({}),
    scroll: () => scrollListeners.get('scroll')!(),
    frame: () => { const next = frames.entries().next().value as [number, FrameRequestCallback] | undefined;
      if (next) { frames.delete(next[0]); next[1](0); } },
    root, sent, lifecycle });
  } finally {
    lifecycle.dispose();
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else delete (globalThis as any).document;
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete (globalThis as any).window;
  }
}

test('瞬时贴底跨帧离开底部不会确认阅读', () => {
  resetUnreadState();
  withReadPresentationHarness(({ emitPresented, frame, root, sent }) => {
    emitPresented(21);
    frame(); // 首次采样贴底
    root.scrollTop = 300;
    frame(); // 确认帧已上翻
    assert.deepEqual(sent, []);
  });
});

test('稳定贴底只确认一次，重连后也必须重新经过稳定检查', () => {
  resetUnreadState();
  withReadPresentationHarness(({ emitPresented, frame, lifecycle, root, scroll, sent }) => {
    emitPresented(22); frame(); frame();
    assert.deepEqual(sent, [22]);
    root.scrollTop = 300;
    lifecycle.reconnect('s');
    assert.deepEqual(sent, [22], '重连不能直接绕过可见位置校验');
    root.scrollTop = 500;
    scroll(); frame(); frame();
    assert.deepEqual(sent, [22, 22]);
  });
});

test('切换会话使已排队的阅读确认帧失效', () => {
  resetUnreadState();
  withReadPresentationHarness(({ emitPresented, emitViewChanging, frame, sent }) => {
    emitPresented(23); frame();
    emitViewChanging(); frame();
    assert.deepEqual(sent, []);
  });
});
