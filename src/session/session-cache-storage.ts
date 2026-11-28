import { openDB, type DBSchema } from 'idb';
import type { SessionCacheEntry as StoredSessionEntry } from './session-cache-types';
export type { SessionCacheEntry as StoredSessionEntry } from './session-cache-types';
type Key = [string, string];
interface CacheDatabase extends DBSchema {
  bodies: { key: Key; value: StoredSessionEntry };
  usage: { key: Key; value: { key: Key; weight: number; lastUsed: number } };
}

/** IndexedDB 事务只等待数据库请求；容量统计独立存储，淘汰时不读取所有大正文。 */
export function createSessionCacheStorage(name = 'webcoding-session-cache-v1', limits = { count: 64, weight: 100_000_000 }) {
  let database: ReturnType<typeof openDB<CacheDatabase>> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  const db = () => database ??= openDB<CacheDatabase>(name, 1, { upgrade(value) {
    value.createObjectStore('bodies'); value.createObjectStore('usage');
  } }).catch(error => { database = undefined; throw error; });
  // 写入、读取、删除同队列：删除必须在此前排队的写入之后提交，避免旧正文复活。
  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = tail.then(run); tail = result.catch(() => undefined); return result;
  }
  return {
    put(owner: string, id: string, entry: StoredSessionEntry) {
      return enqueue(async () => {
        const value = await db();
        const tx = value.transaction(['bodies', 'usage'], 'readwrite');
        // 请求错误与事务失败可能同时拒绝；记录请求原异常，避免 tx.done 产生未处理拒绝。
        void tx.done.catch(() => undefined);
        const key: Key = [owner, id];
        if (entry.weight <= limits.weight) {
          await tx.objectStore('bodies').put(entry, key);
          await tx.objectStore('usage').put({ key, weight: entry.weight, lastUsed: entry.lastUsed }, key);
        } else {
          await tx.objectStore('bodies').delete(key); await tx.objectStore('usage').delete(key);
        }
        const rows = (await tx.objectStore('usage').getAll()).sort((a, b) => b.lastUsed - a.lastUsed);
        let total = 0;
        for (let index = 0; index < rows.length; index++) {
          total += rows[index].weight;
          if (index >= limits.count || total > limits.weight) {
            await tx.objectStore('bodies').delete(rows[index].key);
            await tx.objectStore('usage').delete(rows[index].key);
          }
        }
        await tx.done;
        return entry.weight <= limits.weight;
      });
    },
    get(owner: string, id: string) {
      return enqueue(async () => {
        const value = await db(); const key: Key = [owner, id];
        const tx = value.transaction(['bodies', 'usage'], 'readwrite');
        void tx.done.catch(() => undefined);
        const entry = await tx.objectStore('bodies').get(key);
        if (entry) {
          entry.lastUsed = Date.now();
          await tx.objectStore('usage').put({ key, weight: entry.weight, lastUsed: entry.lastUsed }, key);
        }
        await tx.done; return entry;
      });
    },
    remove(owner: string, ids: Set<string>, retain = false) {
      return enqueue(async () => {
        const value = await db(); const tx = value.transaction(['bodies', 'usage'], 'readwrite');
        void tx.done.catch(() => undefined);
        for (const key of await tx.objectStore('usage').getAllKeys()) {
          if (key[0] !== owner || ids.has(key[1]) === retain) continue;
          await tx.objectStore('bodies').delete(key); await tx.objectStore('usage').delete(key);
        }
        await tx.done;
      });
    },
  };
}
