import { resolveSkillReferences } from '../src/shared/skill-references';
import { createHash } from 'node:crypto';
import type { SkillItem } from '../src/shared/skill-menu';
import { isValidSessionId } from './session-sqlite-codec';
import { normalizeServerAgent } from './agent-registry';
import type { SessionLike } from './process-runner-types';

export interface SkillContext {
  sessionId: string;
  agent: string;
  cwd: string;
  projectId: string | null;
}

/** 适配器只提供实际可引用的原生技能，path 由对应的 Agent 解释。 */
export type NativeSkill = Omit<SkillItem, 'id' | 'score' | 'lastUsed'> & { path: string; enabled?: boolean };
export type SkillAdapter = (context: SkillContext) => Promise<{ skills: readonly NativeSkill[]; partial?: boolean }>;

export class SkillDirectoryError extends Error {
  constructor(readonly code: 'unsupported' | 'missing' | 'forbidden' | 'stale' | 'unavailable', message: string) {
    super(message);
  }
}

/** 系统项跨项目共享。历史会话若未绑定项目，按原生工作目录隔离项目项。 */
function publicSkill(context: SkillContext, skill: NativeSkill): SkillItem {
  const { name, scope, source, description, reference } = skill;
  const owner = scope === 'project' ? context.projectId || context.cwd : null;
  const id = createHash('sha256').update(JSON.stringify([
    context.agent, scope, owner, skill.path, name,
  ])).digest('hex');
  return { id, name, scope, source, description, reference };
}

/** 目录供菜单和发送共用。只把 items 投影给浏览器，服务端从同一份目录解析原生选择。 */
export function createSkillDirectory(deps: {
  readMeta(id: string): SessionLike | null;
  adapters: Record<string, SkillAdapter | string>;
  canRead?(meta: SessionLike): boolean;
}) {
  /** 会话身份与插件工作目录均由服务端决定，调用端只能提供用于比对的 Agent。 */
  function authorize(sessionId: string, expectedAgent?: string): SkillContext {
    const meta = isValidSessionId(sessionId) && deps.readMeta(sessionId);
    if (!meta) throw new SkillDirectoryError('missing', '会话不存在，请先进入会话。');
    const agent = normalizeServerAgent(meta.agent);
    if (meta.id !== sessionId || (expectedAgent !== undefined && agent !== expectedAgent)) {
      throw new SkillDirectoryError('stale', '会话或 Agent 已变更，请重新打开技能菜单。');
    }
    if (deps.canRead && !deps.canRead(meta)) throw new SkillDirectoryError('forbidden', '无权读取此会话的技能。');
    if (!meta.cwd) throw new SkillDirectoryError('unavailable', '会话工作目录不可用。');
    return { sessionId, agent, cwd: meta.cwd, projectId: meta.projectId || null };
  }

  return async function read(sessionId: string, expectedAgent?: string) {
    const context = authorize(sessionId, expectedAgent);
    const { agent } = context;
    const adapter = deps.adapters[agent];
    if (typeof adapter !== 'function') {
      throw new SkillDirectoryError('unsupported', adapter || '当前 Agent 暂不支持技能菜单。');
    }
    let result: Awaited<ReturnType<SkillAdapter>>;
    try {
      result = await adapter(context);
    } catch (error) {
      // 适配器显式标注的错误可对外展示；原生异常可能带目录、账号等私有信息。
      if (error instanceof SkillDirectoryError) throw error;
      const failure = new SkillDirectoryError('unavailable', '技能读取失败，请重试。');
      throw Object.defineProperty(failure, 'cause', { value: error });
    }
    // 原生调用期间项目可能已切换，归属和权限都必须重新检查。
    const current = authorize(sessionId, agent);
    if (current.cwd !== context.cwd || current.projectId !== context.projectId) {
      throw new SkillDirectoryError('stale', '项目已变更，请重新打开技能菜单。');
    }
    const native = new Map<string, NativeSkill>();
    const items: SkillItem[] = [];
    for (const skill of result.skills) {
      if (skill.enabled === false) continue;
      const item = publicSkill(context, skill);
      if (native.has(item.id)) continue;
      native.set(item.id, skill);
      items.push(item);
    }
    function resolve(id: string) {
      const skill = native.get(id);
      if (!skill) throw new SkillDirectoryError('stale', '技能已失效，请重新选择来源。');
      return skill;
    }
    return {
      context, items, resolve, partial: result.partial,
      /** 文本与身份使用同一份目录校验，仅在服务端解析路径并按消息去重。 */
      resolveReferences(text: string, bindings?: unknown) {
        const skillBindings = resolveSkillReferences(text, agent, items, bindings);
        const skillIds = [...new Set(skillBindings.map(binding => binding.id))];
        return { skillBindings, skillIds, skills: skillIds.map(resolve) };
      },
    };
  };
}
