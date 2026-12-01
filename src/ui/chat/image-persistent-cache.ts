import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

export type CachedImageVariant = 'thumb' | 'full';

export const IMAGE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_THUMB_CACHE_LIMITS = { maxEntries: 60, maxBytes: 15 * 1024 * 1024 };
export const DEFAULT_FULL_CACHE_LIMITS = { maxEntries: 10, maxBytes: 30 * 1024 * 1024 };

interface ImageCacheRecord {
  key: string;
  scopeKey: string;
  url: string;
  variant: CachedImageVariant;
  blob: Blob;
  mime: string;
  size: number;
  cachedAt: number;
  expiresAt?: number;
  lastAccessAt: number;
}

interface ImageCacheSchema extends DBSchema {
  images: {
    key: string;
    value: ImageCacheRecord;
    indexes: {
      'by-variant': CachedImageVariant;
      'by-scope': string;
    };
  };
}

export interface ImagePersistentCache {
  get(url: string, token: string): Promise<{ blob: Blob; mime: string; size: number } | null>;
  set(url: string, token: string, variant: CachedImageVariant, blob: Blob, expiresAtMs?: number): Promise<void>;
  delete(url: string, token: string): Promise<void>;
  clearScope(token: string): Promise<void>;
  clearAll(): Promise<void>;
}

/**
 * 将认证 token 转为不可逆短摘要作为 IndexedDB 隔离键，避免明文凭据落盘。
 * 64 位双 FNV-1a 哈希无需异步 SubtleCrypto，兼容 HTTP 非安全上下文与测试环境。
 */
