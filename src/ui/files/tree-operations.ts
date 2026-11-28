import type { FileContext, FileEntry, FileDeletedEntry } from '../../shared/files';
import { validFileName } from '../../shared/files';
import { filePathKey, filePathParent, filePathJoin } from '../../shared/file-path-identity';
import type { FilesApi } from './api';

/** 文件管理仅接受单个名称，不允许借重命名输入隐式移动到其他目录。 */
export function fileSiblingPath(path: string, name: string): string {
  const clean = name.trim();
  if (!validFileName(name) || !validFileName(clean)) throw new Error('文件名称无效');
  return filePathJoin(filePathParent(path), clean);
}

/** 删除确认与草稿保护必须全部完成，才调用真实删除接口；符号链接不探测其目标内容。 */
export class FileTreeOperations {
  constructor(private readonly api: Pick<FilesApi, 'list' | 'delete'>, private readonly confirm: (message: string) => boolean) {}

  async remove(context: FileContext, entry: FileEntry, beforeDelete?: (path: string, context: FileContext) => boolean | Promise<boolean>): Promise<FileDeletedEntry | undefined> {
    if (filePathKey(entry.path) === filePathKey(context.root)) throw new Error('不能删除项目根目录');
    if (!this.confirm(`确认直接删除以下目标？删除后无法恢复。\n${entry.path}`)) return;
    if (entry.kind === 'directory') {
      const listing = await this.api.list(context, entry.path, true);
      if (listing.entries.length && !this.confirm(`此文件夹包含子项，将一并永久删除。\n${entry.path}\n确认继续？`)) return;
    }
    if (beforeDelete && !await beforeDelete(entry.identityPath, context)) return;
    return this.api.delete(context, entry.path);
  }
}
