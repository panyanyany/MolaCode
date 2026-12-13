import type { SkillBinding, SkillItem } from './skill-menu';

/** 只在支持精确投递的通道识别手打引用。客户端预检和服务端入口共用。 */
const skillPrefixes = { codex: '$' } as const;
export type SkillAgent = keyof typeof skillPrefixes;

/** 排除示例、Markdown 代码、路径和常见环境变量，保留最终文本的 UTF-16 偏移。 */
function* references(text: string, agent: string, selected?: ReadonlyMap<number, SkillBinding>) {
  if (skillPrefixes[agent] !== '$') {
    const first = /^\s*(\/[\w-]+(?::[\w-]+)?)(?=\s|$)/.exec(text);
    if (!first || /^\/(?:clear|model|mode|cost|compact|help)$/i.test(first[1])) return;
    const end = first[0].length;
    yield { token: first[1], start: end - first[1].length, end };
    return;
  }

  if (!text.includes('$')) return;
  let code = '';
  // 菜单区间允许原生目录中的完整名称，手打引用仍按独立词识别。
  const tokens = /`+|~{3,}|\$[\p{L}\p{N}_+-]*(?:[.:][\p{L}\p{N}_+-]+)*/gu;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(text))) {
    const start = match.index;
    if (match[0][0] !== '$') {
      if (!code) code = match[0];
      else if (code === match[0]) code = '';
      continue;
    }
    const binding = selected?.get(start);
    const end = Math.max(binding?.end ?? 0, tokens.lastIndex);
    if (code || (start && !/[\s，、。；：,;:]/.test(text[start - 1]))) continue;
    if (end < text.length && !/[\s，、。；：？！,;:!?.]/.test(text[end])) continue;
    if (/(?:示例|例如|例子|example|e\.g\.)[\s:：]*$/i.test(text.slice(Math.max(0, start - 32), start))) continue;
    if (!binding && /^\$[A-Z0-9_]*$/.test(match[0])) continue;
    if (binding) tokens.lastIndex = end;
    yield { token: text.slice(start, end), start, end };
  }
}

/** 编辑成示例、引号或代码后仅发送文字。换到不支持的通道仍须拦截原来源。 */
export function inspectSkillDraft(text: string, agent: string, bound: SkillBinding[]) {
  if (!Object.prototype.hasOwnProperty.call(skillPrefixes, agent)) return { bindings: bound, manual: false };
  const selected = indexBindings(bound);
  const bindings: SkillBinding[] = [];
  let manual = false;
  for (const { start, end } of references(text, agent, selected)) {
    const binding = selected.get(start);
    if (binding?.end === end) bindings.push(binding);
    else manual = true;
  }
  return { bindings, manual };
}

/** 普通消息走快速路径，无候选词时无需查询原生目录。 */
export function shouldCheckSkillReferences(text: string, agent?: string): boolean {
  // 还未读取会话元数据时，先排除所有支持通道都不可能命中的普通文本。
  for (const id of Object.keys(skillPrefixes)) {
    if (agent !== undefined && id !== agent) continue;
    if (!references(text, id).next().done) return true;
  }
  return false;
}

/** 暴露需重新选择的范围，便于在原草稿中修复歧义。 */
export class SkillReferenceError extends Error {
  constructor(readonly code: 'stale' | 'ambiguous', readonly start = 0, readonly end = 0) {
    super(code === 'stale' ? '技能引用已变更或失效，请重新选择。' : '存在同名技能，请在技能菜单中选择来源。');
  }
}

/** 按位置索引菜单绑定，拒绝畸形或重复的区间。 */
function indexBindings(raw: unknown) {
  if (!Array.isArray(raw)) throw new SkillReferenceError('stale');
  const byStart = new Map<number, SkillBinding>();
  for (const binding of raw) {
    if (!binding || typeof binding.id !== 'string' || !Number.isSafeInteger(binding.start)
      || !Number.isSafeInteger(binding.end) || binding.start < 0 || binding.end <= binding.start
      || byStart.has(binding.start)) throw new SkillReferenceError('stale');
    byStart.set(binding.start, binding);
  }
  return byStart;
}

/** 按实际发送的最终文本与当前目录核对。过期绑定不能回退到另一同名项。 */
export function resolveSkillReferences(text: string, agent: string, items: readonly SkillItem[], bindings: unknown = []): SkillBinding[] {
  const pending = indexBindings(bindings);
  const choices = new Map<string, SkillItem[]>();
  for (const item of items) {
    const group = choices.get(item.reference);
    if (group) group.push(item);
    else choices.set(item.reference, [item]);
  }
  const result: SkillBinding[] = [];
  for (const { token, start, end } of references(text, agent, pending)) {
    const candidates = choices.get(token);
    const selected = pending.get(start);
    if (selected) {
      if (selected.end !== end || end > text.length || !candidates?.some(item => item.id === selected.id)) {
        throw new SkillReferenceError('stale', start, end);
      }
      pending.delete(start);
      result.push({ id: selected.id, start, end });
    } else if (candidates) {
      if (candidates.length > 1) throw new SkillReferenceError('ambiguous', start, end);
      result.push({ id: candidates[0].id, start, end });
    }
  }
  for (const remaining of pending.values()) throw new SkillReferenceError('stale', remaining.start, remaining.end);
  return result;
}
