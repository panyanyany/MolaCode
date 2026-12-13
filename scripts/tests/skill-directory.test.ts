import assert from 'node:assert/strict';
import test from 'node:test';
import { createSkillDirectory, type NativeSkill } from '../../srv/skill-directory';

/** 两个项目共用全局技能，且各有同名的项目技能。 */
const system: NativeSkill = {
  scope: 'system', name: 'review', reference: '$review', description: '审查',
  source: '个人安装', path: '/private/home/review/SKILL.md',
};
const readMeta = (id: string) => ({ id, agent: 'codex', cwd: '/private/' + id, projectId: id });

test('两个项目可使用同一系统技能，项目同名项各自绑定，公开目录不泄露原生路径和正文', async () => {
  const read = createSkillDirectory({
    readMeta,
    adapters: {
      codex: async ({ cwd }) => ({ skills: [
        { ...system, content: 'private-content' },
        { ...system, scope: 'project', source: '项目', path: cwd + '/review/SKILL.md' },
      ] }),
    },
  });
  const a = await read('a', 'codex');
  const b = await read('b', 'codex');
  assert.deepEqual(a.items.map(item => item.source), ['个人安装', '项目']);
  assert.equal(a.items[0].id, b.items[0].id);
  assert.notEqual(a.items[1].id, b.items[1].id);
  assert.doesNotMatch(JSON.stringify(a.items), /private/);
  assert.equal(a.resolve(a.items[1].id).path, '/private/a/review/SKILL.md');
  assert.throws(() => b.resolve(a.items[1].id), { code: 'stale' });
  assert.throws(() => b.resolve(system.path), { code: 'stale' });
});

test('伪造会话或 Agent、会话不存在和权限不足时拒绝查询，真实空目录仍可正常返回', async () => {
  const read = createSkillDirectory({
    readMeta: id => id === 'none' ? null : readMeta(id === 'spoof' ? 'a' : id),
    canRead: meta => meta.id !== 'blocked',
    adapters: { codex: async () => ({ skills: [] }) },
  });
  assert.deepEqual((await read('a', 'codex')).items, []);
  await assert.rejects(read('none', 'codex'), { code: 'missing' });
  await assert.rejects(read('spoof', 'codex'), { code: 'stale' });
  await assert.rejects(read('a', 'toString'), { code: 'stale' });
  await assert.rejects(read('blocked', 'codex'), { code: 'forbidden' });
});

test('原生发现完成前会话归属或读取权限变化时不返回旧目录', async () => {
  const session = readMeta('a');
  let allowed = true;
  const read = createSkillDirectory({
    readMeta: () => session,
    canRead: () => allowed,
    adapters: { codex: async () => {
      if (session.projectId === 'a') session.projectId = 'b';
      else allowed = false;
      return { skills: [system] };
    } },
  });
  await assert.rejects(read('a', 'codex'), { code: 'stale' });
  await assert.rejects(read('a', 'codex'), { code: 'forbidden' });
});

test('不支持、暂时不可用和空目录能区分，原生错误不泄露路径', async () => {
  const unsupported = createSkillDirectory({ readMeta, adapters: {} });
  await assert.rejects(unsupported('a', 'codex'), { code: 'unsupported' });
  const broken = createSkillDirectory({ readMeta, adapters: {
    codex: async () => { throw new Error('读取 /private/project 失败'); },
  } });
  await assert.rejects(broken('a', 'codex'), error => {
    assert.doesNotMatch(String(error), /private/);
    return (error as { code: string }).code === 'unavailable';
  });
});

test('目录忽略禁用项并合并同来源重复记录', async () => {
  const read = createSkillDirectory({ readMeta, adapters: {
    codex: async () => ({ skills: [system, system, { ...system, name: 'disabled', enabled: false }] }),
  } });
  assert.deepEqual((await read('a', 'codex')).items.map(item => item.name), ['review']);
});
