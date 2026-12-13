import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCodexSkillAdapter } from '../../srv/codex-skills';
import { createSkillAdapters } from '../../srv/skill-capabilities';
import { createSkillDirectory } from '../../srv/skill-directory';

async function writeSkill(root: string, dirName: string, description: string) {
  const dir = path.join(root, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${dirName}\ndescription: ${description}\n---\n`, 'utf8');
}

test('Codex 走原生扩展，本地 Agent 统一走目录扫描，Relay 保持沙箱隔离', async () => {
  const sandbox = await mkdtemp(path.join(os.tmpdir(), 'skill-capabilities-'));
  try {
    const homeDir = path.join(sandbox, 'home');
    const projectDir = path.join(sandbox, 'project');
    await mkdir(path.join(projectDir, '.git'), { recursive: true });

    await writeSkill(path.join(projectDir, '.agents', 'skills'), 'shared-repo', '项目通用技能');
    await writeSkill(path.join(homeDir, '.claude', 'skills'), 'claude-personal', 'Claude 个人技能');
    await writeSkill(path.join(homeDir, '.config', 'opencode', 'skills'), 'opencode-personal', 'OpenCode 个人技能');
    await writeSkill(path.join(homeDir, '.hermes', 'skills'), 'hermes-personal', 'Hermes 个人技能');
    await writeSkill(path.join(homeDir, '.agents', 'skills'), 'agents-personal', '通用个人技能');

    const adapters = createSkillAdapters(createCodexSkillAdapter({
      async listSkills(cwd) {
        if (cwd === '/offline') throw new Error('本机暂时离线');
        return { data: [{ cwd, skills: [
          { name: 'review', path: cwd + '/review/SKILL.md', scope: 'repo', enabled: true },
        ] }] };
      },
    }), { homeDir });

    const read = createSkillDirectory({
      readMeta: id => ({ id, agent: id === 'offline' ? 'codex' : id, cwd: id === 'offline' ? '/offline' : projectDir }),
      adapters,
    });

    const codex = await read('codex', 'codex');
    assert.deepEqual(codex.items.map(item => [item.name, item.scope, item.reference]), [['review', 'project', '$review']]);
    await assert.rejects(read('offline', 'codex'), { code: 'unavailable', message: /重试/ });

    const claude = await read('claude', 'claude');
    assert.deepEqual(claude.items.map(item => item.name), ['shared-repo', 'claude-personal', 'agents-personal']);
    assert.equal(claude.items[0].reference, '/shared-repo');

    const opencode = await read('opencode', 'opencode');
    assert.deepEqual(opencode.items.map(item => item.name), ['shared-repo', 'opencode-personal', 'claude-personal', 'agents-personal']);

    const hermes = await read('hermes', 'hermes');
    assert.deepEqual(hermes.items.map(item => item.name), ['shared-repo', 'hermes-personal', 'agents-personal']);

    const generic = await read('genericagent', 'genericagent');
    assert.deepEqual(generic.items.map(item => item.name), ['shared-repo', 'agents-personal']);

    const agy = await read('agy', 'agy');
    assert.deepEqual(agy.items.map(item => item.name), ['shared-repo', 'agents-personal']);

    await assert.rejects(read('relay', 'relay'), { code: 'unsupported', message: /中转沙箱.*来源/ });
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
