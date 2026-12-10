import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { FileProject } from '../src/shared/files';
import { MAX_FILE_TEXT_BYTES } from '../src/shared/files';
import { createHttpApiResponder, readBearerToken, type WriteHeadWithSecurity } from './http-api-utils';
import { FileError, resolveFilePath } from './file-paths';
import { listFiles, readFileDocument, readFileMetadata, readFileImage, readFileImageThumbnail, searchFiles } from './file-read';
import { getOrCreateMemoryThumbnail } from './image-thumbnails';
import { FILE_CONTENT_COOKIE, FILE_CONTENT_PREFIX, readFileContentCookie, streamFileContent } from './file-content';
import { createFileEntry, deleteFileEntry, renameFileEntry, saveFile } from './file-mutations';

// ASCII 控制字符在 JSON 中最多膨胀六倍，另留 64 KiB 给路径和版本等元数据。
export const MAX_FILE_REQUEST_BYTES = MAX_FILE_TEXT_BYTES * 6 + 64 * 1024;
export interface FileHttpDependencies {
  hasActiveToken: (token: string) => boolean;
  getProjects: () => FileProject[];
  writeHeadWithSecurity: WriteHeadWithSecurity;
  plog: (level: string, event: string, data: Record<string, unknown>) => void;
}

/** 累积请求前检查长度；超限后丢弃后续数据以便返回 413 而非销毁连接。 */
function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = () => {
      req.off('data', onData); req.off('end', onEnd); req.off('error', onError); req.off('aborted', onAbort);
    };
    const fail = (error: Error) => { cleanup(); chunks.length = 0; req.resume(); reject(error); };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_FILE_REQUEST_BYTES) { fail(new FileError(413, '文件请求超过传输大小上限')); return; }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      try {
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid');
        resolve(body as Record<string, unknown>);
      } catch { reject(new FileError(400, '请求必须是有效 JSON 对象')); }
    };
    const onError = () => fail(new FileError(400, '请求读取失败'));
    const onAbort = () => fail(new FileError(400, '请求已取消'));
    req.on('data', onData); req.on('end', onEnd); req.on('error', onError); req.on('aborted', onAbort);
    if (Number(req.headers['content-length']) > MAX_FILE_REQUEST_BYTES) fail(new FileError(413, '文件请求超过传输大小上限'));
  });
}

/** 参数类型在服务边界校验，不把数字、空值或对象强制转换成文件路径。 */
function text(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new FileError(400, `${label}必须是字符串`);
  return value;
}

