import { constants } from 'node:fs';
import { open, mkdir, lstat, stat, realpath, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { FileEntry, FileDocument, FileDeletedEntry, FileRenamedEntry } from '../src/shared/files';
import { MAX_FILE_TEXT_BYTES, validFileName } from '../src/shared/files';
import { FileError, fileOperation } from './file-paths';
import { fileEntryIdentity, fileVersion, readFileDocument } from './file-read';
import { filePathContains } from '../src/shared/file-path-identity';

let mutationTail: Promise<unknown> = Promise.resolve();

/** 文件管理和保存共用队列，避免应用内别名、父目录删除和重命名互相穿透。 */
function mutate<T>(run: () => Promise<T>): Promise<T> {
  const result = mutationTail.then(() => fileOperation(async () => {
    try { return await run(); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new FileError(409, '目标已存在', error);
      throw error;
    }
  }));
  mutationTail = result.catch(() => undefined);
  return result;
}

/** 必须是已有文本；丢失和重建都按冲突处理，禁止从旧标签复活文件。 */
export function saveFile(path: string, content: string, version: string): Promise<FileDocument> {
  return mutate(async () => {
    if (typeof content !== 'string' || typeof version !== 'string' || !version) throw new FileError(400, '保存需要正文和读取版本');
    const data = Buffer.from(content, 'utf8');
    if (data.length > MAX_FILE_TEXT_BYTES) throw new FileError(413, '文本超过 2 MiB 上限');
    if (data.includes(0) || data.toString('utf8') !== content) throw new FileError(415, '只能保存有效 UTF-8 文本');
    let existing: FileDocument;
    try { existing = await readFileDocument(path); }
    catch (error) {
      if (error instanceof FileError && error.status === 404) throw new FileError(409, '文件已删除或移动，请重新打开', error);
      throw error;
    }
    if (existing.kind !== 'text' || existing.version !== version) throw new FileError(409, '文件已变化，请保留草稿并重新加载');
    const canonical = await realpath(path);
    const handle = await open(canonical, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_FILE_TEXT_BYTES) throw new FileError(409, '文件身份已变化');
      const previous = Buffer.alloc(info.size + 1);
      const { bytesRead } = await handle.read(previous, 0, previous.length, 0);
      const current = await stat(path);
      if (current.dev !== info.dev || current.ino !== info.ino || await realpath(path) !== canonical
        || fileVersion(canonical, info, previous.subarray(0, bytesRead)) !== version
        || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs) {
        throw new FileError(409, '外部版本已变化，请保留草稿并重新加载');
      }
      // 原位写入保留权限、硬链接和符号链接目标；外部非合作进程仍存在检查后竞争窗口。
      let offset = 0;
      while (offset < data.length) {
        const { bytesWritten } = await handle.write(data, offset, data.length - offset, offset);
        if (!bytesWritten) throw new FileError(500, '文件写入未完成');
        offset += bytesWritten;
      }
      await handle.truncate(data.length);
      await handle.sync();
    } finally { await handle.close(); }
    return readFileDocument(path);
  }).catch((error: unknown) => {
    // 检查后被外部进程删除同样属于版本冲突，不能让旧标签重新创建目标。
    if (error instanceof FileError && error.status === 404) throw new FileError(409, '文件已删除或移动，请重新打开', error);
    throw error;
  });
}

/** 名称只接受一个目录项，避免新建操作隐式创建上级目录。 */
/** 独占创建文件或目录，存在同名项（包括断链）时绝不覆盖。 */
export function createFileEntry(parent: string, name: string, kind: 'file' | 'directory'): Promise<FileEntry> {
  return mutate(async () => {
    if (!validFileName(name)) throw new FileError(400, '请输入有效文件名称');
    if (kind !== 'file' && kind !== 'directory') throw new FileError(400, '无效文件类型');
    const path = resolve(parent, name);
    if (kind === 'directory') await mkdir(path);
    else { const handle = await open(path, 'wx'); await handle.close(); }
    const info = await lstat(path);
    return { name, path, identityPath: await fileEntryIdentity(path), kind, isDirectory: kind === 'directory', size: info.size };
  });
}

/** 根路径不可删除/移动；删除普通链接只作用于链接本身而不保护其目标。 */
async function protectRoot(path: string, projectRoot?: string): Promise<void> {
  const absolute = resolve(path);
  if (dirname(absolute) === absolute || (projectRoot && absolute === resolve(projectRoot))) throw new FileError(400, '不能删除或移动根目录');
  const info = await lstat(absolute);
  // 错误示范：只比较相等会允许递归删除项目的父目录；末级链接本身不包含目标项目。
  if (!info.isSymbolicLink() && projectRoot && filePathContains(await realpath(absolute), await realpath(projectRoot))) {
    throw new FileError(400, '不能删除或移动项目根目录及其上级目录');
  }
}

/** 应用内拒绝覆盖和目录移入自身；外部进程的重命名竞争不属于跨进程事务保证。 */
export function renameFileEntry(path: string, targetPath: string, projectRoot?: string): Promise<FileRenamedEntry> {
  return mutate(async () => {
    if (!validFileName(basename(targetPath))) throw new FileError(400, '请输入有效文件名称');
    await protectRoot(path, projectRoot);
    const source = await lstat(path);
    const identityPath = await fileEntryIdentity(path);
    try { await lstat(targetPath); throw new FileError(409, '目标已存在'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const target = resolve(await realpath(dirname(targetPath)), basename(targetPath));
    if (source.isDirectory()) {
      const child = relative(await realpath(path), target);
      if (!child || (!child.startsWith(`..${sep}`) && child !== '..' && !isAbsolute(child))) {
        throw new FileError(400, '不能将目录移动到自身内部');
      }
    }
    await rename(path, targetPath);
    return { path, newPath: targetPath, identityPath, newIdentityPath: target };
  });
}

/** 删除确认由调用界面负责；服务只删链接自身，普通目录允许递归直接删除。 */
export function deleteFileEntry(path: string, projectRoot?: string): Promise<FileDeletedEntry> {
  return mutate(async () => {
    await protectRoot(path, projectRoot);
    const info = await lstat(path);
    const identityPath = await fileEntryIdentity(path);
    if (info.isSymbolicLink()) await unlink(path);
    else await rm(path, { recursive: info.isDirectory(), force: false });
    return { path, identityPath };
  });
}
