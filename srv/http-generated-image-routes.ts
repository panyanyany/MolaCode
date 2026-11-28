import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHttpApiResponder, readBearerToken, type WriteHeadWithSecurity } from './http-api-utils';
import { FileError } from './file-paths';

/** 图片与会话使用同一认证边界；禁止把服务器文件路径或 token 放进公开链接。 */
export function setupGeneratedImageHttpRoutes(deps: {
  hasActiveToken(token: string): boolean;
  read(sessionId: string, toolId: string): Promise<{ data: Buffer; mime: string }>;
  writeHeadWithSecurity: WriteHeadWithSecurity;
  plog(level: string, event: string, data: Record<string, unknown>): void;
}) {
  const api = createHttpApiResponder(deps);
  async function route(req: IncomingMessage, res: ServerResponse, url: URL) {
    const token = readBearerToken(req);
    if (!token || !deps.hasActiveToken(token)) throw new FileError(401, '请先登录');
    if (req.method !== 'GET') throw new FileError(405, '请求方法不支持');
    const match = url.pathname.match(/^\/api\/generated-images\/([\w-]{1,128})\/([\w-]{1,128})$/);
    if (!match) throw new FileError(400, '图片身份无效');
    const image = await deps.read(match[1], match[2]);
    if (res.destroyed) return;
    deps.writeHeadWithSecurity(res, 200, { 'Content-Type': image.mime, 'Content-Length': image.data.length,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(image.data);
  }
  return {
    handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
      if (!url.pathname.startsWith('/api/generated-images/')) return false;
      void route(req, res, url).catch(error => {
        const status = error instanceof FileError ? error.status : 500;
        if (status >= 500) deps.plog('ERROR', 'generated_image_read_failed', { path: url.pathname, message: error.message, stack: error.stack, cause: error.cause });
        if (!res.destroyed && !res.writableEnded) api.sendJson(res, status, { ok: false,
          message: error instanceof FileError ? error.message : '生成图片读取失败' }, { 'Cache-Control': 'no-store' });
      });
      return true;
    },
  };
}
