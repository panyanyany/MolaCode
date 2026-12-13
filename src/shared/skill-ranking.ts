import type { SkillItem, SkillList, SkillUsageUpdate } from './skill-menu';

// 计分、存储清理与目录刷新使用同一时间窗口。
export const SKILL_WINDOW_MS = 30 * 86_400_000;

/** 用服务端时间计算一次成功引用的贡献，按实际经过的天数连续衰减。 */
export function skillWeight(timestampMs: number, nowMs: number): number {
  const age = nowMs - timestampMs;
  return age >= 0 && age < SKILL_WINDOW_MS ? 2 ** (-age / 86_400_000 / 7) : 0;
}

// 固定比较语言，避免不同终端跟随各自的系统语言重排。
const collator = new Intl.Collator('zh-CN');

/** 每项只进入最优匹配档，避免在排序比较中重复搜索长描述。 */
function matchTier(item: SkillItem, keyword: string): number {
  if (!keyword) return 0;
  const name = item.name.toLowerCase();
  if (name === keyword) return 0;
  if (name.startsWith(keyword)) return 1;
  if (name.includes(keyword)) return 2;
  return item.description.toLowerCase().includes(keyword) ? 3 : -1;
}

/** 排序保留原始条目及其来源绑定，不改写共享目录。 */
export function rankSkills<T extends SkillItem>(
  items: readonly T[], query = '', scope: SkillItem['scope'] | 'all' = 'all',
): T[] {
  const keyword = query.trim().toLowerCase();
  const tiers: T[][] = [[], [], [], []];
  for (const item of items) {
    if (scope !== 'all' && item.scope !== scope) continue;
    const tier = matchTier(item, keyword);
    if (tier >= 0) tiers[tier].push(item);
  }
  return tiers.flatMap(group => group.sort((a, b) =>
    (b.score ?? 0) - (a.score ?? 0)
    || (b.lastUsed ?? 0) - (a.lastUsed ?? 0)
    || collator.compare(a.name, b.name)
    || collator.compare(a.id, b.id)));
}

/** 所有分数对齐到同一个服务端时刻，重复回执按绝对值覆盖，不会二次计分。 */
export function applySkillUsage(list: SkillList, update: SkillUsageUpdate): SkillList {
  const { scores, scoredAt, warning } = update;
  if (scoredAt < (list.scoredAt ?? 0)) return list;
  const decay = skillWeight(list.scoredAt ?? scoredAt, scoredAt);
  const items = list.items.map(item => {
    if (warning) return { ...item, score: undefined, lastUsed: undefined };
    if (scores[item.id]) return { ...item, ...scores[item.id] };
    return item.score ? { ...item, score: item.score * decay } : item;
  });
  return { ...list, items, scoredAt, warning };
}
