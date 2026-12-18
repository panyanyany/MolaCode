import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupSessions } from '../../srv/sessions';
import { SIDEBAR_SORT_STORAGE_KEY } from '../../src/ui/sidebar-ordering';

function createSessionFlagHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-session-flag-'));
  const sessionsDir = path.join(root, 'sessions');
  const attachmentsDir = path.join(root, 'attachments');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const sender = { id: 'client-sender' };
  const otherClient = { id: 'client-other' };
  const sentMessages: Array<{ client: unknown; message: any }> = [];
  const projects = [{ id: 'project-1', name: 'Project 1', path: '/tmp/project-1' }];
  const sessionListCache = { sessions: [], expiresAt: 0 };

  const handlers = setupSessions({
    attachmentsDir,
    sessionsDir,
    activeProcesses: new Map(),
    sessionListCache,
    wsSessionMap: new Map(),
    loadProjectsConfig: () => ({ projects }),
    sessionListCacheTtlMs: 0,
    initialHistoryCount: 50,
    preloadPreviewMessageCount: 20,
    historyChunkSize: 50,
    historyChunkBufferLimit: 200,
    historyChunkRetryMs: 100,
    normalizeAgent: (agent: unknown) => String(agent || 'claude'),
    normalizeProjectPathKey: (value: unknown) => String(value || ''),
    buildSessionModelMeta: () => ({}),
    resolveSessionDisplayModel: () => '',
    writeJsonAtomic: (filePath: string, value: unknown) => fs.writeFileSync(filePath, JSON.stringify(value, null, 2)),
    getAuthenticatedClients: () => [sender, otherClient],
    wsSend: (client: unknown, message: unknown) => sentMessages.push({ client, message }),
    promoteProjectToFront: () => true,
  });

  return { root, sessionsDir, sender, otherClient, sentMessages, handlers };
}

