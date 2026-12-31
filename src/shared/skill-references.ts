import type { SkillBinding, SkillItem } from './skill-menu';

/** 只在支持技能引用的通道识别引用。客户端预检和服务端入口共用。 */
const skillPrefixes = {
  codex: '$',
  agy: '/',
  claude: '/',
  opencode: '/',
  hermes: '/',
  genericagent: '/',
} as const;
export type SkillAgent = keyof typeof skillPrefixes;

/** 判断当前 Agent 是否支持技能菜单与引用校验。 */
export function isSkillAgent(agent: string): agent is SkillAgent {
  return Object.prototype.hasOwnProperty.call(skillPrefixes, agent);
}

/** 计算给定位置是否位于反引号或波浪线代码段内，避免把代码示例当成技能引用。 */
function isInsideCodeSpan(text: string, target: number): boolean {
  const fences = /`+|~{3,}/g;
  let code = '';
  let match: RegExpExecArray | null;
  while ((match = fences.exec(text)) && match.index < target) {
    if (!code) code = match[0];
    else if (code === match[0]) code = '';
  }
  return Boolean(code);
}

/** 校验技能引用左右分隔边界及示例引导词，供斜杠与 $ 两套前缀共用。 */
function hasValidReferenceBoundary(text: string, start: number, end: number): boolean {
  if (end > text.length) return false;
  if (start && !/[\s，、。；：,;:]/.test(text[start - 1])) return false;
  if (end < text.length && !/[\s，、。；：？！,;:!?.]/.test(text[end])) return false;
  if (/(?:示例|例如|例子|example|e\.g\.)[\s:：]*$/i.test(text.slice(Math.max(0, start - 32), start))) return false;
  return true;
}

/** 排除示例、Markdown 代码、路径和常见环境变量，保留最终文本的 UTF-16 偏移。 */
function* references(text: string, agent: string, selected?: ReadonlyMap<number, SkillBinding>) {
  if (!isSkillAgent(agent)) return;
  if (skillPrefixes[agent] !== '$') {
    const yieldedStarts = new Set<number>();
    const first = /^\s*(\/[\w-]+(?::[\w-]+)?)(?=\s|$)/.exec(text);
    if (first && !/^\/(?:clear|model|mode|cost|compact|help)$/i.test(first[1])) {
      const start = first[0].length - first[1].length;
      const binding = selected?.get(start);
      const end = Math.max(binding?.end ?? 0, first[0].length);
      if (hasValidReferenceBoundary(text, start, end)) {
        yieldedStarts.add(start);
        yield { token: text.slice(start, end), start, end };
      }
    }
    if (!selected?.size) return;
    // 菜单显式插入的斜杠技能允许位于消息任意位置或单条消息多次出现，避免误伤正文的普通路径。
    const ordered = [...selected.values()].sort((a, b) => a.start - b.start);
    for (const binding of ordered) {
      if (yieldedStarts.has(binding.start)) continue;
      const { start, end } = binding;
      if (end > text.length || text[start] !== '/') continue;
      if (isInsideCodeSpan(text, start)) continue;
      if (!hasValidReferenceBoundary(text, start, end)) continue;
      yieldedStarts.add(start);
      yield { token: text.slice(start, end), start, end };
    }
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
    if (code || !hasValidReferenceBoundary(text, start, end)) continue;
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

/** 常见环境变量只在行内补全中暂时隐藏，发送校验仍排除这些名称。 */
export function isEnvironmentVariableQuery(query: string): boolean {
  return /^(?:PATH|HOME|SHELL|USER|PWD|LANG|TERM|TMPDIR)$/.test(query);
}

/** 只补全光标前独立的英文片段。手写引用和目录中的完整技能名仍按原规则校验。 */
export function inlineSkillAt(text: string, end: number) {
  const match = /\$([a-zA-Z_-]*)$/.exec(text.slice(0, end));
  if (!match || !hasValidReferenceBoundary(text, match.index, end) || isInsideCodeSpan(text, match.index)) return null;
  const query = match[1];
  return { start: match.index, end, query };
}
