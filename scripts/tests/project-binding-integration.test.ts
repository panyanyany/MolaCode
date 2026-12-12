import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupProjects } from '../../srv/projects';
import { setupSessions } from '../../srv/sessions';
import { setupWsDispatch } from '../../srv/ws-dispatch';

/**
 * E1 真实入口集成：用真实 setupSessions/setupProjects + 真实文件系统，
 * 验证「新建会话自动建项目并绑定」与「删除项目级联删除会话」。
 */
function createSessionHarness(getAgySessionOptions?: () => unknown) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-binding-e2e-'));
  const sessionsDir = path.join(root, 'sessions');
  const attachmentsDir = path.join(root, 'attachments');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(attachmentsDir, { recursive: true });
  const projectsConfigPath = path.join(root, 'projects.json');
  const normalizeProjectPathKey = (value: unknown) => path.resolve(String(value || '').trim());

  const readProjects = () => {
    try { return JSON.parse(fs.readFileSync(projectsConfigPath, 'utf8')); } catch { return { projects: [] }; }
  };
  const projectApi = setupProjects({
    projectsConfigPath,
    readCachedJsonConfig: readProjects,
    writeCachedJsonConfig: (filePath: string, value: unknown) => fs.writeFileSync(filePath, JSON.stringify(value, null, 2)),
    broadcastProjectsConfig: () => {},
  });

  const sent: any[] = [];
  // 已认证客户端集合由测试注入，用于断言「删除项目后广播刷新会话列表」。
  const clients: any[] = [];
  const wsSessionMap = new Map();
  const activeProcesses = new Map();
  const sessionApi = setupSessions({
    getAgySessionOptions,
    attachmentsDir,
    sessionsDir,
    rootDir: root,
    activeProcesses,
    sessionListCache: new Map(),
    wsSessionMap,
    loadProjectsConfig: projectApi.loadProjectsConfig,
    sessionListCacheTtlMs: 300,
    initialHistoryCount: 12,
    preloadPreviewMessageCount: 3,
    historyChunkSize: 24,
    historyChunkBufferLimit: 512 * 1024,
    historyChunkRetryMs: 16,
    normalizeAgent: (value: unknown) => String(value || 'claude'),
    normalizeProjectPathKey,
    ensureProjectForPath: projectApi.ensureProjectForPath,
    buildSessionModelMeta: () => ({}),
    resolveSessionDisplayModel: () => '',
    clearRuntimeSessionId: () => {},
    writeJsonAtomic: (filePath: string, value: unknown) => fs.writeFileSync(filePath, JSON.stringify(value)),
    wsSend: (_ws: unknown, message: unknown) => sent.push(message),
    sendConnectionDebug: () => {},
    getAuthenticatedClients: () => clients,
    promoteProjectToFront: projectApi.promoteProjectToFront,
  });

  return { root, sessionsDir, projectApi, sessionApi, normalizeProjectPathKey, sent, clients, wsSessionMap, activeProcesses };
}

test('E1：新建会话（cwd 未命中任何项目）自动建项目并回写 projectId', () => {
  const h = createSessionHarness();
  const cwd = '/workspace/alpha.test';

  h.sessionApi.handleNewSession({ readyState: 1 }, { cwd, agent: 'claude', mode: 'yolo' });

  const projects = h.projectApi.loadProjectsConfig().projects;
  const created = projects.find((project: any) => project.path === cwd);
  assert.ok(created, '应为该 cwd 自动创建项目');

  const listed = h.sessionApi.getSessionListSnapshot({ forceRefresh: true });
  assert.equal(listed.length, 1);
  const session = h.sessionApi.loadSession(listed[0].id);
  assert.equal(session?.projectId, created.id, '新建会话应绑定到自动创建的项目');
  h.sessionApi.sessionStore.close();
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('项目新建 Antigravity 回执指向新会话且采用默认审批', () => {
  const options = { model: { current: 'gemini', choices: [] }, effort: { current: 'high', choices: [] } };
  const h = createSessionHarness(() => options);
  try {
    h.sessionApi.handleNewSession({ readyState: 1 }, { cwd: '/tmp/agy-project', agent: 'agy', mode: 'yolo' });
    const snapshot = h.sent.find(message => message.type === 'session_info');
    assert.equal(snapshot?.agent, 'agy');
    assert.equal(snapshot?.mode, 'default');
    assert.deepEqual(snapshot?.agyOptions, options);
    assert.deepEqual(h.sent.find(message => message.type === 'session_created'), {
      type: 'session_created', sessionId: snapshot.sessionId,
    });
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true });
  }
});

