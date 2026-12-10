import { constants } from 'node:fs';
import { open, opendir, stat, lstat, realpath } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { MAX_FILE_IMAGE_BYTES, MAX_FILE_TEXT_BYTES, MAX_FILE_LIST_ENTRIES, MAX_FILE_SEARCH_RESULTS } from '../src/shared/files';
import type { FileDocument, FileMetadata, FileEntry, FileListing, FileSearchResult } from '../src/shared/files';
import { videoMime, imageMime } from './file-signatures';
export { imageMime } from './file-signatures';
import { FileError, fileOperation } from './file-paths';

export const MAX_FILE_SEARCH_VISITS = 5000;
const MAX_FILE_LIST_VISITS = 5000;

/** 规范化父目录但不跟随末级链接；删除链接必须保留链接自身身份。 */
export async function fileEntryIdentity(path: string): Promise<string> {
  return join(await realpath(dirname(path)), basename(path));
}

/** 版本同时包含内容和真实文件身份，链接别名与原文件共用版本。 */
export function fileVersion(canonicalPath: string, info: Stats, data: Buffer): string {
  return createHash('sha256').update(JSON.stringify([canonicalPath, info.dev, info.ino, info.mtimeMs, info.ctimeMs, info.mode]))
    .update(data).digest('hex');
}

/** 悬停只读最多 512 字节作候选分类；UTF-8 完整校验和版本计算留到真正打开时。 */
export function readFileMetadata(path: string): Promise<FileMetadata> {
  return fileOperation(async () => {
    const info = await stat(path);
    const base = { path: await realpath(path), size: info.size };
    if (info.isDirectory()) return { ...base, kind: 'directory' };
    const unsupported = (reason: string): FileMetadata => ({ ...base, kind: 'unsupported', readonly: true, reason });
    if (!info.isFile()) return unsupported('不支持特殊文件');
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw new FileError(409, '文件类型已变化，请重新打开');
      const header = Buffer.alloc(512);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      const data = header.subarray(0, bytesRead);
      const video = videoMime(data);
      if (video) return { ...base, kind: 'video', mime: video, readonly: true };
      if (info.size > MAX_FILE_IMAGE_BYTES) return unsupported('文件超过大小上限');
      const mime = imageMime(data);
      if (mime) return { ...base, kind: 'image', mime, readonly: true };
      if (info.size > MAX_FILE_TEXT_BYTES) return unsupported('文本超过 2 MiB 上限');
      if (data.includes(0)) return unsupported('不支持二进制文件');
      return { ...base, kind: 'file', readonly: false };
    } finally { await handle.close(); }
  });
}

/** 非阻塞打开并检查句柄类型；FIFO/设备不得进入读取，内存分配有硬上限。 */
async function boundedRead(path: string) {
  const initial = await stat(path);
  if (!initial.isFile()) return { info: initial, data: Buffer.alloc(0), canonical: '' };
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { info, data: Buffer.alloc(0), canonical: '' };
    // 大视频只读取头部识别容器，不能先受文本/图片上限拦截或整份读入。
    const header = Buffer.alloc(Math.min(info.size, 512));
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const probe = header.subarray(0, bytesRead);
    if (videoMime(probe) || info.size > MAX_FILE_IMAGE_BYTES) return { info, data: probe, canonical: await realpath(path) };
    const buffer = Buffer.alloc(Math.min(info.size + 1, MAX_FILE_IMAGE_BYTES + 1));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs) {
      throw new FileError(409, '读取期间文件已变化，请重新打开');
    }
    const canonical = await realpath(path);
    const current = await stat(canonical);
    if (current.dev !== info.dev || current.ino !== info.ino || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs) {
      throw new FileError(409, '文件身份或内容已变化，请重新打开');
    }
    return { info, data: buffer.subarray(0, offset), canonical };
  } finally { await handle.close(); }
}

/** 文件读取不截断文本；不支持的文件返回明确原因且不提供可保存正文。 */
export function readFileDocument(path: string): Promise<FileDocument> {
  return fileOperation(async () => {
    const { info, data, canonical } = await boundedRead(path);
    // 文件标签使用真实目标身份去重；目录仍保留入口路径供文件树管理链接自身。
    const base = { path: canonical || path, size: info.size };
    if (info.isDirectory()) return { ...base, kind: 'directory' };
    const unsupported = (reason: string): FileDocument => ({ ...base, kind: 'unsupported', readonly: true, reason });
    if (!info.isFile()) return unsupported('不支持特殊文件');
    const video = videoMime(data);
    if (video) return { ...base, kind: 'video', mime: video, readonly: true };
    if (info.size > MAX_FILE_IMAGE_BYTES || data.length > MAX_FILE_IMAGE_BYTES) return unsupported('文件超过大小上限');
    const mime = imageMime(data);
    if (mime) return { ...base, kind: 'image', mime, readonly: true };
    if (data.length > MAX_FILE_TEXT_BYTES) return unsupported('文本超过 2 MiB 上限');
    if (data.includes(0)) return unsupported('不支持二进制文件');
    let content: string;
    try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); }
    catch { return unsupported('文件不是有效 UTF-8 文本'); }
    return { ...base, kind: 'text', content, version: fileVersion(canonical, info, data), readonly: false };
  });
}

