import { sessionSettings } from '../src/shared/session-settings';
import { normalizeServerAgent } from './agent-registry';
import { normalizeAgySessionOptions } from './agy-options-cache';
import { reconcileSessionReadState } from './session-read-state';

type Metadata = Record<string, any>;

/** 允许跨正文写入保留的设置字段。原生身份和聊天内容不属于这个集合。 */
const fields = [
  'model', 'permissionMode', 'permissionModeRevision', 'reasoningEffort',
  'codexProviderOverride', 'claudeProviderOverride', 'agyOptionsSelection', 'agyOptionsSnapshot',
] as const;

/** 在 SQLite 写事务内比较旧值，一次模型变更连带强度回退只增加一个版本。 */
export function reconcileStoredSettings(previous: Metadata, next: Metadata): void {
  const revision = previous.settingsRevision ?? 0;
  if ((next.settingsRevision ?? 0) < revision) {
    // 旧回合的收尾可能持有过时的会话对象，只让它更新正文。
    for (const key of [...fields, 'agyOptionsConfirmedAt', 'settingsRevision']) {
      if (key in previous) next[key] = previous[key];
      else delete next[key];
    }
    return;
  }
  const changed = fields.some(key => JSON.stringify(previous[key] ?? null) !== JSON.stringify(next[key] ?? null));
  if (changed || revision) next.settingsRevision = revision + Number(changed);
}

/**
 * 协调独立于正文回合的纯元数据字段（如视觉旗子标记 `flagged`）：
 * 仅用于全量正文回写 `saveSession`，防止后台回合结束回写旧内存快照时覆盖并发打标状态。
 * 注意：不得并入 `reconcileStoredSettings`，否则 `updateSessionMeta` 自身会回滚标记变更。
 */
export function reconcileTurnIndependentMeta(previous: Metadata, next: Metadata): void {
  if (previous.flagged === true) next.flagged = true;
  else delete next.flagged;
  // 未读状态跨正文回写独立存储；旧运行快照不能覆盖已确认的回执。
  reconcileSessionReadState(previous, next);
}

/** 只投影可公开的设置。原生 ID、目录凭据和会话内容一律不进入查询回执。 */
export function projectSessionSettings(meta: Metadata, options?: unknown) {
  const agent = normalizeServerAgent(meta.agent);
  // 增量通知可能没有目录，历史数据也可能残留已重置身份的选项。
  if (agent === 'agy' && options === undefined && Object.values<Metadata>(meta.runtimeContexts?.agy ?? {}).some(item => item?.runtimeId)) {
    options = meta.agyOptionsSnapshot;
  }
  return sessionSettings({
    sessionId: meta.id, agent, settingsRevision: meta.settingsRevision,
    mode: meta.permissionMode, permissionModeRevision: meta.permissionModeRevision,
    model: meta.model, reasoningEffort: meta.reasoningEffort,
    codexProviderOverride: meta.codexProviderOverride, claudeProviderOverride: meta.claudeProviderOverride,
    // 完整读取明确返回 null 时清空上一上下文，省略字段的增量通知保留已有值。
    agyOptions: agent === 'agy' ? normalizeAgySessionOptions(options) ?? (options === null ? {} : undefined) : undefined,
  });
}

/** 仅需要原生发现的 Agent 注册适配器，普通会话一次元数据读取即可完成查询。 */
export function createSessionSettingsReader(deps: {
  readMeta(id: string): Metadata | null;
  adapters: Record<string, {
    refresh(id: string): Promise<void>;
    project(meta: Metadata): ReturnType<typeof projectSessionSettings>;
  }>;
}) {
  return async function read(sessionId: string, agent: string) {
    const meta = deps.readMeta(sessionId);
    if (!meta || !agent || normalizeServerAgent(meta.agent) !== agent) throw new Error('会话不存在或 Agent 已变更');
    const adapter = Object.prototype.hasOwnProperty.call(deps.adapters, agent) ? deps.adapters[agent] : undefined;
    if (!adapter) return projectSessionSettings(meta);
    await adapter.refresh(sessionId);
    // 原生 I/O 期间可能发生设置变更，必须将最新版本和对应内容一起读取。
    const current = deps.readMeta(sessionId);
    if (!current || normalizeServerAgent(current.agent) !== agent) throw new Error('会话已变更');
    return adapter.project(current);
  };
}
