/** 技能菜单只使用可公开的元数据，原生路径和正文由服务端保管。 */
export interface SkillItem {
  id: string;
  name: string;
  description: string;
  scope: 'system' | 'project';
  source: string;
  reference: string;
  score?: number;
  lastUsed?: number;
}

/** 草稿引用区间使用输入框的 UTF-16 下标，包含起点、不包含终点。 */
export interface SkillBinding {
  id: string;
  start: number;
  end: number;
}

/** 菜单读取和草稿预检使用相同的公开目录，统计降级不妨碍选择。 */
export interface SkillList {
  items: SkillItem[];
  scoredAt?: number;
  /** 从目录计分时刻到首条使用记录过期的间隔，分数推送不重置它。 */
  scoreTtlMs?: number;
  warning?: string;
  partial?: boolean;
  unsupported?: string;
}

/** 服务端只推送已受理技能的权威分数，不向其他项目下发名称、路径或会话信息。 */
export interface SkillUsageUpdate {
  scoredAt: number;
  scores: Record<string, { score: number; lastUsed: number }>;
  warning?: string;
}
