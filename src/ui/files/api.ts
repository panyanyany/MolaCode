import type { FileContext, FileDocument, FileMetadata, FileEntry, FileListing, FileDeletedEntry, FileRenamedEntry, FileSearchResult } from '../../shared/files';

type FileAction = 'read' | 'stat' | 'list' | 'search' | 'image' | 'access' | 'save' | 'create' | 'rename' | 'delete';
interface RequestOptions { mutation?: Record<string, string>; query?: Record<string, string>; signal?: AbortSignal }

/** 请求失败保留 HTTP 状态与解析原因，不能让网关 HTML 掩盖真实状态。 */
export class FileRequestError extends Error {
  constructor(public status: number, message: string, public cause?: unknown) {
    super(message);
    this.name = 'FileRequestError';
  }
}

/** 认证文件请求只接受显式项目上下文，不读取聊天全局状态。 */
export class FilesApi {
  private accessQueue: Promise<unknown> = Promise.resolve();
  constructor(private readonly request: typeof fetch, private readonly token: () => string, private readonly options: { accessTimeoutMs?: number } = {}) {}

  private send(action: FileAction, context: FileContext, path: string, options: RequestOptions = {}) {
    const query = new URLSearchParams({ projectId: context.projectId, path, ...options.query });
    return this.request(`/api/files/${action}?${query}`, {
      method: options.mutation ? 'POST' : 'GET', cache: 'no-store', signal: options.signal,
      headers: { Authorization: `Bearer ${this.token()}`, ...(options.mutation ? { 'Content-Type': 'application/json' } : {}) },
      ...(options.mutation ? { body: JSON.stringify({ projectId: context.projectId, path, ...options.mutation }) } : {}),
    });
  }

  /** JSON 与 Blob 的解码边界独立；泛型只描述受控文件接口的响应协议。 */
  private async json<T>(response: Response): Promise<T> {
    let result: T & { ok: boolean; message?: string };
    try {
      result = await response.json();
      if (!result || typeof result.ok !== 'boolean') throw new Error('响应缺少文件协议状态');
    } catch (cause) {
      throw new FileRequestError(response.status, `文件接口返回无效 JSON 协议 (HTTP ${response.status})`, cause);
    }
    if (!response.ok || !result.ok) throw new FileRequestError(response.status, result.message || `文件请求失败 (HTTP ${response.status})`);
    return result;
  }

  async read(context: FileContext, path: string, signal?: AbortSignal): Promise<FileDocument> {
    return (await this.json<{ file: FileDocument }>(await this.send('read', context, path, { signal }))).file;
  }
  async stat(context: FileContext, path: string, signal?: AbortSignal): Promise<FileMetadata> {
    return (await this.json<{ file: FileMetadata }>(await this.send('stat', context, path, { signal }))).file;
  }
  async list(context: FileContext, path: string, hidden = false, signal?: AbortSignal): Promise<FileListing> {
    return (await this.json<{ listing: FileListing }>(await this.send('list', context, path, { query: hidden ? { hidden: '1' } : {}, signal }))).listing;
  }
  async search(context: FileContext, path: string, q: string, hidden = false, signal?: AbortSignal): Promise<FileSearchResult> {
    return this.json<FileSearchResult>(await this.send('search', context, path, { query: { q, ...(hidden ? { hidden: '1' } : {}) }, signal }));
  }
  async image(context: FileContext, path: string, signal?: AbortSignal): Promise<Blob> {
    const response = await this.send('image', context, path, { signal });
    if (!response.ok) await this.json<never>(response);
    return response.blob();
  }
  /** 只读授权/清理顺序执行，旧授权响应不能在登出清理后重新种入 Cookie。 */
  private access<T>(run: () => Promise<T>): Promise<T> {
    const result = this.accessQueue.then(run);
    this.accessQueue = result.catch(() => undefined); // 队列可继续；原始 result 仍将异常交给调用方。
    return result;
  }
  /** 超时覆盖响应正文解码，finally 释放计时器；失败不等于 Cookie 已清理。 */
  private async boundedAccess<T>(run: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(new FileRequestError(408, '文件内容授权/清理超时，请重试')),
      this.options.accessTimeoutMs ?? 10000);
    try {
      controller.signal.throwIfAborted();
      return await run(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw error;
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }
  clearContentAccess(): Promise<void> {
    return this.access(async () => {
      await this.boundedAccess(async signal => this.json(await this.request('/api/files/access', { method: 'DELETE', cache: 'no-store', signal })));
    });
  }
  /** 原生播放器和下载使用同源 HttpOnly 凭据；URL 只含文件上下文，绝不拼接登录 token。 */
  contentUrl(context: FileContext, path: string, mode: 'video' | 'download', signal?: AbortSignal): Promise<string> {
    const token = this.token();
    return this.access(async () => {
      if (!token || token !== this.token()) throw new FileRequestError(401, '登录状态已变化，请重新打开文件');
      await this.boundedAccess(async boundedSignal => this.json(await this.send('access', context, path, { mutation: {}, signal: boundedSignal })), signal);
      if (token !== this.token()) throw new FileRequestError(401, '登录状态已变化，请重新打开文件');
      return `/api/files/content/${mode}?${new URLSearchParams({ projectId: context.projectId, path })}`;
    });
  }
  async save(context: FileContext, path: string, content: string, version: string): Promise<FileDocument> {
    return (await this.json<{ file: FileDocument }>(await this.send('save', context, path, { mutation: { content, version } }))).file;
  }
  async create(context: FileContext, path: string, name: string, kind: 'file' | 'directory'): Promise<FileEntry> {
    return (await this.json<{ entry: FileEntry }>(await this.send('create', context, path, { mutation: { name, kind } }))).entry;
  }
  async rename(context: FileContext, path: string, targetPath: string): Promise<FileRenamedEntry> {
    return this.json<FileRenamedEntry>(await this.send('rename', context, path, { mutation: { targetPath } }));
  }
  async delete(context: FileContext, path: string): Promise<FileDeletedEntry> {
    return this.json<FileDeletedEntry>(await this.send('delete', context, path, { mutation: {} }));
  }
}
