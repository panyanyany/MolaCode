// 文件工作区共享协议：前后端只通过这些公开数据结构交换文件状态。
export const MAX_FILE_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_FILE_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_FILE_LIST_ENTRIES = 2000;
export const MAX_FILE_SEARCH_RESULTS = 200;

export interface FileProject { id: string; path: string; name?: string }
export interface FileContext { projectId: string; root: string }
export interface FileLocation { path: string; line?: number; column?: number }
export interface FileEntry {
  name: string;
  path: string;
  /** 父目录规范化后的目录项身份；最后一级链接仍指向链接自身。 */
  identityPath: string;
  kind: 'file' | 'directory' | 'symlink';
  isDirectory: boolean;
  size: number;
}
export interface FileMetadata {
  path: string;
  kind: 'file' | 'image' | 'video' | 'directory' | 'unsupported';
  size: number;
  mime?: string;
  readonly?: boolean;
  reason?: string;
}
/** 完整文档与轻量元数据分离；文本必须同时提供正文和读取版本。 */
export type FileDocument = Omit<FileMetadata, 'kind'> & {
  content?: string;
  version?: string;
} & (
  | { kind: 'text'; content: string; version: string }
  | { kind: 'image'; mime: string }
  | { kind: 'video'; mime: string }
  | { kind: 'directory' }
  | { kind: 'unsupported'; reason: string }
);
export interface FileListing { path: string; directory: FileEntry; entries: FileEntry[]; truncated: boolean }
export interface FileSearchResult { entries: FileEntry[]; truncated: boolean }
export interface FileDeletedEntry { path: string; identityPath: string }
export interface FileRenamedEntry extends FileDeletedEntry { newPath: string; newIdentityPath: string }

/** 前后端共同校验单个名称；不对已存在文件的读取路径施加名称限制。 */
export function validFileName(name: unknown): name is string {
  return typeof name === 'string' && !!name.trim() && name !== '.' && name !== '..'
    && !/[\x00-\x1f\x7f/\\]/.test(name);
}
