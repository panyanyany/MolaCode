import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgySkillAdapter, parseSkillFrontmatter } from '../../srv/agy-skills';
import { createSkillDirectory } from '../../srv/skill-directory';

async function writeSkill(root: string, dirName: string, content: string) {
  const dir = path.join(root, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), content, 'utf8');
  return dir;
}

test('parseSkillFrontmatter 解析单行、引号与多行折叠/保留块标量', () => {
  assert.deepEqual(parseSkillFrontmatter([
    '---',
    'name: "rope-go"',
    'description: >-',
    '  第一行说明',
    '  第二行说明',
    '---',
    '# Body',
  ].join('\n')), {
    name: 'rope-go',
    description: '第一行说明 第二行说明',
  });

  assert.deepEqual(parseSkillFrontmatter([
    '---',
    "name: 'my-skill'",
    'description: |-',
    '  Line A',
    '  Line B',
    '---',
  ].join('\r\n')), {
    name: 'my-skill',
    description: 'Line A\nLine B',
  });

  assert.deepEqual(parseSkillFrontmatter('# No frontmatter'), {});

  // 行尾注释、缩进多行纯文本与带注释的块标量。
  assert.deepEqual(parseSkillFrontmatter([
    '---',
    'name: "rope-go" # 行尾注释',
    'description:',
    '  缩进第一行',
    '  缩进第二行',
    '---',
  ].join('\n')), {
    name: 'rope-go',
    description: '缩进第一行 缩进第二行',
  });

  // 未闭合 frontmatter 不得误吞正文水平分隔线。
  assert.deepEqual(parseSkillFrontmatter([
    '---',
    'name: broken',
    '这不是 YAML 键值',
    '---',
  ].join('\n')), {});
});

test('cwd 位于 homeDir 时个人技能不被误判为本项目，且目录形态 SKILL.md 不触发 partial、非法名称回退目录名', async () => {
  const sandbox = await mkdtemp(path.join(os.tmpdir(), 'agy-skills-edge-'));
  try {
    const homeDir = path.join(sandbox, 'home');
    await mkdir(path.join(homeDir, '.git'), { recursive: true });
    await writeSkill(path.join(homeDir, '.agents', 'skills'), 'personal-only', '---\nname: personal-only # 注释\ndescription: 个人技能\n---\n');
    await writeSkill(path.join(homeDir, '.agents', 'skills'), 'safe-dir-name', '---\nname: bad/name\ndescription: 非法斜杠名称回退\n---\n');
    // SKILL.md 是目录时应静默跳过，不应标记 partial。
    await mkdir(path.join(homeDir, '.agents', 'skills', 'dir-as-file', 'SKILL.md'), { recursive: true });

    const adapter = createAgySkillAdapter({ homeDir, builtinSkillsDir: path.join(sandbox, 'empty-builtin') });
    const result = await adapter({ sessionId: 's', agent: 'agy', cwd: homeDir, projectId: 'p-home' });
    assert.equal(result.partial, undefined);
    const byName = new Map(result.skills.map(item => [item.name, item]));
    assert.equal(byName.get('personal-only')?.scope, 'system');
    assert.equal(byName.get('personal-only')?.source, '个人');
    assert.equal(byName.get('safe-dir-name')?.reference, '/safe-dir-name');
    assert.equal(byName.has('bad/name'), false);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('反重力技能目录按项目 > 个人 > 内置优先级扫描、去重软链接并止于 .git 根', async () => {
  const sandbox = await mkdtemp(path.join(os.tmpdir(), 'agy-skills-test-'));
  try {
    const homeDir = path.join(sandbox, 'home');
    const builtinDir = path.join(homeDir, '.gemini', 'antigravity-cli', 'builtin', 'skills');
    const configSkillsDir = path.join(homeDir, '.gemini', 'config', 'skills');
    const userAgentsSkillsDir = path.join(homeDir, '.agents', 'skills');

    // 仓库外层的祖先目录技能不应被项目扫描误吸入。
    const outsideDir = path.join(sandbox, 'outside');
    const repoRoot = path.join(outsideDir, 'repo');
    const subDir = path.join(repoRoot, 'packages', 'web');
    await mkdir(path.join(repoRoot, '.git'), { recursive: true });
    await mkdir(subDir, { recursive: true });
    await mkdir(configSkillsDir, { recursive: true });

    await writeSkill(path.join(outsideDir, '.agents', 'skills'), 'leaked-parent', '---\nname: leaked-parent\ndescription: 外层\n---\n');
    await writeSkill(path.join(repoRoot, '.agents', 'skills'), 'shared-skill', '---\nname: shared-skill\ndescription: 项目根版本\n---\n');
    await writeSkill(path.join(subDir, '.agent', 'skills'), 'local-only', '---\ndescription: 缺省 name 回退目录名\n---\n');

    const userSkillDir = await writeSkill(userAgentsSkillsDir, 'shared-skill', '---\nname: shared-skill\ndescription: 个人版本\n---\n');
    const linkedTarget = await writeSkill(userAgentsSkillsDir, 'linked-skill', '---\nname: linked-skill\ndescription: 个人软链技能\n---\n');
    await symlink(linkedTarget, path.join(configSkillsDir, 'linked-skill'));

    await writeSkill(builtinDir, 'shared-skill', '---\nname: shared-skill\ndescription: 内置版本\n---\n');
    await writeSkill(builtinDir, 'builtin-guide', '---\nname: builtin-guide\ndescription: 内置指南\n---\n');
    // 忽略没有 SKILL.md 的空目录。
    await mkdir(path.join(builtinDir, 'empty-dir'), { recursive: true });
    assert.ok(userSkillDir);

    const adapter = createAgySkillAdapter({ homeDir, builtinSkillsDir: builtinDir });
    const read = createSkillDirectory({
      readMeta: id => ({ id, agent: 'agy', cwd: subDir, projectId: 'proj-1' }),
      adapters: { agy: adapter },
    });

    const result = await read('s-agy', 'agy');
    const byName = new Map(result.items.map(item => [item.name, item]));

    assert.equal(byName.has('leaked-parent'), false);
    assert.equal(byName.has('empty-dir'), false);
    assert.equal(result.items.length, 4);

    assert.deepEqual(
      { scope: byName.get('shared-skill')?.scope, source: byName.get('shared-skill')?.source, description: byName.get('shared-skill')?.description, reference: byName.get('shared-skill')?.reference },
      { scope: 'project', source: '本项目', description: '项目根版本', reference: '/shared-skill' },
    );
    assert.deepEqual(
      { scope: byName.get('local-only')?.scope, source: byName.get('local-only')?.source, reference: byName.get('local-only')?.reference },
      { scope: 'project', source: '本项目', reference: '/local-only' },
    );
    assert.deepEqual(
      { scope: byName.get('linked-skill')?.scope, source: byName.get('linked-skill')?.source, reference: byName.get('linked-skill')?.reference },
      { scope: 'system', source: '个人', reference: '/linked-skill' },
    );
    assert.deepEqual(
      { scope: byName.get('builtin-guide')?.scope, source: byName.get('builtin-guide')?.source, reference: '/builtin-guide' },
      { scope: 'system', source: '内置', reference: '/builtin-guide' },
    );
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
