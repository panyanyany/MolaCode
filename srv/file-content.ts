import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WriteHeadWithSecurity } from './http-api-utils';
import { FileError, fileOperation } from './file-paths';
import { videoMime } from './file-signatures';

export const FILE_CONTENT_COOKIE = 'webcoding_file_access';
export const FILE_CONTENT_PREFIX = '/api/files/content/';

/** 原生 video/下载无法携带 JS Bearer 头；只在只读内容路由接受 HttpOnly 的同源凭据。 */
export function readFileContentCookie(req: IncomingMessage): string {
  const value = (req.headers.cookie || '').split(';').map(part => part.trim())
    .find(part => part.startsWith(`${FILE_CONTENT_COOKIE}=`))?.slice(FILE_CONTENT_COOKIE.length + 1);
  try { return value ? decodeURIComponent(value) : ''; } catch { return ''; }
}

/** 支持单段、开放尾部及后缀 Range；不忽略非法 Range 返回整份大文件。 */
export function fileByteRange(value: string | undefined, size: number): { start: number; end: number } | undefined {
  if (value === undefined) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2]) || !size) throw new FileError(416, '无效文件字节范围');
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) {
    throw new FileError(416, '文件字节范围超出大小');
  }
  return { start, end };
}

/** 有界缓冲流式输出，大小不受文本编辑限额影响；客户端离开会由 pipeline 关闭读取流。 */
export async function streamFileContent(req: IncomingMessage, res: ServerResponse, path: string,
  mode: 'video' | 'download', writeHead: WriteHeadWithSecurity): Promise<void> {
  await fileOperation(async () => {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new FileError(400, '只能下载或播放普通文件');
      let mime = 'application/octet-stream';
      if (mode === 'video') {
        const header = Buffer.alloc(512);
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        const detected = videoMime(header.subarray(0, bytesRead));
        if (!detected) throw new FileError(415, '不是支持的视频容器，请下载后使用本地播放器打开');
        mime = detected;
      }
      const headers: Record<string, string | number> = { 'Cache-Control': 'no-store',
        'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
        'Accept-Ranges': 'bytes' };
      let range: ReturnType<typeof fileByteRange>;
      try { range = fileByteRange(req.headers.range, info.size); }
      catch (error) { res.setHeader('Content-Range', `bytes */${info.size}`); throw error; }
      const size = range ? range.end - range.start + 1 : info.size;
      headers['Content-Length'] = size;
      if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${info.size}`;
      if (mode === 'download') {
        const name = encodeURIComponent(basename(path)).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
        headers['Content-Disposition'] = `attachment; filename="download"; filename*=UTF-8''${name}`;
      }
      if (res.destroyed) return;
      writeHead(res, range ? 206 : 200, headers);
      if (req.method === 'HEAD' || !size) { res.end(); return; }
      // 错误示范：readFile/blob() 会把数 GB 视频完整装进内存，并使开始播放/下载等待整份文件。
      // 普通下载也固定终点：不能声明初始长度，却在文件追加后继续读到新的 EOF。
      await pipeline(handle.createReadStream({ ...(range || { start: 0, end: info.size - 1 }), autoClose: false, highWaterMark: 64 * 1024 }), res);
    } finally { await handle.close(); }
  });
}
