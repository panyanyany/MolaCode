export interface GeneratedImageAsset { url: string; mime: string; size: number }
interface CacheEntry {
  users: number; controller: AbortController; image?: GeneratedImageAsset;
  ready: Promise<GeneratedImageAsset>;
}

/** 页面内按认证身份和图片 URL 复用请求及 Blob URL，闲置缓存有数量与字节上限。 */
export class GeneratedImageCache {
  private readonly entries = new Map<string, CacheEntry>();
  constructor(private readonly options: {
    request?: typeof fetch; urls?: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'>;
    maxIdleEntries?: number; maxIdleBytes?: number;
  } = {}) {}

  /** 获取一个视图租约；多个视图共享请求，只有最后一个离开才取消未完成的下载。 */
  acquire(url: string, token: string): { image?: GeneratedImageAsset; ready: Promise<GeneratedImageAsset>; release(): void } {
    const key = JSON.stringify([token, url]);
    let entry = this.entries.get(key);
    if (!entry) {
      const controller = new AbortController();
      const created: CacheEntry = { users: 0, controller, ready: (this.options.request || fetch)(url, { headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store', signal: controller.signal }).then(async response => {
        if (!response.ok) throw new Error(`生成图片加载失败 (${response.status})`);
        const blob = await response.blob();
        if (!/^image\/(png|jpeg|webp|gif)$/.test(blob.type)) throw new Error('生成结果不是支持的图片格式');
        if (controller.signal.aborted) throw new DOMException('图片请求已取消', 'AbortError');
        created.image = { url: this.urls.createObjectURL(blob), mime: blob.type, size: blob.size };
        this.prune();
        return created.image;
      }).catch(error => {
        if (this.entries.get(key) === created) this.entries.delete(key);
        throw error;
      }) };
      entry = created;
      this.entries.set(key, entry);
    }
    entry.users++;
    // Map 顺序代表最近使用；不能只在下载完成时更新，否则经常查看的旧图会先被淘汰。
    this.entries.delete(key); this.entries.set(key, entry);
    const leased = entry;
    let released = false;
    return { image: entry.image, ready: entry.ready, release: () => {
      if (released) return;
      released = true; leased.users--;
      if (!leased.users && !leased.image) this.remove(key, leased);
      this.prune();
    } };
  }

  private get urls() { return this.options.urls || URL; }

  /** 释放缓存所有权；活动视图不会因其它图片进入缓存而失去自己的原图链接。 */
  private remove(key: string, entry: CacheEntry): void {
    entry.controller.abort();
    if (entry.image) this.urls.revokeObjectURL(entry.image.url);
    if (this.entries.get(key) === entry) this.entries.delete(key);
  }

  /** 当前显示图片另计；只对闲置图片按 LRU 回收，最多 16 张、32 MiB。 */
  private prune(): void {
    const idle = [...this.entries].filter(([, entry]) => entry.users === 0 && entry.image);
    let bytes = idle.reduce((sum, [, entry]) => sum + (entry.image?.size || 0), 0);
    let count = idle.length;
    for (const [key, entry] of idle) {
      if (count <= (this.options.maxIdleEntries ?? 16) && bytes <= (this.options.maxIdleBytes ?? 32 * 1024 * 1024)) break;
      bytes -= entry.image?.size || 0; count--;
      this.remove(key, entry);
    }
  }
}