test('会话旗子标记落盘、不刷新 updated、广播全端并进入列表投影', () => {
  const { root, sessionsDir, sender, otherClient, sentMessages, handlers } = createSessionFlagHarness();
  try {
    const originalUpdated = '2026-01-02T03:04:05.000Z';
    fs.writeFileSync(path.join(sessionsDir, 'flag-1.json'), JSON.stringify({
      id: 'flag-1',
      title: '测试会话',
      agent: 'codex',
      updated: originalUpdated,
      messages: [],
    }, null, 2));

    handlers.handleSetSessionFlagged(sender, 'flag-1', true);
    assert.equal(handlers.loadSession('flag-1')?.flagged, true);
    assert.equal(handlers.loadSession('flag-1')?.updated, originalUpdated);
    assert.equal(handlers.getSessionListSnapshot({ forceRefresh: true }).find((s: any) => s.id === 'flag-1')?.flagged, true);
    assert.deepEqual(sentMessages, [
      { client: sender, message: { type: 'session_flagged', sessionId: 'flag-1', flagged: true } },
      { client: otherClient, message: { type: 'session_flagged', sessionId: 'flag-1', flagged: true } },
    ]);

    sentMessages.length = 0;
    handlers.handleSetSessionFlagged(sender, 'flag-1', false);
    assert.equal(handlers.loadSession('flag-1')?.flagged, undefined);
    assert.equal(handlers.loadSession('flag-1')?.updated, originalUpdated);
    assert.equal(handlers.getSessionListSnapshot({ forceRefresh: true }).find((s: any) => s.id === 'flag-1')?.flagged, false);
    assert.deepEqual(sentMessages, [
      { client: sender, message: { type: 'session_flagged', sessionId: 'flag-1', flagged: false } },
      { client: otherClient, message: { type: 'session_flagged', sessionId: 'flag-1', flagged: false } },
    ]);

    // 非法输入（含路径穿越/空白字符）、非布尔参数或不存在会话不得写入、误改同名清洗目标或广播。
    sentMessages.length = 0;
    handlers.handleSetSessionFlagged(sender, 'missing-session', true);
    handlers.handleSetSessionFlagged(sender, '../flag-1', true);
    handlers.handleSetSessionFlagged(sender, 'flag 1', true);
    handlers.handleSetSessionFlagged(sender, 'flag-1', 'yes');
    assert.equal(handlers.loadSession('flag-1')?.flagged, undefined);
    assert.deepEqual(sentMessages, []);
  } finally {
    handlers.sessionStore.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('并发回合全量 saveSession 不会覆盖最新 flagged 标记状态', () => {
  const { root, sessionsDir, sender, handlers } = createSessionFlagHarness();
  try {
    fs.writeFileSync(path.join(sessionsDir, 'concurrent-flag.json'), JSON.stringify({
      id: 'concurrent-flag',
      title: '运行中会话',
      agent: 'codex',
      updated: '2026-01-02T03:04:05.000Z',
      messages: [{ role: 'user', content: 'hi' }],
    }, null, 2));

    // 回合开始持有旧快照（未标记）。
    const staleBeforeFlag = handlers.loadSession('concurrent-flag')!;
    assert.equal(staleBeforeFlag.flagged, undefined);

    // 运行期间用户打标。
    handlers.handleSetSessionFlagged(sender, 'concurrent-flag', true);
    assert.equal(handlers.loadSession('concurrent-flag')?.flagged, true);

    // 回合结束全量写回旧快照与新消息，数据库中的 flagged=true 必须保留。
    staleBeforeFlag.messages.push({ role: 'assistant', content: 'done' });
    handlers.saveSession(staleBeforeFlag);
    const afterAddTurn = handlers.loadSession('concurrent-flag')!;
    assert.equal(afterAddTurn.flagged, true);
    assert.equal(afterAddTurn.messages.length, 2);

    // 反向场景：持有已标记快照，期间用户取消标记，回合结束回写后仍保持未标记。
    const staleBeforeUnflag = handlers.loadSession('concurrent-flag')!;
    assert.equal(staleBeforeUnflag.flagged, true);
    handlers.handleSetSessionFlagged(sender, 'concurrent-flag', false);
    staleBeforeUnflag.messages.push({ role: 'assistant', content: 'done 2' });
    handlers.saveSession(staleBeforeUnflag);
    const afterClearTurn = handlers.loadSession('concurrent-flag')!;
    assert.equal(afterClearTurn.flagged, undefined);
    assert.equal(afterClearTurn.messages.length, 3);
  } finally {
    handlers.sessionStore.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('侧边栏按模式切换项目置顶菜单、显示图钉，并支持会话旗子标记与 WS 同步', async () => {
  class MockElement {
    children: MockElement[] = [];
    parentNode: MockElement | null = null;
    className = '';
    dataset: Record<string, string> = {};
    style: Record<string, string> = {};
    scrollTop = 0;
    textContent = '';
    private _innerHTML = '';
    get innerHTML() { return this._innerHTML; }
    set innerHTML(value: string) {
      this._innerHTML = String(value);
      if (value === '') this.children = [];
    }
    title = '';
    type = '';
    disabled = false;
    hidden = false;
    tabIndex = 0;
    focused = false;
    attributes = new Map<string, string>();
    listeners = new Map<string, Array<(event: any) => void>>();
    classList = {
      add: (...names: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const name of names) set.add(name);
        this.className = Array.from(set).join(' ');
      },
      remove: (...names: string[]) => {
        const removeSet = new Set(names);
        this.className = this.className.split(/\s+/).filter(Boolean).filter(name => !removeSet.has(name)).join(' ');
      },
      contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name),
      toggle: (name: string, force?: boolean) => {
        const has = this.classList.contains(name);
        const next = force === undefined ? !has : Boolean(force);
        if (next) this.classList.add(name);
        else this.classList.remove(name);
        return next;
      },
    };
    constructor(public tagName: string) {}
    appendChild(child: MockElement) {
      if (child.tagName === 'fragment') {
        for (const item of child.children) {
          item.parentNode = this;
          this.children.push(item);
        }
        child.children = [];
        return child;
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    prepend(child: MockElement) {
      child.parentNode = this;
      this.children.unshift(child);
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter(c => c !== this);
      this.parentNode = null;
    }
    contains(target: unknown): boolean {
      if (target === this) return true;
      return this.children.some(child => child.contains(target));
    }
    getBoundingClientRect() {
      return { left: 100, right: 260, top: 100, bottom: 120, width: 160, height: 20 };
    }
    get offsetWidth() { return 160; }
    get offsetHeight() { return 120; }
    get childElementCount() { return this.children.length; }
    focus() { this.focused = true; }
    private matchesSimpleSelector(selector: string): boolean {
      return selector.startsWith('.')
        ? selector.slice(1).split('.').every(cls => this.classList.contains(cls))
        : this.tagName.toLowerCase() === selector.toLowerCase();
    }
    closest(selector: string): MockElement | null {
      let current: MockElement | null = this;
      while (current) {
        if (current.matchesSimpleSelector(selector)) return current;
        current = current.parentNode;
      }
      return null;
    }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    removeAttribute(name: string) { this.attributes.delete(name); }
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    addEventListener(name: string, listener: (event: any) => void) {
      const list = this.listeners.get(name) || [];
      list.push(listener);
      this.listeners.set(name, list);
    }
    click() {
      for (const listener of this.listeners.get('click') || []) listener({ target: this, stopPropagation() {} });
    }
    querySelectorAll(selector: string): MockElement[] {
      const matches = (el: MockElement) => selector.startsWith('.')
        ? selector.slice(1).split('.').every(cls => el.classList.contains(cls))
        : el.tagName.toLowerCase() === selector.toLowerCase();
      const result: MockElement[] = [];
      for (const child of this.children) {
        if (matches(child)) result.push(child);
        result.push(...child.querySelectorAll(selector));
      }
      return result;
    }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  }

  const keys = ['localStorage', 'location', 'document', 'window', 'Element', 'CustomEvent', 'WebSocket'];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const storage = new Map<string, string>();
  const listEl = new MockElement('div');
  const bodyEl = new MockElement('body');
  const chatTitleEl = new MockElement('div');

  try {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, String(value)); },
        removeItem: (key: string) => { storage.delete(key); },
      },
    });
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: 'localhost' } });
    Object.defineProperty(globalThis, 'Element', { configurable: true, value: MockElement });
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: class { constructor(public type: string) {} } });
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: { OPEN: 1 } });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { innerHeight: 900, addEventListener() {}, matchMedia: () => ({ matches: false }) },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        readyState: 'loading',
        body: bodyEl,
        documentElement: { dataset: { theme: 'molacode' }, style: { setProperty() {}, removeProperty() {} } },
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {},
        getElementById: (id: string) => id === 'session-list' ? listEl : (id === 'chat-title' ? chatTitleEl : null),
        querySelector: (selector: string) => bodyEl.querySelector(selector),
        querySelectorAll: (selector: string) => [...listEl.querySelectorAll(selector), ...bodyEl.querySelectorAll(selector)],
        createElement: (tag: string) => new MockElement(tag),
        createDocumentFragment: () => new MockElement('fragment'),
      },
    });

    const { connectionState, sessionState } = await import('../../src/state');
    const sidebar = await import('../../src/ui/sidebar');
    const { setupMessageHandlers, handleServerMessage } = await import('../../src/ws/handlers');

    const sent: any[] = [];
    const prevWs = connectionState.ws;
    const prevSessions = sessionState.sessions;
    const prevCache = new Map(sessionState.sessionCache);
    connectionState.ws = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) } as unknown as WebSocket;

    const projects = [
      { id: 'proj-a', name: 'Alpha', path: '/tmp/a', sortPriority: 100, pinned: true, pinnedAt: 100 },
      { id: 'proj-b', name: 'Beta', path: '/tmp/b', sortPriority: 10 },
    ];
    sessionState.sessions = [
      { id: 'sess-1', projectId: 'proj-a', title: 'Alpha Session', agent: 'codex', flagged: false, updated: '2026-01-01T00:00:00Z' },
      { id: 'sess-2', projectId: 'proj-b', title: 'Beta Session', agent: 'codex', flagged: true, updated: '2026-02-01T00:00:00Z' },
    ];
    sessionState.sessionCache.set('sess-1', {
      snapshot: { sessionId: 'sess-1', agent: 'codex', messages: [], updated: '2026-01-01T00:00:00Z' },
      version: '2026-01-01T00:00:00Z',
      contentAuthority: 'authoritative',
      weight: 100,
      lastUsed: Date.now(),
      etag: '"preserve-etag"',
    });

    try {
      setupMessageHandlers({
        sessionState,
        chatTitle: chatTitleEl as unknown as HTMLElement,
        renderSessionList: sidebar.renderSessionList,
      } as Parameters<typeof setupMessageHandlers>[0]);
      sidebar.setupSidebarHandlers({
        getProjects: () => projects,
        getVisibleSessions: () => sessionState.sessions,
        getSelectedAgent: () => 'codex',
        getSavedModeForAgent: () => 'yolo',
        getSkipDeleteConfirm: () => false,
        setPendingProjectSaveCallback: () => {},
        openSession: () => {},
        resetChatView: () => {},
        renderWorkspaceInsights: () => {},
        showDeleteConfirm: () => {},
        exportSession: () => {},
      });

      // 1. 默认排序：保留「排在最前」，不显示项目图钉，但会话旗子正常显示。
      storage.set(SIDEBAR_SORT_STORAGE_KEY, 'default');
      sidebar.renderSessionList();
      assert.equal(listEl.querySelectorAll('.project-group-pin').length, 0);
      assert.equal(listEl.querySelectorAll('.session-item').filter(row => row.querySelector('.session-item-flag')).length, 1);

      // 项目头从组内全部会话派生旗子数，折叠后仍保留可见标记。
      let projectB = listEl.querySelectorAll('.project-group').find(el => el.dataset.projectId === 'proj-b')!;
      let projectFlag = projectB.querySelector('.project-group-flag');
      assert.ok(projectFlag);
      assert.equal(projectFlag.title, '该项目有 1 个已标记会话');
      assert.equal(projectB.querySelector('.project-group-header')!.getAttribute('role'), 'group');
      assert.equal(projectB.querySelector('.project-group-header')!.getAttribute('aria-label'), 'Beta，1 个会话，该项目有 1 个已标记会话');
      let collapseButton = projectB.querySelector('.project-group-chevron')!;
      assert.equal(collapseButton.tagName, 'button');
      assert.equal(collapseButton.type, 'button');
      assert.equal(collapseButton.getAttribute('aria-expanded'), 'true');
      assert.equal(collapseButton.getAttribute('aria-label'), '收起项目：Beta');
      const activateCollapseButton = () => {
        const header = projectB.querySelector('.project-group-header')!;
        for (const listener of header.listeners.get('click') || []) listener({ target: collapseButton, stopPropagation() {} });
      };
      activateCollapseButton();
      projectB = listEl.querySelectorAll('.project-group').find(el => el.dataset.projectId === 'proj-b')!;
      assert.ok(projectB.querySelector('.project-group-flag'));
      assert.equal(projectB.querySelector('.session-item'), null);
      collapseButton = projectB.querySelector('.project-group-chevron')!;
      assert.equal(collapseButton.getAttribute('aria-expanded'), 'false');
      assert.equal(collapseButton.getAttribute('aria-label'), '展开项目：Beta');
      assert.equal(collapseButton.focused, true);
      activateCollapseButton();
      projectB = listEl.querySelectorAll('.project-group').find(el => el.dataset.projectId === 'proj-b')!;
      assert.equal(projectB.querySelector('.session-item')?.dataset.id, 'sess-2');
      assert.equal(projectB.querySelector('.project-group-chevron')!.focused, true);

      const groupA = listEl.querySelectorAll('.project-group').find(el => el.dataset.projectId === 'proj-a')!;
      groupA.querySelector('.project-group-more-btn')!.click();
      let ctxMenuItems = bodyEl.querySelector('.sidebar-ctx-menu')!.querySelectorAll('.sidebar-ctx-menu-item');
      assert.equal(ctxMenuItems[1].textContent, '⇧ 排在最前');
      ctxMenuItems[1].click();
      assert.deepEqual(sent.at(-1), { type: 'move_project_to_front', projectId: 'proj-a' });

      // 2. 按更新时间排序：置顶项目排前、显示图钉，且菜单改为「📌 取消置顶 / 📌 置顶」。
      storage.set(SIDEBAR_SORT_STORAGE_KEY, 'updated');
      sidebar.renderSessionList();
      assert.deepEqual(
        listEl.querySelectorAll('.project-group').map(el => el.dataset.projectId),
        ['proj-a', 'proj-b'],
      );
      assert.equal(listEl.querySelectorAll('.project-group-pin').length, 1);

      listEl.querySelectorAll('.project-group').find(el => el.dataset.projectId === 'proj-a')!
        .querySelector('.project-group-more-btn')!.click();
      ctxMenuItems = bodyEl.querySelector('.sidebar-ctx-menu')!.querySelectorAll('.sidebar-ctx-menu-item');
      assert.equal(ctxMenuItems[1].textContent, '📌 取消置顶');
      ctxMenuItems[1].click();
      assert.deepEqual(sent.at(-1), { type: 'set_project_pinned', projectId: 'proj-a', pinned: false });

      listEl.querySelectorAll('.project-group').find(el => el.dataset.projectId === 'proj-b')!
        .querySelector('.project-group-more-btn')!.click();
      ctxMenuItems = bodyEl.querySelector('.sidebar-ctx-menu')!.querySelectorAll('.sidebar-ctx-menu-item');
      assert.equal(ctxMenuItems[1].textContent, '📌 置顶');
      ctxMenuItems[1].click();
      assert.deepEqual(sent.at(-1), { type: 'set_project_pinned', projectId: 'proj-b', pinned: true });

      // 3. 会话菜单：首项展示「⚑ 标记 / ⚑ 取消标记」，并能响应 session_flagged 同步重绘。
      const row1 = listEl.querySelectorAll('.session-item').find(el => el.dataset.id === 'sess-1')!;
      assert.equal(row1.querySelector('.session-item-flag'), null);
      row1.querySelector('.session-item-more-btn')!.click();
      ctxMenuItems = bodyEl.querySelector('.sidebar-ctx-menu')!.querySelectorAll('.sidebar-ctx-menu-item');
      assert.equal(ctxMenuItems[0].textContent, '⚑ 标记');
      ctxMenuItems[0].click();
      assert.deepEqual(sent.at(-1), { type: 'set_session_flagged', sessionId: 'sess-1', flagged: true });

      handleServerMessage({ type: 'session_flagged', sessionId: 'sess-1', flagged: true });
      // 同步旗子标记不得清除正文缓存的 HTTP ETag。
      assert.equal(sessionState.sessionCache.get('sess-1')?.etag, '"preserve-etag"');
      const row1AfterFlag = listEl.querySelectorAll('.session-item').find(el => el.dataset.id === 'sess-1')!;
      assert.ok(row1AfterFlag.querySelector('.session-item-flag'));
      assert.equal(row1AfterFlag.dataset.flagged, '1');
      assert.equal(row1AfterFlag.getAttribute('aria-label'), '会话: Alpha Session（已标记）');
      row1AfterFlag.querySelector('.session-item-more-btn')!.click();
      ctxMenuItems = bodyEl.querySelector('.sidebar-ctx-menu')!.querySelectorAll('.sidebar-ctx-menu-item');
      assert.equal(ctxMenuItems[0].textContent, '⚑ 取消标记');

      handleServerMessage({ type: 'session_flagged', sessionId: 'sess-2', flagged: false });
      const row2AfterUnflag = listEl.querySelectorAll('.session-item').find(el => el.dataset.id === 'sess-2')!;
      assert.equal(row2AfterUnflag.querySelector('.session-item-flag'), null);
      assert.equal(row2AfterUnflag.dataset.flagged, '0');
      assert.equal(row2AfterUnflag.getAttribute('aria-label'), '会话: Beta Session');
      projectB = listEl.querySelectorAll('.project-group').find(el => el.dataset.projectId === 'proj-b')!;
      assert.equal(projectB.querySelector('.project-group-flag'), null);

      handleServerMessage({ type: 'session_flagged', sessionId: 'sess-1', flagged: true });
      const projectA = listEl.querySelectorAll('.project-group').find(el => el.dataset.projectId === 'proj-a')!;
      assert.equal(projectA.querySelector('.project-group-flag')!.title, '该项目有 1 个已标记会话');
      sessionState.sessions = [...sessionState.sessions, {
        id: 'sess-3', projectId: 'proj-a', title: 'Another flagged session', agent: 'codex', flagged: true,
      }];
      sidebar.renderSessionList();
      const projectAWithTwoFlags = listEl.querySelectorAll('.project-group').find(el => el.dataset.projectId === 'proj-a')!;
      assert.equal(projectAWithTwoFlags.querySelector('.project-group-flag')!.title, '该项目有 2 个已标记会话');
      assert.equal(projectAWithTwoFlags.querySelector('.project-group-header')!.getAttribute('aria-label'), 'Alpha，2 个会话，该项目有 2 个已标记会话，已置顶');
      sessionState.sessions = sessionState.sessions.filter(session => session.id !== 'sess-1');
      sidebar.renderSessionList();
      const projectAAfterDelete = listEl.querySelectorAll('.project-group').find(el => el.dataset.projectId === 'proj-a')!;
      assert.equal(projectAAfterDelete.querySelector('.project-group-flag')!.title, '该项目有 1 个已标记会话');
      sessionState.sessions = sessionState.sessions.filter(session => session.id !== 'sess-3');
      sidebar.renderSessionList();
      const projectAAfterLastDelete = listEl.querySelectorAll('.project-group').find(el => el.dataset.projectId === 'proj-a')!;
      assert.equal(projectAAfterLastDelete.querySelector('.project-group-flag'), null);
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 10));
      connectionState.ws = prevWs;
      sessionState.sessions = prevSessions;
      sessionState.sessionCache.clear();
      for (const [key, entry] of prevCache) sessionState.sessionCache.set(key, entry);
      bodyEl.querySelector('.sidebar-ctx-menu')?.remove();
    }
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
