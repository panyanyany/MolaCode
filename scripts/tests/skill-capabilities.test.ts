import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexSkillAdapter } from '../../srv/codex-skills';
import { createSkillAdapters } from '../../srv/skill-capabilities';
import { createSkillDirectory } from '../../srv/skill-directory';

/** 仅替换 Codex 的原生列表响应，模拟本机项目有技能的环境。 */
const adapters = createSkillAdapters(createCodexSkillAdapter({
  async listSkills(cwd) {
    if (cwd === '/offline') throw new Error('本机暂时离线');
    return { data: [{ cwd, skills: [
      { name: 'review', path: cwd + '/review/SKILL.md', scope: 'repo', enabled: true },
    ] }] };
  },
}));

const read = createSkillDirectory({
  readMeta: id => ({ id, agent: id === 'offline' ? 'codex' : id, cwd: id === 'offline' ? '/offline' : '/project' }),
  adapters,
});

test('反重力会话无法确定技能来源时明确提示，区别于原生目录读取故障', async () => {
  await assert.rejects(read('agy', 'agy'), { code: 'unsupported', message: /反重力.*来源/ });
  await assert.rejects(read('offline', 'codex'), { code: 'unavailable', message: /重试/ });
});

test('同一项目从 Codex 切换中转沙箱时说明来源限制，不显示宿主机的项目技能', async () => {
  const host = await read('codex', 'codex');
  assert.deepEqual(host.items.map(item => [item.name, item.scope]), [['review', 'project']]);
  await assert.rejects(read('relay', 'relay'), { code: 'unsupported', message: /中转沙箱.*来源/ });
});

test('切换网页会话后显示各自的技能限制，避免返回笼统的不可用消息', async () => {
  for (const [agent, message] of [
    ['hermes', /Hermes.*技能指令/],
    ['genericagent', /GenericAgent.*技能目录/],
    ['claude', /Claude Code.*来源.*权限/],
    ['opencode', /OpenCode.*发送.*指定技能/],
  ] as const) {
    await assert.rejects(read(agent, agent), { code: 'unsupported', message });
  }
});
