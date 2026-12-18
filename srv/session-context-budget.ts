/** 预算只处理已清理的消息。摘录只能读取可见正文，避免把文件路径或问答 JSON 切成两半。 */
type HistoryEntry = {
  message: { role: 'user' | 'assistant'; content: string };
  excerptText?: string;
  attachmentCount: number;
  expired: number;
};

export const MESSAGE_OVERHEAD = 8;
const EXCERPT_LABEL = '[历史摘录]\n';
const GAP = ' … ';

// 用整数表示六分之一 token，避免浮点累积让刚好可放下的英文片段越界。
function units(point: number) {
  return point < 128 ? 2 : point > 0xffff ? 9 : 6;
}

/** 对混合中英文、代码和补充平面字符作本地估算，实际用量以运行时回执为准。 */
export function estimateTokens(text: string) {
  let total = 0;
  for (const char of text) total += units(char.codePointAt(0)!);
  return Math.ceil(total / 6);
}

/** 同时保留开头的意图与末尾的决定。按码点从两端扫描，不为超长正文分配字符数组。 */
function excerpt(text: string, tokens: number) {
  const available = tokens - MESSAGE_OVERHEAD - estimateTokens(EXCERPT_LABEL + GAP);
  if (available < 8 || !text) return '';
  if (estimateTokens(text) <= available) return EXCERPT_LABEL + text;
  let start = 0;
  let end = text.length;
  let left = available * 6;
  while (start < end) {
    const point = text.codePointAt(start)!;
    if (left - units(point) < available * 3) break;
    start += point > 0xffff ? 2 : 1;
    left -= units(point);
  }
  while (end > start) {
    const last = text.charCodeAt(end - 1);
    const prev = last >= 0xdc00 && last <= 0xdfff && end > start + 1 ? end - 2 : end - 1;
    const cost = units(text.codePointAt(prev)!);
    if (left < cost) break;
    end = prev;
    left -= cost;
  }
  return EXCERPT_LABEL + text.slice(0, start) + GAP + text.slice(end);
}

/** 从尾部选取连续的完整回合，再按原始顺序合入保留角色的本地摘录。 */
export function planHistory(entries: HistoryEntry[], budget: number, text: unknown = '') {
  const costs = entries.map(entry => estimateTokens(entry.message.content) + MESSAGE_OVERHEAD);
  const selected = new Map<number, HistoryEntry>();
  let remaining = budget;
  let summarizedCount = 0;
  function lastIndex(role: HistoryEntry['message']['role'], end: number) {
    for (let index = end - 1; index >= 0; index--) {
      if (entries[index].message.role === role) return index;
    }
    return -1;
  }
  const lastReply = lastIndex('assistant', entries.length);
  const confirmation = estimateTokens(String(text ?? '').trim()) <= 12;
  const overflow = costs.reduce((total, cost) => total + cost, 0) > budget;
  // 短确认可能紧随多条追加指令，优先给上一条助手结论留出空间。
  const reserve = overflow ? Math.floor(budget * (confirmation ? 0.2 : 0.25)) : 0;
  let boundary = entries.length;
  while (boundary > 0) {
    let start = boundary - 1;
    let cost = costs[start];
    while (start > 0 && entries[start].message.role !== 'user') cost += costs[--start];
    const hasReply = lastReply >= start;
    if (cost > remaining - reserve && !(boundary === entries.length && hasReply && cost <= remaining)) break;
    for (let i = start; i < boundary; i++) selected.set(i, entries[i]);
    remaining -= cost;
    boundary = start;
  }

  // 先尝试完整纳入候选消息。片段保留源索引，防止同文消息互相覆盖或多次摘要。
  function include(index: number, limit: number) {
    if (index < 0 || index >= boundary || selected.has(index)) return;
    const entry = entries[index];
    const allowance = Math.min(remaining, limit);
    if (costs[index] <= allowance) {
      selected.set(index, entry);
      remaining -= costs[index];
      return;
    }
    const content = excerpt(entry.excerptText ?? entry.message.content, allowance);
    if (!content) return;
    selected.set(index, { message: { role: entry.message.role, content }, attachmentCount: 0, expired: 0 });
    remaining -= MESSAGE_OVERHEAD + estimateTokens(content);
    summarizedCount++;
  }
  if (boundary > 0 && remaining > 0) {
    const latest = boundary - 1;
    const reply = confirmation && lastReply >= 0 && lastReply < boundary ? lastReply : latest;
    const request = lastIndex('user', boundary);
    // 完整回合本身过长时，也要给助手方案和对应问题分别留空间。
    include(reply, remaining < 60 || request === reply ? remaining : Math.floor(remaining * 0.75));
    include(request, remaining);
    include(latest, remaining);
    include(0, remaining);
  }
  const includedEntries = [...selected].sort(([a], [b]) => a - b).map(([, entry]) => entry);
  return {
    messages: includedEntries.map(entry => entry.message),
    estimatedTokens: budget - remaining,
    summarizedCount,
    omittedCount: entries.length - selected.size,
    includedEntries,
  };
}