/** 图片入口复用有限读取，只提供常见栅格内容。 */
export function readFileImage(path: string): Promise<{ data: Buffer; mime: string }> {
  return fileOperation(async () => {
    const { info, data } = await boundedRead(path);
    if (info.size > MAX_FILE_IMAGE_BYTES || data.length > MAX_FILE_IMAGE_BYTES) throw new FileError(413, '图片超过 10 MiB 上限');
    const mime = info.isFile() && imageMime(data);
    if (!mime) throw new FileError(415, '不是支持的栅格图片');
    return { data, mime };
  });
}

/**
 * 缩略图专用入口：先以非阻塞只读句柄探测文件身份 `(canonical, dev, ino, mtimeMs, ctimeMs, size)` 与大小上限，
 * 命中缓存时直接返回而不读取原图正文；未命中时才从同一句柄读入原图并校验魔数，将损坏图解码失败规范归类为 415。
 */
export function readFileImageThumbnail(
  path: string,
  resolveThumb: (cacheKey: string, loadOriginal: () => Promise<Buffer>) => Promise<{ data: Buffer; mime: string }>,
): Promise<{ data: Buffer; mime: string }> {
  return fileOperation(async () => {
    const initial = await stat(path);
    if (!initial.isFile()) throw new FileError(415, '不是支持的栅格图片');
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new FileError(415, '不是支持的栅格图片');
      if (info.size > MAX_FILE_IMAGE_BYTES) throw new FileError(413, '图片超过 10 MiB 上限');
      const canonical = await realpath(path);
      const current = await stat(canonical);
      if (current.dev !== info.dev || current.ino !== info.ino || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs) {
        throw new FileError(409, '文件身份或内容已变化，请重新打开');
      }
      const cacheKey = JSON.stringify([canonical, info.dev, info.ino, info.mtimeMs, info.ctimeMs, info.size]);
      const loadOriginal = async (): Promise<Buffer> => {
        const buffer = Buffer.alloc(Math.min(info.size + 1, MAX_FILE_IMAGE_BYTES + 1));
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset > MAX_FILE_IMAGE_BYTES) throw new FileError(413, '图片超过 10 MiB 上限');
        const after = await handle.stat();
        if (info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs) {
          throw new FileError(409, '读取期间文件已变化，请重新打开');
        }
        const data = buffer.subarray(0, offset);
        if (!imageMime(data)) throw new FileError(415, '不是支持的栅格图片');
        return data;
      };
      try {
        return await resolveThumb(cacheKey, loadOriginal);
      } catch (error) {
        if (error instanceof FileError) throw error;
        // 魔数通过但图片体截断/损坏时 sharp 抛普通 Error，按 4xx 不可解码媒体返回而不记 500 ERROR。
        throw new FileError(415, '无法解码的图片文件', error);
      }
    } finally {
      await handle.close();
    }
  });
}

/** 列表保留链接身份，同时跟随链接只获取目录与大小信息。 */
async function entryFor(path: string, name: string, canonicalParent: string): Promise<FileEntry> {
  const info = await lstat(path);
  const target = info.isSymbolicLink() ? await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ELOOP') return info;
    throw error;
  }) : info;
  return { name, path, identityPath: join(canonicalParent, name), kind: info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'directory' : 'file', isDirectory: target.isDirectory(), size: target.size };
}

/** 按需列目录，隐藏项默认不显示；目录过大时明确返回截断标记。 */
export function listFiles(path: string, showHidden = false): Promise<FileListing> {
  return fileOperation(async () => {
    const entries: FileEntry[] = [];
    let truncated = false;
    const canonicalParent = await realpath(path);
    // 定位入口也取得目录项身份；不能用入口字符串伪造 identityPath，末级链接必须保留自身类型。
    const entry = await entryFor(path, basename(path) || path, await realpath(dirname(path)));
    const directory = await opendir(path);
    let visited = 0;
    for await (const item of directory) {
      if (++visited > MAX_FILE_LIST_VISITS) { truncated = true; break; }
      if (!showHidden && item.name.startsWith('.')) continue;
      if (entries.length >= MAX_FILE_LIST_ENTRIES) { truncated = true; break; }
      entries.push(await entryFor(join(path, item.name), item.name, canonicalParent));
    }
    entries.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
    return { path, directory: entry, entries, truncated };
  });
}

/** 深度搜索名称而非文件正文；访问量、结果和取消都有明确边界，且不递归符号链接。 */
export function searchFiles(root: string, query: string, showHidden = false, signal?: AbortSignal): Promise<FileSearchResult> {
  return fileOperation(async () => {
    const entries: FileEntry[] = [];
    const pending = [root];
    let visited = 0;
    if (!query.trim()) return { entries, truncated: false };
    while (pending.length) {
      if (signal?.aborted) throw new FileError(499, '搜索已取消');
      const path = pending.pop();
      const canonicalParent = await realpath(path);
      const directory = await opendir(path);
      for await (const item of directory) {
        if (signal?.aborted) throw new FileError(499, '搜索已取消');
        if (++visited > MAX_FILE_SEARCH_VISITS) return { entries, truncated: true };
        if (!showHidden && item.name.startsWith('.')) continue;
        const entry = await entryFor(join(path, item.name), item.name, canonicalParent);
        if (entry.name.toLocaleLowerCase().includes(query.toLocaleLowerCase())) {
          if (entries.length >= MAX_FILE_SEARCH_RESULTS) return { entries, truncated: true };
          entries.push(entry);
        }
        if (entry.kind === 'directory') pending.push(entry.path);
      }
    }
    return { entries, truncated: false };
  });
}
