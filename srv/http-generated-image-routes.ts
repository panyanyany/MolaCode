import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHttpApiResponder, readBearerToken, type WriteHeadWithSecurity } from './http-api-utils';
import { FileError } from './file-paths';
import type { ImageVariant, ReadGeneratedImageResult } from './generated-images';
import { buildImageCacheControl, computeImageEtag } from './image-thumbnails';

/** 图片与会话使用同一认证边界；禁止把服务器文件路径或 token 放进公开链接。 */
export function setupGeneratedImageHttpRoutes(deps: {
  hasActiveToken(token: string): boolean;
  read(sessionId: string, toolId: string, options?: { variant?: ImageVariant }): Promise<ReadGeneratedImageResult>;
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
    const rawVariant = url.searchParams.get('variant');
    if (rawVariant !== null && rawVariant !== 'full' && rawVariant !== 'thumb') {
      throw new FileError(400, '不支持的图片规格');
    }
    const variant: ImageVariant = rawVariant === 'thumb' ? 'thumb' : 'full';
    const image = await deps.read(match[1], match[2], { variant });
    if (res.destroyed) return;
    const etag = computeImageEtag(image.data);
    const cacheHeaders: Record<string, string> = {
      ETag: etag,
      'Cache-Control': buildImageCacheControl(image.expiresAtMs),
      Vary: 'Authorization',
      'X-Content-Type-Options': 'nosniff',
      ...(image.expiresAtMs ? { 'X-Image-Expires-At': String(Math.trunc(image.expiresAtMs)) } : {}),
    };
    if (req.headers['if-none-match'] === etag) {
      deps.writeHeadWithSecurity(res, 304, cacheHeaders);
      res.end();
      return;
    }
    deps.writeHeadWithSecurity(res, 200, {
      'Content-Type': image.mime,
      'Content-Length': image.data.length,
      ...cacheHeaders,
    });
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
