import { readFile, rm } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import type { SessionLike } from './process-runner-types';
import { inspectSharedHistory, attachmentIds, type NativeHistoryTarget } from './session-history-targets';
import type { SessionContextReset } from './session-context-reset';
import type { SessionSqliteStore } from './session-sqlite-store';
import { attachmentMetaPath, resolveAttachmentStoragePath } from './attachment-store';

interface ClearDependencies {
  contextReset: SessionContextReset;
  sessionsDir: string; attachmentsDir: string; rootDir: string;
  sessionStore?: SessionSqliteStore | null;
  deleteNativeHistory(session: SessionLike, targets: NativeHistoryTarget[]): Promise<void>;
  sessionEventStore: { compact(session: SessionLike): boolean };
  publish(session: SessionLike): boolean | void;
}

/** 只删除存储根中的精确目标；附件 metadata 不能把清理指向项目代码或任意系统文件。 */
function inside(root: string, target: string): boolean {
  return dirname(resolve(target)) === resolve(root);
}

/** 异步清理持有会话级互斥；失败保留正文和线程映射，已删除目标由适配器幂等重试。 */
export function createSessionClearer(deps: ClearDependencies) {
  const contextReset = deps.contextReset;
  return {
    // 兼容旧导入/分发守卫：现在覆盖全部上下文重置操作。
    isClearing: contextReset.isResetting,
    async clear(id: string): Promise<{ synchronized: boolean; maintenanceFailed?: boolean }> {
      return contextReset.run(id, {
        prepare: session => inspectSharedHistory(deps.sessionsDir, session, undefined, deps.sessionStore),
        beforeCommit: async (current, { targets, sharedAttachments }) => {
          await deps.deleteNativeHistory(current, targets);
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
          delete current.importedRolloutPath;
          delete current.pendingThreadCarryover;
        },
        afterCommit(current) {
          // 错误示范：把压缩异常归为广播失败，会掩盖磁盘中旧历史尚未释放。
          // 同序号 checkpoint 不重置事件序列；无序号时不存在可压缩的事件。
          deps.sessionEventStore.compact(current);
        },
        publish: current => deps.publish(current),
      });
    },
  };
}
