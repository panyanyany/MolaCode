import type { RuntimeEntryLike, SessionLike } from './process-runner-types';

type ResetDependencies = {
  activeProcesses: Map<string, RuntimeEntryLike>;
  loadSession(id: string): SessionLike | null;
  saveSession(session: SessionLike): void;
  stopRuntime(session: SessionLike): Promise<void>;
  clearRuntimeSessionId(session: SessionLike, options: { agent: string }): void;
  onCommitted?: (session: SessionLike) => void;
  onPostCommitError?: (id: string, error: unknown, stage?: 'onCommitted' | 'publish' | 'afterCommit') => void;
};

export type ContextResetPlan<P> = {
  prepare(session: SessionLike): P | Promise<P>;
  beforeCommit?: (session: SessionLike, plan: P) => Promise<void>;
  apply(session: SessionLike, plan: P): void;
  /** 提交后的本地维护，与实时广播分别记录失败阶段。 */
  afterCommit?: (session: SessionLike, plan: P) => void;
  publish?: (session: SessionLike, plan: P) => boolean | void;
  /** 同步交接给发送入口；释放互斥到登记 activeProcesses 之间不得 await。 */
  resume?: (session: SessionLike, plan: P) => void;
};

/** 比较上下文身份与正文，允许等待期间改标题/设置，拒绝覆盖历史及运行时变更。 */
function contextIdentity(session: SessionLike): string {
  return JSON.stringify([
    session.agent, session.messages, session.runtimeContexts,
    session.codexThreadId, session.claudeSessionId,
    session.codexRuntimeFingerprint, session.claudeRuntimeFingerprint,
    session.importedRolloutPath, session.pendingThreadCarryover,
  ]);
}

/** 所有用户触发的上下文重置共用一个互斥和提交边界；进程退出不等于数据已提交。 */
export function createSessionContextReset(deps: ResetDependencies) {
  const resetting = new Set<string>();
  return {
    isResetting: (id: string) => resetting.has(id),
    async run<P>(id: string, operation: ContextResetPlan<P>) {
      if (!/^[A-Za-z0-9-]+$/.test(id)) throw new Error('无效会话 ID');
      if (resetting.has(id)) throw new Error('会话正在重置或清理，请稍后再操作');
      if (deps.activeProcesses.has(id)) throw new Error('当前会话正在处理中，请先停止或等待完成');
      resetting.add(id);
      try {
        const original = deps.loadSession(id);
        if (!original) throw new Error('会话不存在或已被删除');
        // 隔离存储层返回的内存对象，失败前不允许清身份或裁剪原始数组。
        const snapshot = structuredClone(original);
        const identity = contextIdentity(snapshot);
        const prepared = operation.prepare(snapshot);
        const plan = prepared instanceof Promise ? await prepared : prepared;
        const readCurrent = () => {
          const current = deps.loadSession(id);
          if (!current) throw new Error('会话已在重置期间删除');
          if (deps.activeProcesses.has(id) || contextIdentity(current) !== identity) {
            throw new Error('会话上下文已在重置期间变更，请重新操作');
          }
          return structuredClone(current);
        };
        readCurrent();
        await deps.stopRuntime(snapshot);
        let current = readCurrent();
        if (operation.beforeCommit) {
          await operation.beforeCommit(current, plan);
          current = readCurrent();
        }
        // 历史变更使所有渠道缓存失效，防止以后切换 Agent/Provider 又恢复旧正文。
        const agents = new Set([current.agent || 'claude', ...Object.keys(current.runtimeContexts || {})]);
        if (current.codexThreadId || current.codexRuntimeFingerprint) agents.add('codex');
        if (current.claudeSessionId || current.claudeRuntimeFingerprint) agents.add('claude');
        for (const agent of agents) deps.clearRuntimeSessionId(current, { agent });
        delete current.importedRolloutPath;
        // 问题属于旧上下文；截断、清空和重建后不能继续显示或复用其回答草稿。
        delete current.userInputRequests;
        operation.apply(current, plan);
        current.updated = new Date().toISOString();
        deps.saveSession(current);
        let synchronized = true;
        // 错误示范：把提交钩子和正文广播放在同一个 try，钩子失败会跳过旧有广播。
        try { deps.onCommitted?.(current); }
        catch (error) {
          synchronized = false;
          deps.onPostCommitError?.(id, error, 'onCommitted');
        }
        try {
          if (operation.publish?.(current, plan) === false) synchronized = false;
        }
        catch (error) {
          synchronized = false;
          deps.onPostCommitError?.(id, error, 'publish');
        }
        let maintenanceFailed = false;
        try { operation.afterCommit?.(current, plan); }
        catch (error) {
          maintenanceFailed = true;
          deps.onPostCommitError?.(id, error, 'afterCommit');
        }
        // 普通发送为同步准备并立即登记活动任务；同一 JS 调用栈内交接不会给其他请求插队。
        resetting.delete(id);
        try { operation.resume?.(current, plan); }
        catch (error) { throw Object.assign(new Error('上下文重置已保存，但后续任务启动失败，请重试发送'), { cause: error }); }
        return { synchronized, ...(maintenanceFailed ? { maintenanceFailed: true } : {}) };
      } finally { resetting.delete(id); }
    },
  };
}

export type SessionContextReset = ReturnType<typeof createSessionContextReset>;
