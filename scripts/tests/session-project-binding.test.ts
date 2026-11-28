import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { bindSessionToProject } from '../../srv/session-project-assignment';
import { setupProjects } from '../../srv/projects';

const normalizeProjectPathKey = (value: unknown) => path.resolve(String(value || '').trim());

/** 内存中的 projects.json 读写替身，用于验证 ensureProjectForPath 的持久化与广播。 */
function createProjectsHarness(initialProjects: any[] = []) {
  let stored = { projects: [...initialProjects] };
  const broadcasts: any[][] = [];
  const api = setupProjects({
    projectsConfigPath: '/tmp/projects.json',
    readCachedJsonConfig: () => stored,
    writeCachedJsonConfig: (_p: string, value: any) => { stored = value; },
    broadcastProjectsConfig: (projects: any[]) => { broadcasts.push(projects); },
  });
  return {
    api,
    broadcasts,
    get projects() { return stored.projects; },
  };
}

test('ensureProjectForPath 精确命中已有项目时复用，不新建', () => {
  const harness = createProjectsHarness([{ id: 'p1', name: 'foo', path: '/data/foo' }]);
  const result = harness.api.ensureProjectForPath('/data/foo');
  assert.equal(result?.created, false);
  assert.equal(result?.project?.id, 'p1');
  assert.equal(harness.projects.length, 1);
  assert.equal(harness.broadcasts.length, 0);
});

test('ensureProjectForPath 无命中时新建项目（名称取路径末段）并落盘广播', () => {
  const harness = createProjectsHarness([{ id: 'p1', name: 'foo', path: '/data/foo' }]);
  const result = harness.api.ensureProjectForPath('/workspace/alpha.test');
  assert.equal(result?.created, true);
  assert.equal(result?.project?.name, 'alpha.test');
  assert.equal(result?.project?.path, '/workspace/alpha.test');
  assert.equal(harness.projects.length, 2);
  assert.equal(harness.broadcasts.length, 1);
});

test('ensureProjectForPath 子目录不并入父项目（精确匹配，D8）', () => {
  const harness = createProjectsHarness([{ id: 'p1', name: 'beta', path: '/workspace/beta.test' }]);
  const result = harness.api.ensureProjectForPath('/workspace/beta.test/src');
  assert.equal(result?.created, true);
  assert.equal(result?.project?.name, 'src');
});

test('ensureProjectForPath 空路径返回 null', () => {
  const harness = createProjectsHarness();
  assert.equal(harness.api.ensureProjectForPath(''), null);
  assert.equal(harness.api.ensureProjectForPath('   '), null);
  assert.equal(harness.projects.length, 0);
});

test('bindSessionToProject：无 projectId 且有 cwd 时绑定（命中或新建）', () => {
  const harness = createProjectsHarness([{ id: 'p1', name: 'foo', path: '/data/foo' }]);
  const ensured: any[] = [];
  const ensure = (rawPath: unknown) => {
    const r = harness.api.ensureProjectForPath(rawPath);
    ensured.push(r);
    return r;
  };

  const session: any = { id: 's1', cwd: '/data/foo', projectId: null };
  assert.equal(bindSessionToProject(session, ensure, normalizeProjectPathKey), true);
  assert.equal(session.projectId, 'p1');

  const fresh: any = { id: 's2', cwd: '/data/bar', projectId: null };
  assert.equal(bindSessionToProject(fresh, ensure, normalizeProjectPathKey), true);
  assert.equal(fresh.projectId, harness.projects.find((p) => p.path === '/data/bar').id);
});

test('bindSessionToProject：已有 projectId 或无 cwd 时不动作', () => {
  const harness = createProjectsHarness([{ id: 'p1', name: 'foo', path: '/data/foo' }]);
  const ensure = (rawPath: unknown) => harness.api.ensureProjectForPath(rawPath);

  const assigned: any = { id: 's3', cwd: '/data/foo', projectId: 'manual' };
  assert.equal(bindSessionToProject(assigned, ensure, normalizeProjectPathKey), false);
  assert.equal(assigned.projectId, 'manual');

  const noCwd: any = { id: 's4', cwd: null, projectId: null };
  assert.equal(bindSessionToProject(noCwd, ensure, normalizeProjectPathKey), false);
  assert.equal(noCwd.projectId, null);
});
