// @ts-nocheck

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getVersionedCssAssetVersion, renderVersionedCssImports } from './css-assets';
import { attachmentMetaPath, attachmentThumbPath, loadAttachmentMeta, resolveAttachmentStoragePath } from './attachment-store';
import { buildImageCacheControl, computeImageEtag, getOrCreateDiskThumbnail } from './image-thumbnails';

export function setupHttpHandlers(deps) {
  const {
    port,
    configDir,
    sessionsDir,
    logsDir,
    attachmentsDir,
    rootDir,
    attachmentTtlMs,
    maxAttachmentSize,
    imageMimeTypes,
    hasActiveToken,
    publicRoot,
    contentTypes,
    writeHeadWithSecurity,
  } = deps;

  function getPublicAssetVersion(name) {
    try {
      const stat = fs.statSync(path.join(publicRoot, name));
      return Math.trunc(stat.mtimeMs).toString(36);
    } catch {
      return 'dev';
    }
  }

  function renderIndexHtml() {
    const indexPath = path.join(publicRoot, 'index.html');
    const html = fs.readFileSync(indexPath, 'utf8');
    const styleVersion = getVersionedCssAssetVersion(path.join(publicRoot, 'style.css'), publicRoot);
    const metaBarVersion = getPublicAssetVersion('msg-meta-bar.css');
    const tailwindVersion = getPublicAssetVersion('tw.css');
    const appNextVersion = getPublicAssetVersion('app.next.js');
    return html
      .replace('href="style.css"', `href="style.css?v=${styleVersion}"`)
      .replace('href="msg-meta-bar.css"', `href="msg-meta-bar.css?v=${metaBarVersion}"`)
      .replace('__TAILWIND_VERSION__', tailwindVersion)
      .replace('__APP_NEXT_VERSION__', appNextVersion);
  }

  function resolveStaticPath(urlPath) {
    const fullPath = path.resolve(publicRoot, `.${urlPath}`);
    return fullPath.startsWith(publicRoot) ? fullPath : null;
  }

  function getContentType(filePath) {
    return contentTypes[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  }

  function writeJson(res, statusCode, payload) {
    writeHeadWithSecurity(res, statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload, null, 2));
  }

  function sanitizeId(id) {
    return String(id || '').replace(/[^a-zA-Z0-9\-]/g, '');
  }

  function extractBearerToken(req) {
    const header = String(req.headers.authorization || '');
    const match = header.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
  }

  function safeFilename(name) {
    return String(name || 'image')
      .replace(/[\/\\?%*:|"<>]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'image';
  }

  function extFromMime(mime) {
    switch (mime) {
      case 'image/png': return '.png';
      case 'image/jpeg': return '.jpg';
      case 'image/webp': return '.webp';
      case 'image/gif': return '.gif';
      default: return '';
    }
  }

  function attachmentDataPath(id, ext = '') {
    return path.join(attachmentsDir, `${sanitizeId(id)}${ext}`);
  }

  function detectMimeFromMagic(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
    if (
      buffer.length >= 8 &&
      buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
      buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
    ) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (buffer.length >= 6 && (buffer.toString('ascii', 0, 6) === 'GIF87a' || buffer.toString('ascii', 0, 6) === 'GIF89a')) return 'image/gif';
    if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    return null;
  }

  function writeJsonAtomic(filePath, value) {
    const tempPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    fs.writeFileSync(tempPath, JSON.stringify(value, null, 2));
    fs.renameSync(tempPath, filePath);
  }

  function removeAttachmentById(id) {
    const metaPath = attachmentMetaPath(attachmentsDir, id);
    // 存储路径经统一入口归一：存量相对路径与新写入的绝对路径都能正确删除。
    const meta = loadAttachmentMeta(attachmentsDir, id);
    const targets = [
      metaPath,
      attachmentThumbPath(attachmentsDir, id),
      resolveAttachmentStoragePath(rootDir, meta),
    ].filter(Boolean);
    for (const target of targets) {
      try { if (fs.existsSync(target)) fs.unlinkSync(target); } catch {}
    }
  }

  function cleanupExpiredAttachments() {
    let files = [];
    try {
      files = fs.readdirSync(attachmentsDir).filter((file) => file.endsWith('.json'));
    } catch {
      return;
    }
    for (const file of files) {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(attachmentsDir, file), 'utf8'));
        const expiresAtMs = new Date(meta?.expiresAt || 0).getTime();
        if (expiresAtMs && Date.now() > expiresAtMs) removeAttachmentById(meta?.id || file.replace(/\.json$/i, ''));
      } catch {}
    }
  }

  function handleHttpRequest(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (url.pathname === '/healthz') {
      return writeJson(res, 200, {
        ok: true,
        service: 'webcoding-ts',
        port,
        configDir,
        sessionsDir,
        logsDir,
        timestamp: new Date().toISOString(),
      });
    }

    if (url.pathname === '/api/bootstrap') {
      return writeJson(res, 200, {
        ok: true,
        service: 'webcoding-ts',
        mode: 'parallel-migration',
        port,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/attachments') {
      const token = extractBearerToken(req);
      if (!token || !hasActiveToken(token)) {
        return writeJson(res, 401, { ok: false, message: 'Not authenticated' });
      }
      const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      let rawName = 'image';
      try { rawName = decodeURIComponent(String(req.headers['x-filename'] || 'image')); } catch {}
      const filename = safeFilename(rawName);
      if (!imageMimeTypes.has(mime)) {
        return writeJson(res, 400, { ok: false, message: '仅支持 PNG/JPG/WEBP/GIF 图片' });
      }

      const chunks = [];
      let total = 0;
      let aborted = false;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxAttachmentSize) {
          aborted = true;
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (aborted) return writeJson(res, 413, { ok: false, message: '图片大小不能超过 10MB' });
        const buffer = Buffer.concat(chunks);
        if (buffer.length === 0) return writeJson(res, 400, { ok: false, message: '图片内容为空' });
        const actualMime = detectMimeFromMagic(buffer);
        if (!actualMime || actualMime !== mime) {
          return writeJson(res, 400, { ok: false, message: '图片内容与声明类型不一致或文件已损坏' });
        }
        const id = crypto.randomUUID();
        const ext = extFromMime(mime) || path.extname(filename) || '';
        const dataPath = attachmentDataPath(id, ext);
        const now = new Date();
        const meta = {
          id,
          kind: 'image',
          filename,
          mime,
          size: buffer.length,
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + attachmentTtlMs).toISOString(),
          // 新附件写入绝对路径；历史附件仍是相对仓库根的路径。两种格式都由 attachment-store 统一归一，
          // 读取方不得直读 meta.path（见 srv/attachment-store.ts 顶部说明）。
          path: dataPath,
        };
        try {
          fs.writeFileSync(dataPath, buffer);
          writeJsonAtomic(attachmentMetaPath(attachmentsDir, id), meta);
          return writeJson(res, 200, {
            ok: true,
            attachment: {
              id,
              kind: 'image',
              filename,
              mime,
              size: buffer.length,
              createdAt: meta.createdAt,
              expiresAt: meta.expiresAt,
              storageState: 'available',
            },
          });
        } catch {
          try { if (fs.existsSync(dataPath)) fs.unlinkSync(dataPath); } catch {}
          try { if (fs.existsSync(attachmentMetaPath(attachmentsDir, id))) fs.unlinkSync(attachmentMetaPath(attachmentsDir, id)); } catch {}
          return writeJson(res, 500, { ok: false, message: '保存附件失败，请稍后重试' });
        }
      });
      req.on('error', () => {
        if (!res.headersSent) writeJson(res, 500, { ok: false, message: '上传过程中断' });
      });
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/attachments/')) {
      const sendError = (status, message) => {
        writeHeadWithSecurity(res, status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: false, message }));
      };
      const token = extractBearerToken(req);
      if (!token || !hasActiveToken(token)) {
        return sendError(401, 'Not authenticated');
      }
      const match = url.pathname.match(/^\/api\/attachments\/([a-zA-Z0-9-]{1,128})$/);
      if (!match) {
        return sendError(400, '附件 ID 无效');
      }
      const rawVariant = url.searchParams.get('variant');
      if (rawVariant !== null && rawVariant !== 'full' && rawVariant !== 'thumb') {
        return sendError(400, '不支持的图片规格');
      }
      const id = match[1];
      const meta = loadAttachmentMeta(attachmentsDir, id);
      if (!meta) {
        return sendError(404, '图片附件不存在');
      }
      const expiresAtMs = meta?.expiresAt ? new Date(meta.expiresAt).getTime() : 0;
      if (expiresAtMs && Date.now() > expiresAtMs) {
        removeAttachmentById(id);
        return sendError(410, '图片已超过 7 天保留期');
      }
      const storagePath = resolveAttachmentStoragePath(rootDir, meta);
      if (!storagePath || !fs.existsSync(storagePath)) {
        return sendError(404, '图片附件文件不存在');
      }
      void (async () => {
        try {
          const payload = rawVariant === 'thumb'
            ? await getOrCreateDiskThumbnail(
              attachmentThumbPath(attachmentsDir, id),
              () => fs.promises.readFile(storagePath),
              {
                onError: (stage, error) => {
                  const err = error as Error;
                  deps.plog?.('WARN', 'attachment_thumb_cache_error', { id, stage, message: err?.message || String(error), stack: err?.stack });
                },
              },
            )
            : await (async () => {
              const original = await fs.promises.readFile(storagePath);
              const mime = detectMimeFromMagic(original) || meta.mime || 'application/octet-stream';
              return { data: original, mime };
            })();
          if (res.destroyed || res.writableEnded) return;
          const etag = computeImageEtag(payload.data);
          const cacheHeaders = {
            ETag: etag,
            'Cache-Control': buildImageCacheControl(expiresAtMs || undefined),
            Vary: 'Authorization',
            'X-Content-Type-Options': 'nosniff',
            ...(expiresAtMs ? { 'X-Image-Expires-At': String(Math.trunc(expiresAtMs)) } : {}),
          };
          if (req.headers['if-none-match'] === etag) {
            writeHeadWithSecurity(res, 304, cacheHeaders);
            res.end();
            return;
          }
          writeHeadWithSecurity(res, 200, {
            'Content-Type': payload.mime,
            'Content-Length': payload.data.length,
            ...cacheHeaders,
          });
          res.end(payload.data);
        } catch (error) {
          const err = error as Error;
          if (deps.plog) {
            deps.plog('ERROR', 'attachment_read_failed', { id, variant: rawVariant || 'full', message: err?.message || String(error), stack: err?.stack, cause: err?.cause });
          } else {
            console.error('[attachment_read_failed]', { id, variant: rawVariant || 'full' }, error);
          }
          if (!res.destroyed && !res.writableEnded) {
            sendError(500, '读取图片附件失败');
          }
        }
      })();
      return;
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/attachments/')) {
      const token = extractBearerToken(req);
      if (!token || !hasActiveToken(token)) {
        return writeJson(res, 401, { ok: false, message: 'Not authenticated' });
      }
      const id = sanitizeId(url.pathname.split('/').pop() || '');
      if (!id) return writeJson(res, 400, { ok: false, message: '缺少附件 ID' });
      removeAttachmentById(id);
      return writeJson(res, 200, { ok: true });
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      writeHeadWithSecurity(res, 200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderIndexHtml());
      return;
    }

    const filePath = resolveStaticPath(url.pathname);
    if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      writeHeadWithSecurity(res, 404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    if (url.pathname === '/style.css') {
      writeHeadWithSecurity(res, 200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(renderVersionedCssImports(filePath, publicRoot));
      return;
    }

    writeHeadWithSecurity(res, 200, { 'Content-Type': getContentType(filePath) });
    fs.createReadStream(filePath).pipe(res);
  }

  return {
    cleanupExpiredAttachments,
    getPublicAssetVersion,
    handleHttpRequest,
  };
}
