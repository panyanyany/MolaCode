import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupProjects } from '../../srv/projects';
import { setupSettingsHandlers } from '../../srv/settings-handlers';

function createSettingsHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-project-sort-'));
  const projectsConfigPath = path.join(root, 'projects.json');
  const sentMessages: any[] = [];

  const readProjects = () => JSON.parse(fs.readFileSync(projectsConfigPath, 'utf8'));
  const projectApi = setupProjects({
    projectsConfigPath,
    readCachedJsonConfig: readProjects,
    writeCachedJsonConfig: (filePath: string, value: unknown) => {
      fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
    },
    broadcastProjectsConfig: (projects: unknown) => sentMessages.push({ type: 'projects_config', projects }),
  });
  const handlers = setupSettingsHandlers({
    loadProjectsConfig: readProjects,
    projectsConfigPath,
    normalizeProjectPathKey: (value: string) => path.resolve(String(value || '').trim()),
    promoteProjectToFront: projectApi.promoteProjectToFront,
    setProjectPinned: projectApi.setProjectPinned,
    writeCachedJsonConfig: (filePath: string, value: unknown) => {
      fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
    },
    wsSend: (_ws: unknown, message: unknown) => sentMessages.push(message),
  });

  return { root, projectsConfigPath, sentMessages, handlers, readProjects };
}

