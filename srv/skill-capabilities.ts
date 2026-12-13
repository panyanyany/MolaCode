import type { SERVER_AGENT_IDS } from './agent-registry';
import type { SkillAgent } from '../src/shared/skill-references';
import type { SkillAdapter } from './skill-directory';

type Capabilities = {
  [Agent in typeof SERVER_AGENT_IDS[number]]: Agent extends SkillAgent ? SkillAdapter : string;
};

/** 有原生调用能力的通道注册目录读取器，其余通道只登记限制原因。 */
export function createSkillAdapters(codex: SkillAdapter): Capabilities {
  return {
    codex,
    claude: '网页暂时无法确认 Claude Code 技能的来源和调用权限。',
    opencode: '当前 OpenCode 网页发送通道无法指定技能。',
    agy: '反重力网页会话暂时无法确认技能来源或区分同名技能。',
    relay: '中转沙箱返回的技能列表缺少来源，无法区分系统和本项目技能。',
    hermes: 'Hermes 网页会话暂未接入技能指令。',
    genericagent: 'GenericAgent 网页会话暂未接入技能目录。',
  };
}
