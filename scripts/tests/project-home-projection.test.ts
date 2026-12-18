import assert from 'node:assert/strict';
import test from 'node:test';
import { buildProjectHomeMarkup } from '../../src/ui/project-home';

const projects = [
  { id: 'p-pin', name: '置顶 <项目>', path: '/workspace/long/path/pin', pinned: true },
  { id: 'p-flag', name: '标记项目', path: '/workspace/flag' },
  { id: 'p-empty', name: '空项目', path: '/workspace/empty', pinned: true },
];
const sessions = [
  { id: 's-old', projectId: 'p-pin', title: '旧会话', updated: '2026-01-01T00:00:00Z', flagged: false },
  { id: 's-flag-old', projectId: 'p-flag', title: '普通会话', updated: '2026-01-03T00:00:00Z', flagged: false },
  { id: 's-flag-new', projectId: 'p-flag', title: '关注 <会话>', updated: '2026-01-02T00:00:00Z', flagged: true },
];
const projectOf = (session: any, byId: Map<string, any>) => byId.get(session.projectId) || null;

test('首页按置顶和标记建立独立分区，展示项目会话数并优先显示标记会话', () => {
  const markup = buildProjectHomeMarkup({ projects, sessions, findProject: projectOf, expandedProjects: new Set() });
  assert.match(markup, /置顶项目/);
  assert.match(markup, /标记项目/);
  assert.match(markup, /置顶 &lt;项目&gt;/);
  assert.match(markup, /data-home-project-id="p-pin"[^>]*aria-expanded="false"/);
  assert.match(markup, /置顶 &lt;项目&gt;[^]*1 个会话/);
  assert.match(markup, /p-flag/);
  assert.match(markup, /p-empty/);
  assert.match(markup, /空项目/);
  assert.doesNotMatch(markup, /普通会话/);
  assert.doesNotMatch(markup, /关注会话/);
});

test('展开分区独立保留，展示无会话提示和标记优先顺序并转义长文本', () => {
  const expanded = new Set(['pinned:p-pin', 'pinned:p-empty', 'flagged:p-pin', 'flagged:p-flag']);
  const markup = buildProjectHomeMarkup({ projects, sessions, findProject: projectOf, expandedProjects: expanded });
  assert.match(markup, /class="project-home-empty-sessions">暂无会话/);
  const flaggedSection = markup.slice(markup.indexOf('aria-label="标记项目"'));
  assert.ok(flaggedSection.indexOf('关注 &lt;会话&gt;') < flaggedSection.indexOf('普通会话'));
  assert.match(markup, /aria-label="打开会话：关注 &lt;会话&gt;"/);
  assert.match(markup, /&lt;项目&gt;/);
  assert.match(markup, /title="\/workspace\/long\/path\/pin"/);
  assert.match(markup, /data-home-session-id="s-flag-new" data-home-parent-id="p-flag" data-home-section="flagged"/);
});

test('项目和会话按本轮汇总时间排序，时间并列保持输入顺序且更新时间每次渲染只读取固定次数', () => {
  const readCounts = new Map<string, number>();
  const countedSessions = [
    { id: 'a-old-flag', projectId: 'a', title: 'A 标记旧项', flagged: true, updated: '2026-04-01T00:00:00Z' },
    { id: 'a-new', projectId: 'a', title: 'A 新项', flagged: false, updated: '2026-04-03T00:00:00Z' },
    { id: 'a-old-flag-2', projectId: 'a', title: 'A 标记旧项二', flagged: true, updated: '2026-04-01T00:00:00Z' },
    { id: 'b-flag', projectId: 'b', title: 'B 标记项', flagged: true, updated: '2026-04-02T00:00:00Z' },
    { id: 'c-flag', projectId: 'c', title: 'C 标记项', flagged: true, updated: '2026-04-02T00:00:00Z' },
  ].map((source) => {
    readCounts.set(source.id, 0);
    return Object.defineProperty({ ...source }, 'updated', {
      enumerable: true,
      get() {
        readCounts.set(source.id, (readCounts.get(source.id) || 0) + 1);
        return source.updated;
      },
    });
  });
  const countedProjects = [
    { id: 'a', name: 'A', pinned: true }, { id: 'b', name: 'B', pinned: true }, { id: 'c', name: 'C', pinned: true },
  ];
  const expandedProjects = new Set(['pinned:a', 'pinned:b', 'pinned:c', 'flagged:a', 'flagged:b', 'flagged:c']);
  const markup = buildProjectHomeMarkup({
    projects: countedProjects,
    sessions: countedSessions,
    findProject: projectOf,
    expandedProjects,
  });

  const pinned = markup.slice(markup.indexOf('aria-label="置顶项目"'), markup.indexOf('aria-label="标记项目"'));
  const flagged = markup.slice(markup.indexOf('aria-label="标记项目"'));
  assert.ok(pinned.indexOf('data-home-project-id="a"') < pinned.indexOf('data-home-project-id="b"'));
  assert.ok(pinned.indexOf('data-home-project-id="b"') < pinned.indexOf('data-home-project-id="c"'));
  assert.ok(flagged.indexOf('data-home-project-id="b"') < flagged.indexOf('data-home-project-id="c"'));
  assert.ok(pinned.indexOf('A 新项') < pinned.indexOf('A 标记旧项'));
  assert.ok(flagged.indexOf('A 标记旧项') < flagged.indexOf('A 标记旧项二'));
  // 每个会话归组时读一次；两个分区各显示一次，timeAgo 条件与参数各读一次。
  // 排序比较器不再额外访问 updated，因此读取次数不随比较次数增长。
  assert.deepEqual([...readCounts.values()], [5, 5, 5, 5, 5]);
});

