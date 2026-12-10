import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import sharp from 'sharp';

export const DEFAULT_THUMBNAIL_MAX_EDGE = 640;
export const MAX_IMAGE_HTTP_CACHE_SECONDS = 86400;
export const IMAGE_HTTP_CACHE_CONTROL = `private, max-age=${MAX_IMAGE_HTTP_CACHE_SECONDS}, immutable`;

const inFlightThumbnails = new Map<string, Promise<{ data: Buffer; mime: string }>>();

interface MemoryThumbEntry {
  data: Buffer;
  mime: string;
}

const MEMORY_THUMB_MAX_ENTRIES = 64;
const MEMORY_THUMB_MAX_BYTES = 16 * 1024 * 1024;
const memoryThumbCache = new Map<string, MemoryThumbEntry>();
let memoryThumbBytes = 0;

/**
 * 进程内有界 LRU + single-flight WebP 缩略图缓存（供任意工作区/本机本地图片使用）：
 * 不向用户项目目录或外部脑区目录写 `.thumb.webp` 旁路文件；内部键自动纳入 `maxEdge` 防止不同规格串缓存。
 */
export async function getOrCreateMemoryThumbnail(
  cacheKey: string,
  loadOriginal: () => Promise<Buffer> | Buffer,
  maxEdge: number = DEFAULT_THUMBNAIL_MAX_EDGE,
  limits: { maxEntries?: number; maxBytes?: number } = {},
): Promise<{ data: Buffer; mime: string }> {
  const fullKey = JSON.stringify([cacheKey, maxEdge]);
  const cached = memoryThumbCache.get(fullKey);
  if (cached) {
    memoryThumbCache.delete(fullKey);
    memoryThumbCache.set(fullKey, cached);
    return cached;
  }
  const inflightKey = `mem:${fullKey}`;
  const existing = inFlightThumbnails.get(inflightKey);
  if (existing) return await existing;

  const maxEntries = limits.maxEntries ?? MEMORY_THUMB_MAX_ENTRIES;
  const maxBytes = limits.maxBytes ?? MEMORY_THUMB_MAX_BYTES;

  const task = (async () => {
    const originalData = await loadOriginal();
    const generated = await generateWebpThumbnail(originalData, maxEdge);
    if (generated.data.length <= maxBytes) {
      const prev = memoryThumbCache.get(fullKey);
      if (prev) {
        memoryThumbBytes -= prev.data.length;
        memoryThumbCache.delete(fullKey);
      }
      memoryThumbCache.set(fullKey, generated);
      memoryThumbBytes += generated.data.length;
      while (memoryThumbCache.size > maxEntries || memoryThumbBytes > maxBytes) {
        const oldestKey = memoryThumbCache.keys().next().value;
        if (!oldestKey) break;
        const oldest = memoryThumbCache.get(oldestKey);
        if (oldest) memoryThumbBytes -= oldest.data.length;
        memoryThumbCache.delete(oldestKey);
      }
    }
    return generated;
  })();

  inFlightThumbnails.set(inflightKey, task);
  try {
    return await task;
  } finally {
    if (inFlightThumbnails.get(inflightKey) === task) inFlightThumbnails.delete(inflightKey);
  }
}

/** 仅供单测重置进程内缩略图 LRU 状态。 */
export function clearMemoryThumbnailCache(): void {
  memoryThumbCache.clear();
  memoryThumbBytes = 0;
}

/** 按内容摘要生成稳定 ETag，便于浏览器私有缓存做 304 校验。 */
export function computeImageEtag(data: Buffer): string {
  const hash = createHash('sha256').update(data).digest('hex').slice(0, 16);
  return `"${hash}-${data.length}"`;
}

/** 根据剩余保留期动态收紧私有缓存头，避免图片在服务端 7 天过期后仍被浏览器视作 immutable。 */
export function buildImageCacheControl(expiresAtMs?: number | null, nowMs: number = Date.now()): string {
  if (!expiresAtMs || !Number.isFinite(expiresAtMs)) return IMAGE_HTTP_CACHE_CONTROL;
  const remainingSec = Math.max(0, Math.floor((expiresAtMs - nowMs) / 1000));
  const maxAge = Math.min(MAX_IMAGE_HTTP_CACHE_SECONDS, remainingSec);
  if (maxAge <= 0) return 'private, no-cache';
  return maxAge >= MAX_IMAGE_HTTP_CACHE_SECONDS
    ? `private, max-age=${maxAge}, immutable`
    : `private, max-age=${maxAge}`;
}

/** 将任意受支持的栅格图缩放为 WebP 缩略图（自动按 EXIF 旋正且不放大原图）。 */
export async function generateWebpThumbnail(
  input: Buffer,
  maxEdge: number = DEFAULT_THUMBNAIL_MAX_EDGE,
): Promise<{ data: Buffer; mime: string }> {
  const data = await sharp(input, { failOn: 'none' })
    .rotate()
    .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer();
  return { data, mime: 'image/webp' };
}

/**
 * 异步读取或懒生成磁盘缩略图缓存：
 * 1. 先尝试直接读 `thumbPath`，命中时完全不读取原图；
 * 2. 未命中时按 `thumbPath` 做单飞去重（single-flight），避免并发重复触发 sharp 编码；
 * 3. 全程使用 `fs/promises` 异步 I/O，不阻塞事件循环，异常通过回调记录堆栈。
 */
export async function getOrCreateDiskThumbnail(
  thumbPath: string,
  loadOriginal: () => Promise<Buffer>,
  options: {
    maxEdge?: number;
    onError?: (stage: 'read_cache' | 'write_cache', error: unknown) => void;
  } = {},
): Promise<{ data: Buffer; mime: string }> {
  try {
    const cached = await readFile(thumbPath);
    if (cached.length > 0) return { data: cached, mime: 'image/webp' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      options.onError?.('read_cache', error);
    }
  }

  const existing = inFlightThumbnails.get(thumbPath);
  if (existing) return await existing;

  const task = (async () => {
    const originalData = await loadOriginal();
    const generated = await generateWebpThumbnail(originalData, options.maxEdge ?? DEFAULT_THUMBNAIL_MAX_EDGE);
    try {
      await mkdir(dirname(thumbPath), { recursive: true, mode: 0o700 });
      const temporary = `${thumbPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, generated.data, { mode: 0o600, flag: 'wx' });
        await rename(temporary, thumbPath);
      } finally {
        try { await unlink(temporary); } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') options.onError?.('write_cache', error);
        }
      }
    } catch (error) {
      // 磁盘缓存写失败不影响本次响应，但保留错误日志便于排查权限或满盘问题
      options.onError?.('write_cache', error);
    }
    return generated;
  })();

  inFlightThumbnails.set(thumbPath, task);
  try {
    return await task;
  } finally {
    if (inFlightThumbnails.get(thumbPath) === task) inFlightThumbnails.delete(thumbPath);
  }
}