test('项目排在最前会更新 sortPriority 并同步 projects_config', () => {
  const { root, projectsConfigPath, sentMessages, handlers, readProjects } = createSettingsHarness();
  try {
    fs.writeFileSync(projectsConfigPath, JSON.stringify({
      projects: [
        { id: 'project-a', name: 'A', path: '/tmp/a' },
        { id: 'project-b', name: 'B', path: '/tmp/b', sortPriority: 10 },
        { id: 'project-c', name: 'C', path: '/tmp/c', sortPriority: 4 },
      ],
    }, null, 2));

    handlers.handleMoveProjectToFront({}, { projectId: 'project-b' });

    const afterFirstMove = readProjects().projects;
    const movedB = afterFirstMove.find((project: any) => project.id === 'project-b');
    assert.ok(movedB.sortPriority > 10);
    assert.deepEqual(sentMessages.at(-1), { type: 'projects_config', projects: afterFirstMove });

    handlers.handleMoveProjectToFront({}, { projectId: 'project-a' });

    const afterSecondMove = readProjects().projects;
    const movedA = afterSecondMove.find((project: any) => project.id === 'project-a');
    const previousB = afterSecondMove.find((project: any) => project.id === 'project-b');
    assert.ok(movedA.sortPriority > previousB.sortPriority);
    assert.deepEqual(sentMessages.at(-1), { type: 'projects_config', projects: afterSecondMove });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('保存快捷消息会广播给所有已认证客户端', () => {
  const { root } = createSettingsHarness();
  try {
    const sender = {};
    const otherClient = {};
    const received: any[] = [];
    const clients = [sender, otherClient];
    const broadcastHandlers = setupSettingsHandlers({
      quickMessagesConfigPath: path.join(root, 'quick-messages.json'),
      readCachedJsonConfig: (filePath: string) => {
        try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
      },
      writeCachedJsonConfig: (filePath: string, value: unknown) => fs.writeFileSync(filePath, JSON.stringify(value)),
      getAuthenticatedClients: () => clients,
      wsSend: (client: unknown, message: unknown) => received.push({ client, message }),
    });

    broadcastHandlers.handleSaveQuickMessages(sender, { groups: [], items: [{ text: '跨设备同步' }] });

    assert.deepEqual(received.map((entry) => entry.client), clients);
    assert.equal(received[0].message.type, 'quick_messages_config');
    assert.equal(received[0].message.items[0].text, '跨设备同步');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('未知项目排在最前不会写入或同步 projects_config', () => {
  const { root, projectsConfigPath, sentMessages, handlers, readProjects } = createSettingsHarness();
  try {
    const initialConfig = {
      projects: [
        { id: 'project-a', name: 'A', path: '/tmp/a', sortPriority: 3 },
      ],
    };
    fs.writeFileSync(projectsConfigPath, JSON.stringify(initialConfig, null, 2));

    handlers.handleMoveProjectToFront({}, { projectId: 'missing-project' });

    assert.deepEqual(readProjects(), initialConfig);
    assert.deepEqual(sentMessages, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('保存或打开项目时会自动排在最前', () => {
  const { root, projectsConfigPath, sentMessages, handlers, readProjects } = createSettingsHarness();
  try {
    fs.writeFileSync(projectsConfigPath, JSON.stringify({
      projects: [
        { id: 'project-a', name: 'A', path: '/tmp/a', sortPriority: 20 },
        { id: 'project-b', name: 'B', path: '/tmp/b', sortPriority: 10 },
      ],
    }, null, 2));

    handlers.handleSaveProject({}, { id: 'project-b', path: '/tmp/b' });

    const afterOpen = readProjects().projects;
    const opened = afterOpen.find((project: any) => project.id === 'project-b');
    const previousFront = afterOpen.find((project: any) => project.id === 'project-a');
    assert.ok(opened.sortPriority > previousFront.sortPriority);
    assert.equal(sentMessages.length, 1);
    assert.deepEqual(sentMessages.at(-1), { type: 'projects_config', projects: afterOpen });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('保存调试设置会广播给所有已认证客户端并规范化字段', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webcoding-debug-settings-'));
  const configPath = path.join(root, 'debug-settings.json');
  const sender = {};
  const otherClient = {};
  const received: any[] = [];
  try {
    const handlers = setupSettingsHandlers({
      debugSettingsConfigPath: configPath,
      readCachedJsonConfig: (filePath: string) => {
        try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
      },
      writeCachedJsonConfig: (filePath: string, value: unknown) => fs.writeFileSync(filePath, JSON.stringify(value)),
      getAuthenticatedClients: () => [sender, otherClient],
      wsSend: (client: unknown, message: unknown) => received.push({ client, message }),
    });

    handlers.handleSaveDebugSettings(sender, { renderPerformance: true, unknown: 'ignored' });

    assert.deepEqual(received.map((entry) => entry.client), [sender, otherClient]);
    assert.equal(received[0].message.type, 'debug_settings_config');
    assert.equal(received[0].message.settings.renderPerformance, true);
    assert.equal(received[0].message.settings.sessionReply, true);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).unknown, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('项目置顶与取消置顶会持久化、保留 sortPriority 并广播 projects_config', () => {
  const { root, projectsConfigPath, sentMessages, handlers, readProjects } = createSettingsHarness();
  try {
    fs.writeFileSync(projectsConfigPath, JSON.stringify({
      projects: [
        { id: 'project-a', name: 'A', path: '/tmp/a', sortPriority: 15 },
        { id: 'project-b', name: 'B', path: '/tmp/b', sortPriority: 30 },
      ],
    }, null, 2));

    handlers.handleSetProjectPinned({}, { projectId: 'project-a', pinned: true });
    let projects = readProjects().projects;
    const pinnedA = projects.find((project: any) => project.id === 'project-a');
    assert.equal(pinnedA.pinned, true);
    assert.equal(pinnedA.sortPriority, 15);
    assert.ok(Number.isFinite(pinnedA.pinnedAt) && pinnedA.pinnedAt > 0);
    assert.deepEqual(sentMessages.at(-1), { type: 'projects_config', projects });

    handlers.handleSetProjectPinned({}, { projectId: 'project-b', pinned: true });
    projects = readProjects().projects;
    const pinnedB = projects.find((project: any) => project.id === 'project-b');
    assert.ok(pinnedB.pinnedAt > pinnedA.pinnedAt);

    // 排在最前和保存打开项目不应清除既有置顶状态。
    handlers.handleMoveProjectToFront({}, { projectId: 'project-a' });
    handlers.handleSaveProject({}, { id: 'project-a', path: '/tmp/a' });
    projects = readProjects().projects;
    assert.equal(projects.find((project: any) => project.id === 'project-a')?.pinned, true);

    // 取消置顶清除 pinned/pinnedAt 但保留 sortPriority。
    handlers.handleSetProjectPinned({}, { projectId: 'project-a', pinned: false });
    projects = readProjects().projects;
    const unpinnedA = projects.find((project: any) => project.id === 'project-a');
    assert.equal(unpinnedA.pinned, undefined);
    assert.equal(unpinnedA.pinnedAt, undefined);
    assert.ok(unpinnedA.sortPriority >= 15);
    assert.deepEqual(sentMessages.at(-1), { type: 'projects_config', projects });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('未知项目或非布尔置顶参数不会写入或同步 projects_config', () => {
  const { root, projectsConfigPath, sentMessages, handlers, readProjects } = createSettingsHarness();
  try {
    const initialConfig = {
      projects: [{ id: 'project-a', name: 'A', path: '/tmp/a', sortPriority: 3 }],
    };
    fs.writeFileSync(projectsConfigPath, JSON.stringify(initialConfig, null, 2));

    handlers.handleSetProjectPinned({}, { projectId: 'missing-project', pinned: true });
    handlers.handleSetProjectPinned({}, { projectId: 'project-a' });
    handlers.handleSetProjectPinned({}, { projectId: 'project-a', pinned: 'false' });

    assert.deepEqual(readProjects(), initialConfig);
    assert.deepEqual(sentMessages, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
