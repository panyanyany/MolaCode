import assert from 'node:assert/strict';
import test from 'node:test';


function installBrowserMocks() {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'document', {
    value: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      dispatchEvent: () => true,
      addEventListener: () => {},
      removeEventListener: () => {},
      activeElement: null,
      readyState: 'complete',
      body: { appendChild: () => {}, removeChild: () => {} },
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
      setItem: (key: string, value: string) => storage.set(key, String(value)),
      removeItem: (key: string) => storage.delete(key),
      clear: () => storage.clear(),
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'location', {
    value: { protocol: 'http:', host: 'localhost' },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    value: (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'CustomEvent', {
    value: class CustomEventMock {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    configurable: true,
  });
}

function createMessagesElement(options: {
  renderSnapshotKey: string;
  childCount: number;
  lastIdentity: string;
}): HTMLElement {
  const children = Array.from({ length: options.childCount }, () => ({
    getAttribute: (name: string) => (name === 'data-message-identity' ? options.lastIdentity : null),
  }) as HTMLElement);
  return {
    getAttribute: (name: string) => (name === 'data-render-snapshot-key' ? options.renderSnapshotKey : null),
    children,
    lastElementChild: children[children.length - 1],
  } as unknown as HTMLElement;
}

test('缓存消息内容变化后不沿用旧滚动书签', async () => {
  installBrowserMocks();
  const { shouldRestoreSessionScrollBookmark } = await import('../../src/session/scroll-bookmark');

  const bookmark = {
    bottomOffset: 360,
    renderSnapshotKey: 'messages-v1',
    childCount: 12,
    lastIdentity: 'assistant-1',
  };
  const unchanged = createMessagesElement({
    renderSnapshotKey: 'messages-v1',
    childCount: 12,
    lastIdentity: 'assistant-1',
  });
  const changed = createMessagesElement({
    renderSnapshotKey: 'messages-v2',
    childCount: 13,
    lastIdentity: 'assistant-2',
  });

  assert.equal(shouldRestoreSessionScrollBookmark(bookmark, unchanged), true);
  assert.equal(shouldRestoreSessionScrollBookmark(bookmark, changed), false);
});
