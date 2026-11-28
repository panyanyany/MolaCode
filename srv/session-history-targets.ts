import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionLike } from './process-runner-types';

export interface NativeHistoryTarget { agent: string; id: string }

/** 在清空映射前收集所有渠道的线程，不能只读取当前渠道或当前 agent。 */
export function collectNativeHistoryTargets(session: SessionLike): NativeHistoryTarget[] {
  const targets = new Map<string, NativeHistoryTarget>();
  const add = (agent: string, value: unknown) => {
    if (value == null || value === '') return;
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error(`无效的 ${agent} 原生会话 ID`);
    targets.set(`${agent}:${value}`, { agent, id: value });
  };
  add('codex', session.codexThreadId); add('claude', session.claudeSessionId);
  for (const [agent, contexts] of Object.entries(session.runtimeContexts || {})) {
    for (const context of Object.values(contexts || {})) add(agent, (context as { runtimeId?: unknown })?.runtimeId);
  }
  return [...targets.values()];
}

/** 只保留附件引用摘要，避免共享检查把所有会话正文长期留在内存。 */
export function attachmentIds(session: SessionLike): Set<string> {
  const ids = (session.messages || []).flatMap(message => (message.attachments || []).map(item => String(item.id || ''))).filter(Boolean);
  if (ids.some(id => !/^[A-Za-z0-9-]+$/.test(id))) throw new Error('无效的附件 ID，未执行清理');
  return new Set(ids);
}

/** 顺序扫描并立即提取摘要；错误示范：Promise.all 解析全部正文会放大大会话的内存峰值。 */
export async function inspectSharedHistory(
  sessionsDir: string, session: SessionLike,
  read: (path: string) => Promise<string> = path => readFile(path, 'utf8'),
): Promise<{ targets: NativeHistoryTarget[]; sharedAttachments: Set<string> }> {
  const targets = collectNativeHistoryTargets(session);
  const keys = new Set(targets.map(target => `${target.agent}:${target.id}`));
  const sharedAttachments = new Set<string>();
  for (const file of await readdir(sessionsDir)) {
    if (!file.endsWith('.json') || file === `${session.id}.json`) continue;
    const path = join(sessionsDir, file);
    try {
      const other = JSON.parse(await read(path)) as SessionLike;
      if (collectNativeHistoryTargets(other).some(target => keys.has(`${target.agent}:${target.id}`))) {
        throw new Error(`原生记录仍被其他会话 ${other.id} 引用，未执行清理`);
      }
      for (const id of attachmentIds(other)) sharedAttachments.add(id);
    } catch (error) {
      throw Object.assign(new Error(`读取会话引用失败：${path}：${error instanceof Error ? error.message : String(error)}`), { cause: error });
    }
  }
  return { targets, sharedAttachments };
}
