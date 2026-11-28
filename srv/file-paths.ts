import { isAbsolute, resolve } from 'node:path';

/** 文件错误携带公开状态；不将失败转换为成功的空文件。 */
export class FileError extends Error {
  readonly cause?: unknown;
  readonly code?: string;
  constructor(public status: number, message: string, cause?: unknown) {
    super(message);
    this.name = 'FileError';
    this.cause = cause;
    this.code = (cause as NodeJS.ErrnoException)?.code;
  }
}

/** 只对相对路径要求可信项目根；绝对路径按服务器系统权限访问。 */
export function resolveFilePath(raw: string, projectRoot?: string): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0') || /^[a-z][a-z\d+.-]*:\/\//i.test(raw)) {
    throw new FileError(400, '无效文件路径');
  }
  if (isAbsolute(raw)) return resolve(raw);
  if (!projectRoot || !isAbsolute(projectRoot)) throw new FileError(400, '请先选择有效项目');
  return resolve(projectRoot, raw);
}

/** 统一映射系统错误，保留不存在和权限失败的可见区别。 */
export async function fileOperation<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    if (error instanceof FileError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new FileError(404, '文件或目录不存在', error);
    if (code === 'EACCES' || code === 'EPERM') throw new FileError(403, '没有文件访问权限', error);
    if (code === 'ELOOP') throw new FileError(400, '符号链接循环', error);
    // 错误示范：只创建通用 500 而丢弃 cause，会抹掉磁盘故障和代码缺陷的原始堆栈。
    throw new FileError(500, '文件操作失败', error);
  }
}
