import assert from 'node:assert/strict';
import test from 'node:test';

function installBrowserMocks() {
  const values = new Map<string, string>();
  const sent: any[] = [];
  const classList = {
    add() {}, remove() {}, toggle() {}, contains() { return false; },
  };
  const messages: any = {
    innerHTML: '<div>会话内容</div>', scrollTop: 480, scrollHeight: 0, clientHeight: 0,
    dataset: {}, children: [], classList, querySelectorAll: () => [], querySelector: () => null,
    getAttribute(name: string) {
      const key = name.replace(/^data-/, '').replace(/-([a-z])/g, (_match: string, letter: string) => letter.toUpperCase());
      return this.dataset[key] ?? null;
    },
  };
  const input: any = { value: '未发送的草稿', disabled: false };
  const title: any = { textContent: '运行中的会话' };
  const mode: any = { value: 'plan', disabled: false };
  const sendButton: any = { hidden: false, disabled: false };
  const abortButton: any = { hidden: false, disabled: false };
  const badge: any = { hidden: false, textContent: '2' };
  const elements: Record<string, any> = {
    messages, 'msg-input': input, 'chat-title': title, 'mode-select': mode,
    'send-btn': sendButton, 'abort-btn': abortButton, 'git-badge': badge,
  };
  const documentMock: any = {
    body: { classList, appendChild() {}, removeChild() {} },
    documentElement: { dataset: {}, style: { setProperty() {} } },
    activeElement: null,
    getElementById: (id: string) => elements[id] || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    dispatchEvent: () => true,
    addEventListener() {}, removeEventListener() {},
  };
  const url = { href: 'http://localhost:8001/?session=deep-link', search: '?session=deep-link' };
  const windowMock: any = {
    location: url,
    history: { replaceState(_state: unknown, _title: string, next: string) {
      const parsed = new URL(next);
      url.href = parsed.href;
      url.search = parsed.search;
    } },
  };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: documentMock });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: windowMock });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: url });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, String(value)),
    removeItem: (key: string) => values.delete(key), clear: () => values.clear(),
  } });
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: class { static OPEN = 1; static CONNECTING = 0; } });
  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: class HTMLElement {} });
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: (callback: FrameRequestCallback) => { callback(0); return 1; } });
  Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: class {
    type: string; detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) { this.type = type; this.detail = init?.detail; }
  } });
  return { values, sent, messages, input, title, mode, sendButton, abortButton, badge };
}