test('首页点击只委托会话打开，列表变化只更新首页容器并保留外层消息', async () => {
  class MockElement {
    dataset: Record<string, string> = {};
    children: MockElement[] = [];
    parentElement: MockElement | null = null;
    innerHTML = '';
    className = '';
    scrollTop = 27;
    listener: ((event: any) => void) | null = null;
    focusableNodes: MockElement[] = [];
    focusCount = 0;
    hasMessage = false;
    constructor(private readonly kind: string) {}
    addEventListener(type: string, listener: (event: any) => void) { if (type === 'click') this.listener = listener; }
    appendChild(child: MockElement) { child.parentElement = this; this.children.push(child); return child; }
    contains(other: MockElement) {
      return other === this || (other.parentElement ? this.contains(other.parentElement) : false);
    }
    querySelector(selector: string) {
      if (selector === '.msg' && this.hasMessage) return {};
      if (selector === '[data-project-home-root]') return this.children.find(child => child.dataset.projectHomeRoot === '1') || null;
      return null;
    }
    querySelectorAll() { return this.focusableNodes; }
    closest(selector: string): MockElement | null {
      if (selector === '[data-project-home-root]' && this.dataset.projectHomeRoot === '1') return this;
      if (selector === '[data-home-session-id]' && this.dataset.homeSessionId) return this;
      if (selector === '[data-home-project-id]' && this.dataset.homeProjectId) return this;
      return this.parentElement?.closest(selector) || null;
    }
    focus() { this.focusCount += 1; }
  }
  const oldElement = (globalThis as any).Element;
  const oldHtmlElement = (globalThis as any).HTMLElement;
  const oldDocument = (globalThis as any).document;
  (globalThis as any).Element = MockElement;
  (globalThis as any).HTMLElement = MockElement;
  (globalThis as any).document = { activeElement: null, createElement: () => new MockElement('created') };

  const homeProjects = [{ id: 'shared', name: '双维项目', path: '/work/shared', pinned: true }];
  let homeSessions: any[] = [{ id: 'flagged-1', projectId: 'shared', title: '先显示标记项', flagged: true, updated: '2026-03-02' }];
  const messagesDiv = new MockElement('messages');
  messagesDiv.innerHTML = '外层错误提示';
  const opened: string[] = [];
  try {
    const controller = (await import('../../src/ui/project-home')).createProjectHomeController({
      messagesDiv: messagesDiv as unknown as HTMLElement,
      getProjects: () => homeProjects,
      getSessions: () => homeSessions,
      getCurrentSessionId: () => null,
      findProject: projectOf,
      onOpenSession: (id) => opened.push(id),
    });
    controller.render();
    const root = messagesDiv.children[0];
    assert.equal(messagesDiv.innerHTML, '外层错误提示');
    assert.equal(messagesDiv.scrollTop, 27);

    const pinToggle = new MockElement('button');
    pinToggle.dataset.homeProjectId = 'shared';
    pinToggle.dataset.homeSection = 'pinned';
    pinToggle.parentElement = root;
    const restoredToggle = new MockElement('button');
    restoredToggle.dataset.homeProjectId = 'shared';
    restoredToggle.dataset.homeSection = 'pinned';
    root.focusableNodes = [restoredToggle];
    (globalThis as any).document.activeElement = pinToggle;
    messagesDiv.listener?.({ target: pinToggle });
    assert.equal(restoredToggle.focusCount, 1);
    assert.match(root.innerHTML, /data-home-section="pinned" aria-expanded="true"/);
    assert.match(root.innerHTML, /data-home-section="flagged" aria-expanded="false"/);

    const flagToggle = new MockElement('button');
    flagToggle.dataset.homeProjectId = 'shared';
    flagToggle.dataset.homeSection = 'flagged';
    flagToggle.parentElement = root;
    messagesDiv.listener?.({ target: flagToggle });
    assert.match(root.innerHTML, /data-home-section="flagged" aria-expanded="true"/);

    const pinnedSession = new MockElement('button');
    pinnedSession.dataset.homeSessionId = 'flagged-1';
    pinnedSession.dataset.homeParentId = 'shared';
    pinnedSession.dataset.homeSection = 'pinned';
    const flaggedSession = new MockElement('button');
    flaggedSession.dataset.homeSessionId = 'flagged-1';
    flaggedSession.dataset.homeParentId = 'shared';
    flaggedSession.dataset.homeSection = 'flagged';
    root.focusableNodes = [pinnedSession, flaggedSession];
    const oldFlaggedSession = new MockElement('button');
    oldFlaggedSession.dataset.homeSessionId = 'flagged-1';
    oldFlaggedSession.dataset.homeParentId = 'shared';
    oldFlaggedSession.dataset.homeSection = 'flagged';
    oldFlaggedSession.parentElement = root;
    (globalThis as any).document.activeElement = oldFlaggedSession;
    homeSessions = [{ ...homeSessions[0], title: '更新后的会话标题' }];
    controller.render();
    assert.equal(pinnedSession.focusCount, 0);
    assert.equal(flaggedSession.focusCount, 1);

    const outsideFocus = new MockElement('button');
    root.focusableNodes = [pinnedSession, flaggedSession];
    (globalThis as any).document.activeElement = outsideFocus;
    homeSessions = [{ ...homeSessions[0], title: '再次更新标题' }];
    controller.render();
    assert.equal(pinnedSession.focusCount, 0);
    assert.equal(flaggedSession.focusCount, 1);

    const sessionButton = new MockElement('button');
    sessionButton.dataset.homeSessionId = 'flagged-1';
    sessionButton.parentElement = root;
    messagesDiv.listener?.({ target: sessionButton });
    assert.deepEqual(opened, ['flagged-1']);

    homeSessions = [...homeSessions, { id: 'flagged-2', projectId: 'shared', title: '新到会话', flagged: true, updated: '2026-03-03' }];
    messagesDiv.hasMessage = true; // 现存错误气泡不应阻止首页接收列表更新。
    controller.render();
    assert.match(root.innerHTML, /新到会话/);
    assert.equal(messagesDiv.innerHTML, '外层错误提示');

    messagesDiv.children = []; // 用户发送后首页根会被移除；聊天气泡存在时不可重新挂回。
    controller.render();
    assert.equal(messagesDiv.children.length, 0);
  } finally {
    (globalThis as any).Element = oldElement;
    (globalThis as any).HTMLElement = oldHtmlElement;
    (globalThis as any).document = oldDocument;
  }
});


