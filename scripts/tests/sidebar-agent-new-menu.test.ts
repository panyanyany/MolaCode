import assert from 'node:assert/strict';
import test from 'node:test';

// sidebar 模块经由状态层读取浏览器存储；单元测试只提供最小存储双替身。
globalThis.localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
} as any;
globalThis.location ||= { protocol: 'http:', host: 'localhost' } as Location;

test('项目新建菜单包含 Antigravity 并保持其他 Agent 顺序', async () => {
  const { getProjectAgentMenuOptions } = await import('../../src/ui/sidebar');
  assert.deepEqual(getProjectAgentMenuOptions(), [
    { value: 'claude', label: 'Claude' },
    { value: 'codex', label: 'Codex' },
    { value: 'opencode', label: 'OpenCode' },
    { value: 'agy', label: 'Antigravity' },
    { value: 'genericagent', label: 'GenericAgent' },
    { value: 'hermes', label: 'Hermes' },
    { value: 'relay', label: '中转沙箱' },
  ]);
});

test('项目新建菜单按所选 Agent 构造 new_session 参数', async () => {
  const { buildProjectNewSessionPayload } = await import('../../src/ui/sidebar');
  const savedModes: Record<string, string> = { codex: 'plan' };

  // 会话必绑定项目：一切项目统一按 projectId 新建（不再有 cwd 虚拟分支）。
  assert.deepEqual(buildProjectNewSessionPayload(
    { id: 'project-1', path: '/tmp/project' },
    'codex',
    (agent) => savedModes[agent],
  ), { type: 'new_session', projectId: 'project-1', agent: 'codex', mode: 'plan' });

  assert.deepEqual(buildProjectNewSessionPayload(
    { id: 'project-agy', path: '/tmp/project-agy' },
    'agy',
    () => 'yolo',
  ), { type: 'new_session', projectId: 'project-agy', agent: 'agy', mode: 'default' });

  assert.deepEqual(buildProjectNewSessionPayload(
    { id: 'project-2', path: '/tmp/project-2' },
    'claude',
    () => '',
  ), { type: 'new_session', projectId: 'project-2', agent: 'claude', mode: 'yolo' });
});

test('findBestProjectForSession 只按 projectId 命中，不再按 cwd 父子回退（D8）', async () => {
  const { findBestProjectForSession } = await import('../../src/ui/sidebar');
  const projectsById = new Map<string, any>([
    ['p1', { id: 'p1', name: 'beta', path: '/workspace/beta.test' }],
  ]);

  // 有 projectId → 命中
  assert.equal(findBestProjectForSession({ projectId: 'p1', cwd: '/elsewhere' }, projectsById)?.id, 'p1');
  // 无 projectId，即便 cwd 落在项目树下也不再推导
  assert.equal(findBestProjectForSession({ projectId: null, cwd: '/workspace/beta.test/src' }, projectsById), null);
  // projectId 缺失于项目表 → 不命中
  assert.equal(findBestProjectForSession({ projectId: 'gone', cwd: '/workspace/beta.test' }, projectsById), null);
});

test('filterProjectsByName 按项目名子串过滤（大小写不敏感），空查询返回原列表', async () => {
  const { filterProjectsByName } = await import('../../src/ui/sidebar');
  const projects = [
    { id: 'p1', name: 'beta.test' },
    { id: 'p2', name: 'seo-helper' },
    { id: 'p3', name: 'BeTa-creative' },
  ];
  assert.equal(filterProjectsByName(projects, '').length, 3);
  assert.deepEqual(filterProjectsByName(projects, 'bet').map((p) => p.id), ['p1', 'p3']);
  assert.deepEqual(filterProjectsByName(projects, 'SEO').map((p) => p.id), ['p2']);
  assert.deepEqual(filterProjectsByName(projects, 'zzz'), []);
});

test('Antigravity 的会话和项目菜单使用同一个本地图标', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../../public/styles/03-sidebar.css', import.meta.url), 'utf8');
  assert.match(css, /\.session-item-agent-icon\[data-agent="agy"\]\s*\{\s*background-image: url\('\/assets\/icons\/agy\.svg\?v=\d+'\)/);
  const icon = await readFile(new URL('../../public/assets/icons/agy.svg', import.meta.url), 'utf8');
  assert.match(icon, /^<svg\b[^>]*\bviewBox="0 0 180 180"/);
});

test('项目过滤保留原文和连续拼音结果，清空时项目顺序及内容不变', async () => {
  const { filterProjectsByName } = await import('../../src/ui/sidebar');
  const projects = ['添加', '提取结果', '提交所有修改', 'TJ 服务'].map(name => ({ name }));
  assert.deepEqual(filterProjectsByName(projects, ' TJ ').map(p => p.name), ['添加', '提交所有修改', 'TJ 服务']);
  assert.deepEqual(filterProjectsByName(projects, 'tijiao'), [projects[2]]);
  assert.equal(filterProjectsByName(projects, ''), projects);
  assert.equal(projects[0].name, '添加');
});