test('显式返回首页保留草稿并抑制旧恢复，主动选会话后恢复导航', async () => {
  const browser = installBrowserMocks();
  const { setupSessionManager, restoreInitialSession, openSession, returnToHomeView, getSessionViewTarget,
    requiresSessionBeforeMessageSubmit, applySessionSnapshot } = await import('../../src/session/manager');
  const { sessionState, composeState, connectionState } = await import('../../src/state');
  const { createMessageFingerprints } = await import('../../src/ui/chat/render-performance-policy');
  const bookmarkMessages = [{ role: 'user', content: '原始消息', clientMessageId: 'bookmark-message' }];
  const bookmarkKey = createMessageFingerprints(bookmarkMessages).snapshotKey;
  const callbacks = { closedSidebar: 0, closedGit: 0, attachmentRenders: 0, highlighted: 0, welcomeAgent: '' };
  const socket = { readyState: 1, send: (data: string) => browser.sent.push(JSON.parse(data)) };

  setupSessionManager({
    updateCwdBadge() {}, renderWorkspaceInsights() {}, updateAgentScopedUI() {},
    setSelectedAgent() {}, setCurrentAgent() {}, getSavedModeForAgent: () => 'yolo',
    renderMessages: (messages: any[], options: any = {}) => {
      browser.messages.dataset.renderSnapshotKey = options.snapshotKey || '';
      browser.messages.dataset.renderMessageCount = String(messages.length);
      browser.messages.dataset.renderLastIdentity = String(messages[messages.length - 1]?.clientMessageId || '');
    }, ensureStreamingPlaceholderVisible() {},
    renderPendingAttachments: () => { callbacks.attachmentRenders += 1; },
    highlightActiveSession: () => { callbacks.highlighted += 1; }, renderSessionList() {},
    closeSidebar: () => { callbacks.closedSidebar += 1; }, closeGitPanel: () => { callbacks.closedGit += 1; },
    scrollToBottom() {}, buildWelcomeMarkup: (agent) => { callbacks.welcomeAgent = agent; return '<div>项目首页</div>'; },
    setStatsDisplay() {}, getVisibleSessions: () => sessionState.sessions,
    getSessionUpdatedTimestamp: (session) => Number(session.updated) || 0,
    incrementRenderEpoch() {}, clearPreviewCode() {}, getSelectedAgent: () => 'codex',
  } as any);

  connectionState.ws = socket as any;
  sessionState.sessions = [
    { id: 'deep-link', title: '深链会话', agent: 'codex', updated: 3, hasUnread: false, isRunning: false },
    { id: 'stale-last', title: '旧恢复会话', agent: 'codex', updated: 2 },
    { id: 'picked', title: '主动选择', agent: 'codex', updated: 1 },
  ] as any;
  browser.values.set('webcoding-session', 'stale-last');

  // 初次打开仍优先遵守深链接；首页意图只能由显式导航写入。
  restoreInitialSession('codex');
  assert.equal(getSessionViewTarget(), 'deep-link');
  sessionState.currentSessionId = 'deep-link';
  sessionState.currentAgent = 'codex';
  sessionState.currentCwd = '/tmp/project';
  sessionState.currentSessionRunning = true;
  sessionState.sessionCache.set('deep-link', { snapshot: {
    sessionId: 'deep-link', title: '深链会话', agent: 'codex', complete: true, messages: bookmarkMessages,
  }, version: 3, contentAuthority: 'authoritative', weight: 1, lastUsed: 1 } as any);
  browser.messages.scrollTop = 620;
  browser.messages.scrollHeight = 1200;
  browser.messages.dataset.renderSnapshotKey = bookmarkKey;
  browser.messages.dataset.renderMessageCount = String(bookmarkMessages.length);
  browser.messages.dataset.renderLastIdentity = 'bookmark-message';
  composeState.isGenerating = true;
  composeState.pendingAttachments = [{ id: 'ready', filename: 'ready.txt' }] as any;
  composeState.uploadingAttachments = [{ id: 'uploading', filename: 'uploading.png' }] as any;
  const readyAttachments = composeState.pendingAttachments;
  const uploadingAttachments = composeState.uploadingAttachments;
  assert.equal(sessionState.activeSessionLoad?.sessionId, 'deep-link', '深链接加载具有可取消的活动身份');

  returnToHomeView();

  assert.equal(sessionState.currentSessionId, null, '首页没有选中的会话');
  assert.equal(getSessionViewTarget(), null, '原会话订阅目标已解除');
  assert.equal(sessionState.activeSessionLoad, null, '原会话加载不再拥有视图');
  assert.equal(new URL((globalThis as any).window.location.href).searchParams.has('session'), false, '清除当前会话 URL');
  assert.equal(browser.messages.scrollTop, 0, '首页消息区从顶部开始');
  assert.equal(browser.title.textContent, '首页', '聊天标题标明首页');
  assert.equal(browser.messages.innerHTML, '<div>项目首页</div>');
  assert.equal(browser.input.value, '未发送的草稿');
  assert.equal(composeState.pendingAttachments, readyAttachments, '待发送附件仍保留原状态');
  assert.equal(composeState.uploadingAttachments, uploadingAttachments, '上传中的附件仍保留原状态');
  assert.equal(requiresSessionBeforeMessageSubmit(), true, '显式首页要求先选中会话，不能把草稿提交到空 sessionId');
  assert.equal(callbacks.attachmentRenders, 1, '返回首页后刷新附件显示');
  assert.equal(callbacks.closedSidebar, 1, '手机侧栏关闭');
  assert.equal(callbacks.closedGit, 1, 'Git 面板关闭');
  assert.ok(browser.sent.some((message) => message.type === 'detach_view' && message.sessionId === 'deep-link'));
  assert.equal(browser.sent.some((message) => /stop|abort/i.test(message.type || '')), false, '返回首页不会发送停止任务命令');

  openSession('stale-last', { forceSync: true, context: { reason: 'reconnect_resync' } });
  assert.equal(getSessionViewTarget(), null, '首页意图会拦截迟到的自动重连恢复');
  restoreInitialSession('codex');
  assert.equal(sessionState.currentSessionId, null, '迟到的初始恢复不会离开用户选择的首页');
  assert.equal(getSessionViewTarget(), null);

  openSession('deep-link');
  assert.equal(browser.messages.scrollTop, 620, '回首页后重开未变化会话恢复最新阅读位置');

  returnToHomeView();
  browser.messages.scrollHeight = 1200;
  sessionState.sessionCache.get('deep-link')!.snapshot.messages = [
    { role: 'user', content: '已经变化的消息', clientMessageId: 'bookmark-message' },
  ];
  openSession('deep-link');
  assert.equal(browser.messages.scrollTop, 0, '内容指纹变化时不恢复过期书签');
  returnToHomeView();

  openSession('picked');
  assert.equal(getSessionViewTarget(), 'picked', '普通打开入口（包括通知回跳）会清除首页意图并正常打开');
  assert.equal(requiresSessionBeforeMessageSubmit(), true, '会话加载尚未落定时仍不能无归属发送');
  applySessionSnapshot({ sessionId: 'picked', agent: 'codex', title: '主动选择', isRunning: false, messages: [] }, { immediate: true });
  assert.equal(requiresSessionBeforeMessageSubmit(), false, '所选会话快照应用后恢复正常发送');
  assert.equal(callbacks.highlighted >= 1, true, '返回首页更新侧栏当前高亮');
});
