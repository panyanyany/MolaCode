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

/** 仅在小写映射改变 UTF-16 长度时创建偏移表，兼容 İ 等展开字符。 */
function foldWithOffsets(text: string): { value: string; offsets?: number[] } {
  const value = text.toLowerCase();
  if (value.length === text.length) return { value };
  const offsets: number[] = [];
  let offset = 0;
  for (const character of text) {
    const folded = character.toLowerCase();
    for (let i = 0; i < folded.length; i++) offsets.push(offset);
    offset += character.length;
  }
  return { value, offsets };
}

/** 连续命中优先，否则逐个消费字符，返回原文 UTF-16 位置供排序和高亮共用。 */
export function skillMatchPositions(text: string, query: string): number[] {
  if (!query) return [];
  const source = foldWithOffsets(text);
  const word = query.toLowerCase();
  const exact = source.value.indexOf(word);
  const indices: number[] = [];
  let cursor = Math.max(0, exact);
  for (const ch of word) {
    const next = source.value.indexOf(ch, cursor);
    if (next < 0) return [];
    const originalOffset = source.offsets?.[next] ?? next;
    if (indices[indices.length - 1] !== originalOffset) indices.push(originalOffset);
    cursor = next + ch.length;
  }
  return indices;
}

type RankedSkill<T> = { item: T; namePositions: number[]; descriptionPositions: number[] };

/** 每项只计算一次匹配，排序与行内高亮消费同一组位置。 */
export function rankSkillMatches<T extends SkillItem>(
  items: readonly T[], query = '', scope: SkillItem['scope'] | 'all' = 'all', fuzzy = false,
): RankedSkill<T>[] {
  const keyword = query.trim().toLowerCase();
  const tiers: RankedSkill<T>[][] = [[], [], [], [], [], []];
  for (const item of items) {
    if (scope !== 'all' && item.scope !== scope) continue;
    const name = item.name.toLowerCase();
    // 工具栏仅按连续子串搜索。行内筛选与高亮共用位置，未命中的字段也只计算一次。
    const namePositions = fuzzy ? skillMatchPositions(item.name, keyword) : [];
    const descriptionPositions = fuzzy ? skillMatchPositions(item.description, keyword) : [];
    let tier = -1;
    if (!keyword || name === keyword) tier = 0;
    else if (name.startsWith(keyword)) tier = 1;
    else if (name.includes(keyword)) tier = 2;
    else if (namePositions.length) tier = 3;
    else if (item.description.toLowerCase().includes(keyword)) tier = 4;
    else if (descriptionPositions.length) tier = 5;
    if (tier >= 0) tiers[tier].push({ item, namePositions, descriptionPositions });
  }
  return tiers.flatMap(group => group.sort((a, b) =>
    (b.item.score ?? 0) - (a.item.score ?? 0)
    || (b.item.lastUsed ?? 0) - (a.item.lastUsed ?? 0)
    || collator.compare(a.item.name, b.item.name)
    || collator.compare(a.item.id, b.item.id)));
}

/** 排序保留原始条目及其来源绑定，不改写共享目录。 */
export function rankSkills<T extends SkillItem>(
  items: readonly T[], query = '', scope: SkillItem['scope'] | 'all' = 'all', fuzzy = false,
): T[] {
  return rankSkillMatches(items, query, scope, fuzzy).map(match => match.item);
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
