import { SkillDirectoryError, type NativeSkill, type SkillAdapter } from './skill-directory';

const sources = new Map([['repo', '本项目'], ['user', '个人'], ['system', '内置'], ['admin', '管理员']]);

/** 只采用原生目录的名称与可见性。插件命名空间由 Codex 决定，不能从路径推断。 */
export function createCodexSkillAdapter(manager: { listSkills(cwd: string): Promise<unknown> }): SkillAdapter {
  return async ({ cwd }) => {
    const reply = await manager.listSkills(cwd).catch(error => {
      if (error?.code === -32601) throw new SkillDirectoryError('unsupported', '当前 Codex 版本不支持技能目录。');
      throw error;
    }) as { data?: { cwd: string; skills: NativeEntry[]; errors?: unknown[] }[] };
    const entry = reply?.data?.find(row => row.cwd === cwd);
    if (!Array.isArray(entry?.skills)) throw new Error('Codex 未返回当前目录的技能列表');
    const skills: NativeSkill[] = [];
    const groups = new Map<string, NativeSkill[]>();
    for (const item of entry.skills) {
      const { name, path, description, scope, pluginId } = item;
      const source = pluginId ? `插件 ${pluginId}` : sources.get(scope);
      if (!source || item.enabled !== true || !name || !path) continue;
      const skill: NativeSkill = {
        name, path, description: description || '', source,
        scope: scope === 'repo' ? 'project' : 'system', reference: `$${name}`,
      };
      skills.push(skill);
      const key = JSON.stringify([scope, source, name]);
      const group = groups.get(key) || [];
      group.push(skill);
      groups.set(key, group);
    }
    // 同类来源也可能包含重名条目，只公开稳定编号，保留路径用于原生提交。
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const paths = [...new Set(group.map(item => item.path))].sort();
      if (paths.length > 1) {
        for (const item of group) item.source += ` · ${paths.indexOf(item.path) + 1}`;
      }
    }
    // 只暴露是否缺项。原生错误包含插件路径和本地配置。
    const partial = !!entry.errors?.length;
    if (partial && !skills.length) throw new SkillDirectoryError('unavailable', '技能目录读取失败，请重试。');
    return { skills, partial };
  };
}

type NativeEntry = {
  name: string; path: string; description: string; scope: string; enabled: boolean; pluginId?: string | null;
};