test('E1：删除项目级联删除其全部会话，不留孤儿', () => {
  const h = createSessionHarness();
  const cwd = '/workspace/beta.test';

  h.sessionApi.handleNewSession({ readyState: 1 }, { cwd, agent: 'claude', mode: 'yolo' });
  h.sessionApi.handleNewSession({ readyState: 1 }, { cwd, agent: 'claude', mode: 'yolo' });
  const project = h.projectApi.loadProjectsConfig().projects.find((p: any) => p.path === cwd);
  assert.ok(project);

  const before = h.sessionApi.getSessionListSnapshot({ forceRefresh: true });
  assert.equal(before.length, 2);

  // 模拟两个已认证客户端；删除项目后必须都收到刷新后的会话列表（回归：修复前侧边栏残留幽灵会话）。
  const clientA = { readyState: 1 };
  const clientB = { readyState: 1 };
  h.clients.push(clientA, clientB);
  h.sent.length = 0;

  const deleted = h.sessionApi.deleteSessionsByProject(project.id);

  assert.equal(deleted.length, 2, '应报告删除两个会话');
  const after = h.sessionApi.getSessionListSnapshot({ forceRefresh: true });
  assert.equal(after.length, 0, '项目下的会话应全部删除');

  const refreshes = h.sent.filter((msg) => msg?.type === 'session_list');
  assert.equal(refreshes.length, 2, '应向每个已认证客户端各广播一次会话列表');
  assert.ok(refreshes.every((msg) => Array.isArray(msg.sessions) && msg.sessions.length === 0), '广播内容为删除后的空列表');
  h.sessionApi.sessionStore.close();
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('Antigravity 仅接受当前会话的模式选择，且多端回显携带会话身份', () => {
  const h = createSessionHarness();
  try {
    const first = { readyState: 1 };
    const second = { readyState: 1 };
    h.clients.push(first, second);
    h.sessionApi.handleNewSession(first, { cwd: '/tmp/agy-permission-project', agent: 'agy' });
    const id = h.sent.find(message => message.type === 'session_info').sessionId;
    h.sessionApi.handleNewSession(second, { cwd: '/tmp/agy-permission-project', agent: 'agy' });
    const other = h.sent.filter(message => message.type === 'session_info').at(-1).sessionId;

    h.sent.length = 0;
    h.sessionApi.handleSetMode(second, id, 'yolo');
    assert.equal(h.sessionApi.loadSession(id).permissionMode, 'default');
    assert.equal(h.sent.some(message => message.type === 'mode_changed'), false);
    assert.equal(h.sent.find(message => message.type === 'mode_change_rejected')?.sessionId, id);

    h.sessionApi.handleLoadSession(second, id);
    h.sent.length = 0;
    h.sessionApi.handleSetMode(first, id, 'yolo');
    assert.equal(h.sessionApi.loadSession(id).permissionMode, 'yolo');
    assert.equal(h.sessionApi.loadSession(other).permissionMode, 'default');
    assert.deepEqual(h.sent, Array.from({ length: 2 }, () => ({
      type: 'mode_changed', sessionId: id, mode: 'yolo', permissionModeRevision: 1,
      settings: { agent: 'agy', sessionId: id, settingsRevision: 1, mode: 'yolo', model: '', permissionModeRevision: 1,
        reasoningEffort: null, codexProviderOverride: null, claudeProviderOverride: null },
    })));
    h.sessionApi.handleLoadSession(second, id);
    assert.equal(h.sent.findLast(message => message.type === 'session_info').permissionModeRevision, 1);
    h.sent.length = 0;
    h.sessionApi.handleDeleteSession(first, id);
    h.sessionApi.handleSetMode(second, id, 'plan');
    assert.equal(h.sent.findLast(message => message.type === 'mode_change_rejected')?.sessionId, id);
    assert.equal(h.sent.some(message => message.type === 'mode_changed'), false);
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true });
  }
});


test('聚焦切换运行订阅，迟到的旧会话 detach 不撤销新会话权限', () => {
  const h = createSessionHarness();
  try {
    const viewer = { readyState: 1 };
    const create = () => {
      h.sessionApi.handleNewSession(viewer, { cwd: h.root, agent: 'agy' });
      return h.sent.filter(message => message.type === 'session_created').at(-1).sessionId;
    };
    const first = create();
    const second = create();
    const viewers = new Map([first, second].map(id => [id, new Set<object>()]));
    for (const [id, members] of viewers) h.activeProcesses.set(id, {
      addViewer: (socket: object) => members.add(socket),
      removeViewer: (socket: object) => members.delete(socket),
    });
    const dispatch = setupWsDispatch({ ...h.sessionApi, wsSessionMap: h.wsSessionMap, activeProcesses: h.activeProcesses });
    dispatch(viewer, { type: 'focus_session', sessionId: first, loadRequestId: 'a' });
    assert.equal(viewers.get(first)?.has(viewer), true);
    dispatch(viewer, { type: 'focus_session', sessionId: second, loadRequestId: 'b' });
    assert.equal(viewers.get(first)?.has(viewer), false);
    assert.equal(viewers.get(second)?.has(viewer), true);
    dispatch(viewer, { type: 'detach_view', sessionId: first });
    dispatch(viewer, { type: 'set_mode', sessionId: second, mode: 'plan' });
    assert.equal(h.sessionApi.loadSession(second).permissionMode, 'plan');
    assert.equal(h.sessionApi.loadSession(first).permissionMode, 'default');
    assert.equal(viewers.get(second)?.has(viewer), true);
    assert.equal(h.sent.find(message => message.loadRequestId === 'b')?.type, 'session_focused');
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true });
  }
});
