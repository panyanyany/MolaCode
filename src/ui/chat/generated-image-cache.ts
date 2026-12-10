import {
  createImagePersistentCache,
  type CachedImageVariant,
  type ImagePersistentCache,
} from './image-persistent-cache';

export interface GeneratedImageAsset { url: string; mime: string; size: number }

export class ImageExpiredError extends Error {
  readonly expired = true;
  constructor(message = '图片已超过 7 天保留期') {
    super(message);
    this.name = 'ImageExpiredError';
  }
}

interface CacheEntry {
  users: number;
  controller: AbortController;
  image?: GeneratedImageAsset;
  noStore?: boolean;
  loadedAt?: number;
  ready: Promise<GeneratedImageAsset>;
}

const DEFAULT_NO_STORE_IDLE_TTL_MS = 5000;

interface QueuedFetch {
  signal: AbortSignal;
  run: () => void;
  cancel: () => void;
}

/** 页面内按认证身份和图片 URL 复用请求及 Blob URL，支持 IndexedDB 跨刷新缓存与并发限流。 */
export class GeneratedImageCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly queue: QueuedFetch[] = [];
  private activeFetches = 0;
  private generation = 0;

  constructor(private readonly options: {
    request?: typeof fetch;
    urls?: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'>;
    persistent?: ImagePersistentCache | null;
    maxIdleEntries?: number;
    maxIdleBytes?: number;
    maxConcurrent?: number;
    noStoreIdleTtlMs?: number;
  } = {}) {}

  private isExpiredIdleNoStore(entry: CacheEntry): boolean {
    if (!entry.noStore || entry.users > 0 || !entry.image || !entry.loadedAt) return false;
    const ttl = this.options.noStoreIdleTtlMs ?? DEFAULT_NO_STORE_IDLE_TTL_MS;
    return Date.now() - entry.loadedAt > ttl;
  }

  /** 仅同步查询内存缓存是否已有就绪图片，不触发网络或 IndexedDB 读取。 */
  peek(url: string, token: string): GeneratedImageAsset | undefined {
    const key = JSON.stringify([token, url]);
    const entry = this.entries.get(key);
    if (!entry || this.isExpiredIdleNoStore(entry)) return undefined;
    return entry.image;
  }

  /** 判断当前内存缓存是否存在就绪或在途条目（供流式替换节点同步承接在途租约，防止被旧节点卸载中止）。 */
  has(url: string, token: string): boolean {
    const key = JSON.stringify([token, url]);
    const entry = this.entries.get(key);
    if (!entry || this.isExpiredIdleNoStore(entry)) return false;
    return true;
  }

  /** 获取一个视图租约；多个视图共享请求，只有最后一个离开才取消未完成的下载。 */
  acquire(
    url: string,
    token: string,
    acquireOptions: { variant?: CachedImageVariant } = {},
  ): { image?: GeneratedImageAsset; ready: Promise<GeneratedImageAsset>; release(): void } {
    const key = JSON.stringify([token, url]);
    const variant: CachedImageVariant = acquireOptions.variant === 'thumb'
      ? 'thumb'
      : (url.includes('variant=thumb') ? 'thumb' : 'full');
    let entry = this.entries.get(key);
    if (entry && this.isExpiredIdleNoStore(entry)) {
      this.remove(key, entry);
      entry = undefined;
    }
    if (!entry) {
      const controller = new AbortController();
      const startGen = this.generation;
      const created: CacheEntry = {
        users: 0,
        controller,
        ready: this.loadAsset(url, token, variant, controller.signal, startGen).then((loaded) => {
          created.image = loaded.asset;
          created.noStore = loaded.noStore;
          created.loadedAt = Date.now();
          this.prune();
          return loaded.asset;
        }).catch((error) => {
          if (this.entries.get(key) === created) this.entries.delete(key);
          throw error;
        }),
      };
      entry = created;
      this.entries.set(key, entry);
    }
    entry.users++;
    // Map 顺序代表最近使用；不能只在下载完成时更新，否则经常查看的旧图会先被淘汰。
    this.entries.delete(key); this.entries.set(key, entry);
    const leased = entry;
    let released = false;
    return {
      image: entry.image,
      ready: entry.ready,
      release: () => {
        if (released) return;
        released = true; leased.users--;
        if (!leased.users && !leased.image) this.remove(key, leased);
        this.prune();
      },
    };
  }

  /** 失效单张图片的内存与 IndexedDB 缓存（用于解码失败后点击重试重新拉取）。 */
  invalidate(url: string, token: string): void {
    const key = JSON.stringify([token, url]);
    const entry = this.entries.get(key);
    if (entry) this.remove(key, entry);
    void this.options.persistent?.delete(url, token);
  }

  /** 清空全部内存条目（含活动与在途）及持久缓存，防止登出或切换凭据后旧凭据缓存复活。 */
  clearAll(): void {
    this.generation++;
    for (const [key, entry] of [...this.entries]) {
      this.remove(key, entry);
    }
    void this.options.persistent?.clearAll();
  }

  private async loadAsset(
    url: string,
    token: string,
    variant: CachedImageVariant,
    signal: AbortSignal,
    startGen: number,
  ): Promise<{ asset: GeneratedImageAsset; noStore: boolean }> {
    if (this.options.persistent) {
      const persisted = await this.options.persistent.get(url, token);
      if (signal.aborted || this.generation !== startGen) throw new DOMException('图片请求已取消', 'AbortError');
      if (persisted && /^image\/(png|jpeg|webp|gif)$/.test(persisted.mime)) {
        return {
          asset: {
            url: this.urls.createObjectURL(persisted.blob),
            mime: persisted.mime,
            size: persisted.size,
          },
          noStore: false,
        };
      }
    }

    return await this.runWithConcurrencyLimit(signal, async () => {
      const response = await (this.options.request || fetch)(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      });
      if (response.status === 410) {
        throw new ImageExpiredError('图片已超过 7 天保留期');
      }
      if (!response.ok) throw new Error(`图片加载失败 (${response.status})`);
      const expiresHeader = response.headers.get('X-Image-Expires-At');
      const serverExpiresAt = expiresHeader ? Number(expiresHeader) : undefined;
      const blob = await response.blob();
      if (!/^image\/(png|jpeg|webp|gif)$/.test(blob.type)) throw new Error('返回结果不是支持的图片格式');
      if (signal.aborted || this.generation !== startGen) throw new DOMException('图片请求已取消', 'AbortError');
      const cacheControl = (response.headers.get('Cache-Control') || '').toLowerCase();
      const noStore = cacheControl.includes('no-store');
      // 显式 no-store 的可变本地文件仅在当前页面内存短时复用，不写入 IndexedDB 持久缓存，避免刷新后读到旧图。
      if (this.options.persistent && !noStore) {
        void this.options.persistent.set(
          url,
          token,
          variant,
          blob,
          Number.isFinite(serverExpiresAt) ? serverExpiresAt : undefined,
        );
      }
      return {
        asset: { url: this.urls.createObjectURL(blob), mime: blob.type, size: blob.size },
        noStore,
      };
    });
  }

  private runWithConcurrencyLimit<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    const maxConcurrent = this.options.maxConcurrent ?? 3;
    if (signal.aborted) return Promise.reject(new DOMException('图片请求已取消', 'AbortError'));
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        if (signal.aborted) {
          reject(new DOMException('图片请求已取消', 'AbortError'));
          return;
        }
        this.activeFetches++;
        task().then(resolve, reject).finally(() => {
          this.activeFetches = Math.max(0, this.activeFetches - 1);
          this.drainQueue();
        });
      };
      if (this.activeFetches < maxConcurrent) {
        start();
        return;
      }
      const item: QueuedFetch = {
        signal,
        run: () => {
          signal.removeEventListener('abort', onAbort);
          start();
        },
        cancel: () => {
          signal.removeEventListener('abort', onAbort);
          reject(new DOMException('图片请求已取消', 'AbortError'));
        },
      };
      const onAbort = () => {
        const idx = this.queue.indexOf(item);
        if (idx >= 0) this.queue.splice(idx, 1);
        item.cancel();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push(item);
    });
  }

  private drainQueue(): void {
    const maxConcurrent = this.options.maxConcurrent ?? 3;
    while (this.activeFetches < maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next && !next.signal.aborted) next.run();
    }
  }

  private get urls() { return this.options.urls || URL; }

  /** 释放缓存所有权；活动视图不会因其它图片进入缓存而失去自己的原图链接。 */
  private remove(key: string, entry: CacheEntry): void {
    entry.controller.abort();
    if (entry.image) this.urls.revokeObjectURL(entry.image.url);
    if (this.entries.get(key) === entry) this.entries.delete(key);
  }

  /** 当前显示图片另计；只对闲置图片按 LRU 回收，最多 24 张、32 MiB。 */
  private prune(): void {
    const idle = [...this.entries].filter(([, entry]) => entry.users === 0 && entry.image);
    let bytes = idle.reduce((sum, [, entry]) => sum + (entry.image?.size || 0), 0);
    let count = idle.length;
    for (const [key, entry] of idle) {
      if (count <= (this.options.maxIdleEntries ?? 24) && bytes <= (this.options.maxIdleBytes ?? 32 * 1024 * 1024)) break;
      bytes -= entry.image?.size || 0; count--;
      this.remove(key, entry);
    }
  }
}

/** 聊天区共享图片缓存单例（AI 生图与用户上传附件共用 IndexedDB 持久缓存与并发限流）。 */
export const chatImageCache = new GeneratedImageCache({
  persistent: createImagePersistentCache(),
  maxIdleEntries: 32,
  maxIdleBytes: 32 * 1024 * 1024,
  maxConcurrent: 3,
});
