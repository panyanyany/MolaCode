import path from 'node:path';
import type { SERVER_AGENT_IDS } from './agent-registry';
import type { SkillAgent } from '../src/shared/skill-references';
import { createAgySkillAdapter } from './agy-skills';
import { createLocalSkillAdapter } from './local-skill-scanner';
import type { SkillAdapter } from './skill-directory';

type Capabilities = {
  [Agent in typeof SERVER_AGENT_IDS[number]]: Agent extends SkillAgent ? SkillAdapter : string;
};

export interface SkillAdapterOverrides {
  homeDir?: string;
  agy?: SkillAdapter;
  claude?: SkillAdapter;
  opencode?: SkillAdapter;
  hermes?: SkillAdapter;
  genericagent?: SkillAdapter;
}

/** 底层统一通过本地目录扫描发现技能，支持按 Agent 接入原生扩展（如 Codex 的 skills/list）；沙箱通道保留隔离限制。 */
export function createSkillAdapters(codex: SkillAdapter, overrides: SkillAdapterOverrides = {}): Capabilities {
  const { homeDir } = overrides;
  return {
    codex,
    agy: overrides.agy ?? createAgySkillAdapter({ homeDir }),
    claude: overrides.claude ?? createLocalSkillAdapter({
      homeDir,
      projectDirs: [['.claude', 'skills'], ['.agents', 'skills']],
      resolveGlobalRoots: home => [
        { dir: path.join(home, '.claude', 'skills'), source: '个人' },
        { dir: path.join(home, '.agents', 'skills'), source: '个人' },
      ],
    }),
    opencode: overrides.opencode ?? createLocalSkillAdapter({
      homeDir,
      projectDirs: [['.opencode', 'skills'], ['.claude', 'skills'], ['.agents', 'skills']],
      resolveGlobalRoots: home => [
        { dir: path.join(home, '.config', 'opencode', 'skills'), source: '个人' },
        { dir: path.join(home, '.claude', 'skills'), source: '个人' },
        { dir: path.join(home, '.agents', 'skills'), source: '个人' },
      ],
    }),
    hermes: overrides.hermes ?? createLocalSkillAdapter({
      homeDir,
      projectDirs: [['.hermes', 'skills'], ['.agents', 'skills']],
      resolveGlobalRoots: home => [
        { dir: path.join(home, '.hermes', 'skills'), source: '个人' },
        { dir: path.join(home, '.agents', 'skills'), source: '个人' },
      ],
    }),
    genericagent: overrides.genericagent ?? createLocalSkillAdapter({
      homeDir,
      projectDirs: [['.agents', 'skills']],
      resolveGlobalRoots: home => [
        { dir: path.join(home, '.agents', 'skills'), source: '个人' },
      ],
    }),
    relay: '中转沙箱返回的技能列表缺少来源，无法区分系统和本项目技能。',
  };
}