test('已选空会话仍保留原欢迎区，无选中会话时欢迎入口使用项目首页', async () => {
  const { createWorkspaceUiController } = await import('../../src/ui/workspace-insights');
  let currentSessionId: string | null = null;
  const controller = createWorkspaceUiController({
    workspaceInsightsContent: null,
    getProjects: () => projects,
    getVisibleSessions: () => sessions,
    getCurrentSessionId: () => currentSessionId,
    getSessionMeta: () => null,
    findBestProjectForSession: projectOf,
    buildCachedSessionSnapshot: () => null,
    getMessageDomCount: () => 0,
    getUsageText: () => '',
    getSelectedAgent: () => 'claude',
    getCurrentAgent: () => 'claude',
    getCurrentMode: () => 'yolo',
    getCurrentModel: () => '',
    getCurrentActiveRuntime: () => null,
    getCurrentRuntimeCount: () => 0,
    isCurrentSessionRunning: () => false,
    agentLabels: { claude: 'Claude' },
    modeLabels: { yolo: 'YOLO' },
    escapeHtml: String,
    timeAgo: String,
  });
  assert.match(controller.buildWelcomeMarkup('claude'), /data-project-home-root/);
  currentSessionId = 'empty-session';
  assert.match(controller.buildWelcomeMarkup('claude'), /class=\"welcome-msg\"/);
  assert.doesNotMatch(controller.buildWelcomeMarkup('claude'), /data-project-home-root/);
});
