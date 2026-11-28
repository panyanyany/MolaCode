import { createSessionCacheStorage } from './session-cache-storage';
import type { SessionCacheEntry as StoredSessionEntry } from './session-cache-types';
import { logSessionLoadDebug } from '../ui/session-debug';
import { readRecordedCache } from '../diagnostics/recording-cache';

const storage = createSessionCacheStorage();
let token: string | null = null;
let owner: Promise<string> | undefined;
let epoch = 0;
const pendingWrites = new Map<string, { entry: StoredSessionEntry }>();

/** 凭据仅在内存中用于分区；落盘只保留 SHA-256，不能把 Bearer token 写进 IndexedDB 或日志。 */
export function setSessionCacheOwner(value: string | null): void {
  if (value === token) return;
  const previous = owner;
  token = value; owner = undefined; epoch++; pendingWrites.clear();
  if (previous) void previous.then(key => storage.remove(key, new Set(), true)).catch(error => report('clear', error));
}

export function canRestoreSessionCache(): boolean { return !!token && typeof indexedDB !== 'undefined' && !!globalThis.crypto?.subtle; }
export function getSessionCacheEpoch(): number { return epoch; }

function ownerKey(): Promise<string> {
  return owner ??= crypto.subtle.digest('SHA-256', new TextEncoder().encode(token || ''))
    .then(bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join(''));
}

/** 存储失败是可恢复的缓存故障；保留原异常与堆栈，再让调用方使用网络加载。 */
function report(operation: string, error: unknown): void {
  console.error('[session-cache-storage]', operation, error);
  logSessionLoadDebug('session-cache:storage-error', { operation, message: error instanceof Error ? error.message : String(error) });
}

function scoped<T>(operation: string, run: (key: string) => Promise<T>): Promise<T | undefined> {
  if (!canRestoreSessionCache()) return Promise.resolve(undefined);
  const generation = epoch;
  const work = ownerKey().then(key => generation === epoch ? run(key) : undefined)
    .then(value => generation === epoch ? value : undefined);
  // 禁用/阻塞的 IndexedDB 不能永远卡住首屏；超时只放弃等待读取，不伪造缓存命中。
  if (operation !== 'read') return work.catch(error => { report(operation, error); return undefined; });
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('IndexedDB 会话读取超过 3000ms')), 3000);
  });
  return Promise.race([work, deadline]).catch(error => { report(operation, error); return undefined; })
    .finally(() => clearTimeout(timer));
}

/** 只落盘权威正文；preview 绝不能覆盖已淘汰到磁盘的权威窗口。 */
export function persistSessionCache(id: string, entry: StoredSessionEntry): void {
  if (entry.contentAuthority !== 'authoritative' || !canRestoreSessionCache()) return;
  const pending = pendingWrites.get(id);
  // 快照正文采用替换更新；浅拷贝条目即可固定本次正文/ETag，避免等待期间被 delta 改写。
  if (pending) { pending.entry = { ...entry }; return; }
  // 同一轮同步应用会先写正文、再绑定 ETag；合并提交，避免把 23MB 正文克隆两遍。
  const write = { entry: { ...entry } }; pendingWrites.set(id, write);
  void scoped('write', key => {
    if (pendingWrites.get(id) === write) pendingWrites.delete(id);
    return storage.put(key, id, write.entry).then(stored => {
      if (!stored) logSessionLoadDebug('session-cache:disk-skip', { sessionId: id, reason: 'capacity', weight: write.entry.weight });
    });
  }).finally(() => { if (pendingWrites.get(id) === write) pendingWrites.delete(id); });
}

export function readPersistedSessionCache(id: string): Promise<StoredSessionEntry | undefined> {
  return scoped('read', key => readRecordedCache(id, () => storage.get(key, id)));
}

export function removePersistedSessionCache(ids: Set<string>, retain = false): void {
  void scoped('delete', key => storage.remove(key, ids, retain));
}