export function hashAuthScope(token: string): string {
  const input = String(token || '');
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ ((i + 1) * 31);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function createImagePersistentCache(options: {
  dbName?: string;
  ttlMs?: number;
  now?: () => number;
  limits?: Record<CachedImageVariant, { maxEntries: number; maxBytes: number }>;
} = {}): ImagePersistentCache {
  const dbName = options.dbName || 'webcoding-image-cache-v1';
  const ttlMs = options.ttlMs ?? IMAGE_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  const limits = options.limits ?? {
    thumb: DEFAULT_THUMB_CACHE_LIMITS,
    full: DEFAULT_FULL_CACHE_LIMITS,
  };
  let dbPromise: Promise<IDBPDatabase<ImageCacheSchema> | null> | null = null;
  // 清理代次：clearAll / clearScope 递增代次，阻止在途写入或 lastAccessAt 回写复活旧凭据记录。
  let generation = 0;

  function getDb(): Promise<IDBPDatabase<ImageCacheSchema> | null> {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (!dbPromise) {
      dbPromise = openDB<ImageCacheSchema>(dbName, 1, {
        upgrade(db) {
          if (!db.objectStoreNames.contains('images')) {
            const store = db.createObjectStore('images', { keyPath: 'key' });
            store.createIndex('by-variant', 'variant');
            store.createIndex('by-scope', 'scopeKey');
          }
        },
      }).catch(() => {
        dbPromise = null;
        return null;
      });
    }
    return dbPromise;
  }

  function makeKey(scopeKey: string, url: string): string {
    return `${scopeKey}\u0000${url}`;
  }

  function isRecordExpired(record: ImageCacheRecord, currentNow: number): boolean {
    if (typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt) && record.expiresAt <= currentNow) {
      return true;
    }
    return ttlMs > 0 && record.cachedAt + ttlMs <= currentNow;
  }

  async function pruneVariant(db: IDBPDatabase<ImageCacheSchema>, variant: CachedImageVariant, startGen: number): Promise<void> {
    if (generation !== startGen) return;
    const currentNow = now();
    const limit = limits[variant];
    const records = await db.getAllFromIndex('images', 'by-variant', variant);
    if (generation !== startGen) return;
    const alive: ImageCacheRecord[] = [];
    const expiredKeys: string[] = [];
    for (const record of records) {
      if (isRecordExpired(record, currentNow)) {
        expiredKeys.push(record.key);
      } else {
        alive.push(record);
      }
    }
    // 按最近访问时间升序，优先淘汰最久未用的条目
    alive.sort((a, b) => a.lastAccessAt - b.lastAccessAt);
    let totalBytes = alive.reduce((sum, item) => sum + (item.size || 0), 0);
    let remaining = alive.length;
    const evictedKeys: string[] = [];
    for (const item of alive) {
      if (remaining <= limit.maxEntries && totalBytes <= limit.maxBytes) break;
      evictedKeys.push(item.key);
      totalBytes -= item.size || 0;
      remaining--;
    }
    const keysToDelete = [...expiredKeys, ...evictedKeys];
    if (!keysToDelete.length || generation !== startGen) return;
    const tx = db.transaction('images', 'readwrite');
    await Promise.all(keysToDelete.map((key) => tx.store.delete(key)));
    await tx.done;
  }

  return {
    async get(url, token) {
      const startGen = generation;
      const db = await getDb();
      if (!db || generation !== startGen) return null;
      const scopeKey = hashAuthScope(token);
      const key = makeKey(scopeKey, url);
      try {
        const record = await db.get('images', key);
        if (!record || generation !== startGen) return null;
        const currentNow = now();
        if (isRecordExpired(record, currentNow)) {
          await db.delete('images', key).catch(() => {});
          return null;
        }
        // 更新 LRU 访问时间，代次变化时绝不回写已清理记录
        if (currentNow - record.lastAccessAt > 60_000 && generation === startGen) {
          void db.put('images', { ...record, lastAccessAt: currentNow }).catch(() => {});
        }
        return { blob: record.blob, mime: record.mime || record.blob.type, size: record.size || record.blob.size };
      } catch {
        return null;
      }
    },

    async set(url, token, variant, blob, expiresAtMs) {
      const startGen = generation;
      const db = await getDb();
      if (!db || generation !== startGen) return;
      const limit = limits[variant];
      if (blob.size > limit.maxBytes) return;
      const scopeKey = hashAuthScope(token);
      const key = makeKey(scopeKey, url);
      const currentNow = now();
      const localExpiresAt = ttlMs > 0 ? currentNow + ttlMs : undefined;
      const effectiveExpiresAt = typeof expiresAtMs === 'number' && Number.isFinite(expiresAtMs)
        ? (localExpiresAt ? Math.min(expiresAtMs, localExpiresAt) : expiresAtMs)
        : localExpiresAt;
      if (effectiveExpiresAt && effectiveExpiresAt <= currentNow) return;
      try {
        if (generation !== startGen) return;
        await db.put('images', {
          key,
          scopeKey,
          url,
          variant,
          blob,
          mime: blob.type,
          size: blob.size,
          cachedAt: currentNow,
          expiresAt: effectiveExpiresAt,
          lastAccessAt: currentNow,
        });
        await pruneVariant(db, variant, startGen);
      } catch {
        // IndexedDB 配额满或隐私模式写失败时静默降级为仅内存缓存
      }
    },

    async delete(url, token) {
      const db = await getDb();
      if (!db) return;
      const key = makeKey(hashAuthScope(token), url);
      try {
        await db.delete('images', key);
      } catch {
        // 忽略删除异常
      }
    },

    async clearScope(token) {
      generation++;
      const db = await getDb();
      if (!db) return;
      const scopeKey = hashAuthScope(token);
      try {
        const keys = await db.getAllKeysFromIndex('images', 'by-scope', scopeKey);
        if (!keys.length) return;
        const tx = db.transaction('images', 'readwrite');
        await Promise.all(keys.map((key) => tx.store.delete(key)));
        await tx.done;
      } catch {
        // 忽略清理异常
      }
    },

    async clearAll() {
      generation++;
      const db = await getDb();
      if (!db) return;
      try {
        await db.clear('images');
      } catch {
        // 忽略清理异常
      }
    },
  };
}
