import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSessionSqliteStore, type SessionSqliteStore } from './session-sqlite-store';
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

/**
 * 顺序扫描并立即提取摘要；优先复用注入的 SQLite Store（免重复开关连接与全量读消息体），
 * 并在扫描未迁移遗留 JSON 时强制开启 strict 模式：任意其他会话不可读即抛错中止清理。
 */
export async function inspectSharedHistory(
  sessionsDir: string,
  session: SessionLike,
  read?: (path: string) => Promise<string>,
  sessionStore?: SessionSqliteStore | null,
): Promise<{ targets: NativeHistoryTarget[]; sharedAttachments: Set<string> }> {
  const targets = collectNativeHistoryTargets(session);
  const keys = new Set(targets.map(target => `${target.agent}:${target.id}`));
  const sharedAttachments = new Set<string>();
  const dbPath = join(sessionsDir, 'sessions.sqlite');
  if (!read && (sessionStore || existsSync(dbPath))) {
    const store = sessionStore || createSessionSqliteStore({ sessionsDir });
    const ownsStore = !sessionStore;
    try {
      for (const other of store.listSessionRuntimeRefs({ strict: true })) {
        if (other.id === session.id) continue;
        if (collectNativeHistoryTargets(other).some(target => keys.has(`${target.agent}:${target.id}`))) {
          throw new Error(`原生记录仍被其他会话 ${other.id} 引用，未执行清理`);
        }
      }
      for (const id of store.findAttachmentIdsInOtherSessions(String(session.id || ''), { strict: true })) {
        if (!/^[A-Za-z0-9-]+$/.test(id)) throw new Error('无效的附件 ID，未执行清理');
        sharedAttachments.add(id);
      }
      return { targets, sharedAttachments };
    } finally {
      if (ownsStore) store.close();
    }
  }
  const reader = read || ((filePath: string) => readFile(filePath, 'utf8'));
  for (const file of await readdir(sessionsDir)) {
    if (!file.endsWith('.json') || file === `${session.id}.json`) continue;
    const filePath = join(sessionsDir, file);
    try {
      const other = JSON.parse(await reader(filePath)) as SessionLike;
      if (collectNativeHistoryTargets(other).some(target => keys.has(`${target.agent}:${target.id}`))) {
        throw new Error(`原生记录仍被其他会话 ${other.id} 引用，未执行清理`);
      }
      for (const id of attachmentIds(other)) sharedAttachments.add(id);
    } catch (error) {
      throw Object.assign(new Error(`读取会话引用失败：${filePath}：${error instanceof Error ? error.message : String(error)}`), { cause: error });
    }
  }
  return { targets, sharedAttachments };
}