/** 所有文件操作复用现有认证与安全响应头，路由始终同步声明是否接管。 */
export function setupFileHttpRoutes(deps: FileHttpDependencies) {
  const api = createHttpApiResponder(deps);
  const json = (res: ServerResponse, status: number, payload: unknown) => {
    if (!res.destroyed && !res.writableEnded) api.sendJson(res, status, payload, { 'Cache-Control': 'no-store' });
  };

  async function route(req: IncomingMessage, res: ServerResponse, url: URL) {
    // 清除本浏览器的只读凭据不授予任何能力；登出后也必须能删除 HttpOnly Cookie。
    if (url.pathname === '/api/files/access' && req.method === 'DELETE') {
      res.setHeader('Set-Cookie', `${FILE_CONTENT_COOKIE}=; Path=${FILE_CONTENT_PREFIX}; HttpOnly; SameSite=Strict; Max-Age=0`);
      json(res, 200, { ok: true }); return;
    }
    const isContent = url.pathname.startsWith(FILE_CONTENT_PREFIX);
    const token = readBearerToken(req) || (!req.headers.authorization && isContent ? readFileContentCookie(req) : '');
    if (!token || !deps.hasActiveToken(token)) throw new FileError(401, '请先登录');
    const action = url.pathname.slice('/api/files/'.length);
    const contentMode = isContent ? url.pathname.slice(FILE_CONTENT_PREFIX.length) : '';
    if (contentMode && contentMode !== 'video' && contentMode !== 'download') throw new FileError(404, '不存在的文件内容操作');
    const reads = ['read', 'stat', 'list', 'search', 'image', 'content/video', 'content/download'];
    const writes = ['save', 'create', 'rename', 'delete', 'access'];
    if (![...reads, ...writes].includes(action)) throw new FileError(404, '不存在的文件操作');
    const method = writes.includes(action) ? 'POST' : 'GET';
    if (req.method !== method && !(isContent && req.method === 'HEAD')) throw new FileError(405, '请求方法不支持');
    const input: Record<string, unknown> = method === 'POST' ? await readBody(req) : Object.fromEntries(url.searchParams);
    const projectId = input.projectId === undefined ? '' : text(input.projectId, '项目');
    const project = deps.getProjects().find((item) => item.id === projectId);
    const path = resolveFilePath(text(input.path, '文件路径'), project?.path);
    const hidden = input.hidden === '1';
    if (isContent) {
      await streamFileContent(req, res, path, contentMode as 'video' | 'download', deps.writeHeadWithSecurity);
    } else if (action === 'access') {
      // Cookie 仅限只读内容路由；每次授权仍校验当前 Bearer，不开放编辑/列目录的 Cookie 认证。
      const secure = 'encrypted' in req.socket && req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
      res.setHeader('Set-Cookie', `${FILE_CONTENT_COOKIE}=${encodeURIComponent(token)}; Path=${FILE_CONTENT_PREFIX}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
      json(res, 200, { ok: true });
    } else if (action === 'read' || action === 'stat') {
      const file = action === 'stat' ? await readFileMetadata(path) : await readFileDocument(path);
      json(res, 200, { ok: true, file });
    } else if (action === 'list') {
      json(res, 200, { ok: true, listing: await listFiles(path, hidden) });
    } else if (action === 'search') {
      const controller = new AbortController();
      const abort = () => controller.abort();
      req.once('aborted', abort); res.once('close', abort);
      try { json(res, 200, { ok: true, ...await searchFiles(path, text(input.q ?? '', '查询'), hidden, controller.signal) }); }
      finally { req.off('aborted', abort); res.off('close', abort); }
    } else if (action === 'image') {
      const rawVariant = input.variant === undefined ? '' : text(input.variant, '图片规格').trim();
      if (rawVariant && rawVariant !== 'thumb') throw new FileError(400, '不支持的图片规格');
      const output = rawVariant === 'thumb'
        ? await readFileImageThumbnail(path, (cacheKey, loadOriginal) => getOrCreateMemoryThumbnail(cacheKey, loadOriginal))
        : await readFileImage(path);
      if (res.destroyed || res.writableEnded) return;
      deps.writeHeadWithSecurity(res, 200, { 'Cache-Control': 'no-store', 'Content-Type': output.mime, 'X-Content-Type-Options': 'nosniff', 'Content-Length': output.data.length });
      res.end(output.data);
    } else if (action === 'save') {
      json(res, 200, { ok: true, file: await saveFile(path, text(input.content, '文件正文'), text(input.version, '文件版本')) });
    } else if (action === 'create') {
      if (input.kind !== 'file' && input.kind !== 'directory') throw new FileError(400, '无效文件类型');
      json(res, 200, { ok: true, entry: await createFileEntry(path, text(input.name, '文件名称'), input.kind) });
    } else if (action === 'rename') {
      const target = resolveFilePath(text(input.targetPath, '目标路径'), project?.path);
      json(res, 200, { ok: true, ...await renameFileEntry(path, target, project?.path) });
    } else {
      json(res, 200, { ok: true, ...await deleteFileEntry(path, project?.path) });
    }
  }

  function handleFileHttpRequest(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    if (!url.pathname.startsWith('/api/files/')) return false;
    const requestId = randomUUID();
    void route(req, res, url).catch((error: unknown) => {
      req.resume();
      // 错误示范：仅凭 res.destroyed 返回，会吞掉 pipeline 因 EIO 销毁响应后的真实故障。
      const cause = error instanceof FileError ? error.cause : error;
      const code = (cause as NodeJS.ErrnoException)?.code;
      const cancelled = res.destroyed && ['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'ABORT_ERR'].includes(code || '');
      if (cancelled) return;
      const failure = error instanceof FileError ? error : new FileError(500, '文件操作失败', error);
      // 预期的权限、冲突及参数失败直接返回；真正的服务故障只在此记录一次完整原因链。
      if (failure.status >= 500) {
        const errors: Array<{ message: string; stack?: string; code?: string }> = [];
        const seen = new Set<unknown>();
        for (let cause: unknown = failure; cause && !seen.has(cause); cause = (cause as FileError).cause) {
          seen.add(cause);
          errors.push(cause instanceof Error ? { message: cause.message, stack: cause.stack, code: (cause as FileError).code } : { message: String(cause) });
        }
        deps.plog('ERROR', 'file_operation_failed', { requestId, action: url.pathname, errors });
      }
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(failure); return; }
      json(res, failure.status, { ok: false, message: failure.message });
    });
    return true;
  }
  return { handleFileHttpRequest };
}
