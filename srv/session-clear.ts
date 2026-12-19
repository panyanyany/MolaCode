import { readFile, rm } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import type { SessionLike } from './process-runner-types';
import { inspectSharedHistory, attachmentIds, type NativeHistoryTarget } from './session-history-targets';
import type { SessionContextReset } from './session-context-reset';
import type { SessionSqliteStore } from './session-sqlite-store';
import { attachmentMetaPath, resolveAttachmentStoragePath } from './attachment-store';
import { validateNativeHistoryTargets } from './agent-history';
import { createNativeHistoryGc, type NativeHistoryGc } from './native-history-gc';
import { clearSessionUnread } from './session-read-state';

interface ClearDependencies {
  contextReset: SessionContextReset;
  sessionsDir: string; attachmentsDir: string; rootDir: string;
  sessionStore?: SessionSqliteStore | null;
  deleteNativeHistory(session: SessionLike, targets: NativeHistoryTarget[]): Promise<void>;
  nativeHistoryGc?: NativeHistoryGc;
  sessionEventStore: { compact(session: SessionLike): boolean };
  publish(session: SessionLike): boolean | void;
}

export interface SessionClearResult {
  synchronized: boolean;
  maintenanceFailed?: boolean;
  /** 本次已落盘 Outbox 并转入后台异步回收的原生记录数。 */
  queuedNativeDeletions?: number;
}

/** 只删除存储根中的精确目标；附件 metadata 不能把清理指向项目代码或任意系统文件。 */
function inside(root: string, target: string): boolean {
  return dirname(resolve(target)) === resolve(root);
}

/**
 * 异步清理持有会话级互斥，并将「本地上下文重置」与「Agent 原生记录回收」解耦：
 * 先校验共享引用与目标合法性、清理本地独属资源，再提交空会话并广播；
 * 仅在本地会话确实已清空持久化后（afterCommit）才将旧原生目标写入 Outbox，并在后台异步触发回收。
 */
export function createSessionClearer(deps: ClearDependencies) {
  const contextReset = deps.contextReset;
  const ownsGc = !deps.nativeHistoryGc;
  const gc = deps.nativeHistoryGc ?? createNativeHistoryGc({
    sessionsDir: deps.sessionsDir,
    deleteNativeHistory: (session, targets) => deps.deleteNativeHistory(session, targets),
  });

  return {
    // 兼容旧导入/分发守卫：现在覆盖全部上下文重置操作。
    isClearing: contextReset.isResetting,
    gc,
    close() {
      if (ownsGc) gc.close();
    },
    async clear(id: string): Promise<SessionClearResult> {
      let enqueued = 0;
      const resetResult = await contextReset.run(id, {
        prepare: session => inspectSharedHistory(deps.sessionsDir, session, undefined, deps.sessionStore),
        beforeCommit: async (current, { targets, sharedAttachments }) => {
          // 在执行任何删除副作用之前先校验所有原生目标，未知 Agent 或非法 ID 立即拒绝。
          validateNativeHistoryTargets(targets);
          for (const attachmentId of attachmentIds(current)) {
            if (sharedAttachments.has(attachmentId)) continue;
            // 元数据损坏必须暴露，不能静默漏删附件后宣称空间已释放。
            let meta;
            try { meta = JSON.parse(await readFile(attachmentMetaPath(deps.attachmentsDir, attachmentId), 'utf8')); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            const target = resolveAttachmentStoragePath(deps.rootDir, meta);
            if (target && !inside(deps.attachmentsDir, target)) throw new Error('附件路径超出附件存储目录，未删除');
            if (target) await rm(target, { force: true });
            await rm(attachmentMetaPath(deps.attachmentsDir, attachmentId), { force: true });
          }
          await rm(join(deps.sessionsDir, '_generated-images', id), { recursive: true, force: true });
          await rm(join(deps.sessionsDir, `${id}-run`), { recursive: true, force: true });
        },
        apply(current) {
          current.messages = [];
          clearSessionUnread(current);
          delete current.importedRolloutPath;
          delete current.pendingThreadCarryover;
        },
        afterCommit(current, { targets }) {
          // 仅在 saveSession 成功清空本地映射后再写入 Outbox，避免重置中途失败导致误删在用原生历史。
          enqueued = gc.enqueue(current, targets);
          // 错误示范：把压缩异常归为广播失败，会掩盖磁盘中旧历史尚未释放。
          // 同序号 checkpoint 不重置事件序列；无序号时不存在可压缩的事件。
          deps.sessionEventStore.compact(current);
        },
        publish: current => deps.publish(current),
      });

      if (!enqueued) return resetResult;
      // 原生记录已持久化写入 Outbox，后台异步触发回收，不阻塞 /clear 响应。
      gc.triggerDrain({ force: true, sessionId: id });
      return { ...resetResult, queuedNativeDeletions: enqueued };
    },
  };
}
