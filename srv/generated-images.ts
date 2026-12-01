import { existsSync, mkdirSync, readdirSync, rmdirSync, statSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { generatedImageUrl, isImageGenerationKind } from '../src/shared/generated-images';
import { MAX_FILE_IMAGE_BYTES } from '../src/shared/files';
import { imageMime, readFileImage } from './file-read';
import { FileError } from './file-paths';
import { generateWebpThumbnail, getOrCreateDiskThumbnail } from './image-thumbnails';

export const GENERATED_IMAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export type ImageVariant = 'full' | 'thumb';

interface ImageSession {
  codexThreadId?: string;
  runtimeContexts?: { codex?: Record<string, { runtimeId?: string }> };
  messages?: Array<{ timestamp?: string; toolCalls?: ImageTool[]; segments?: ImageTool[] }>;
}
interface ImageTool { id?: string; kind?: string; name?: string }

/** 身份必须是一个路径段；不接受 ../、编码分隔符或任意磁盘路径。 */
function validId(id: string): boolean { return /^[A-Za-z0-9_-]{1,128}$/.test(id); }

function unlinkIfExists(filePath: string): void {
  try { unlinkSync(filePath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export interface ReadGeneratedImageResult {
  data: Buffer;
  mime: string;
  expiresAtMs?: number;
}

const THUMB_SUFFIX = '.thumb.webp';

/** 图片持久层只保存二进制，聊天 JSON、事件与 checkpoint 只保存短引用。 */
export function createGeneratedImageStore(deps: {
  sessionsDir: string;
  codexHome: string;
  loadSession: (id: string) => ImageSession | null | undefined;
  ttlMs?: number;
  now?: () => number;
  plog?: (level: string, event: string, data: Record<string, unknown>) => void;
}) {
  const ttlMs = deps.ttlMs ?? GENERATED_IMAGE_TTL_MS;
  const now = deps.now ?? Date.now;
  const rootDir = () => join(deps.sessionsDir, '_generated-images');
  const imagePath = (sessionId: string, toolId: string) => join(rootDir(), sessionId, toolId);
  const thumbPath = (sessionId: string, toolId: string) => `${imagePath(sessionId, toolId)}${THUMB_SUFFIX}`;
  const logThumbError = (stage: 'read_cache' | 'write_cache', error: unknown) => {
    const err = error as Error;
    deps.plog?.('WARN', 'generated_image_thumb_cache_error', { stage, message: err?.message || String(error), stack: err?.stack });
  };

  return {
    save(sessionId: string, toolId: string, base64: string): string {
      if (!validId(sessionId) || !validId(toolId)) throw new FileError(400, '图片身份无效');
      if (base64.length > Math.ceil(MAX_FILE_IMAGE_BYTES / 3) * 4) throw new FileError(413, '生成图片超过 10 MiB 上限');
      if (!base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) throw new FileError(415, '生成图片编码无效');
      const data = Buffer.from(base64, 'base64');
      if (data.length > MAX_FILE_IMAGE_BYTES) throw new FileError(413, '生成图片超过 10 MiB 上限');
      if (!imageMime(data)) throw new FileError(415, '生成结果不是支持的栅格图片');
      const directory = join(rootDir(), sessionId);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const target = imagePath(sessionId, toolId);
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, data, { mode: 0o600, flag: 'wx' });
        renameSync(temporary, target);
      } finally {
        unlinkIfExists(temporary);
      }
      return generatedImageUrl(sessionId, toolId);
    },
    async read(sessionId: string, toolId: string, options: { variant?: ImageVariant } = {}) {
      if (!validId(sessionId) || !validId(toolId)) throw new FileError(400, '图片身份无效');
      const variant: ImageVariant = options.variant === 'thumb' ? 'thumb' : 'full';
      const session = deps.loadSession(sessionId);
      let ownerMessageTimestamp: string | undefined;
      let foundTool = false;
      for (const message of session?.messages || []) {
        const tools = [...message.toolCalls || [], ...message.segments || []];
        if (tools.some(tool => tool.id === toolId && isImageGenerationKind(tool.kind || tool.name))) {
          foundTool = true;
          ownerMessageTimestamp = message.timestamp;
          break;
        }
      }
      if (!foundTool) throw new FileError(404, '会话中不存在这张生成图片');
      const target = imagePath(sessionId, toolId);
      if (existsSync(target)) {
        const stat = statSync(target);
        const expiresAtMs = ttlMs > 0 ? stat.mtimeMs + ttlMs : undefined;
        if (expiresAtMs && expiresAtMs <= now()) {
          unlinkIfExists(target);
          unlinkIfExists(thumbPath(sessionId, toolId));
          throw new FileError(410, '图片已超过 7 天保留期');
        }
        if (variant === 'thumb') {
          const thumb = await getOrCreateDiskThumbnail(
            thumbPath(sessionId, toolId),
            async () => (await readFileImage(target)).data,
            { onError: logThumbError },
          );
          return { ...thumb, expiresAtMs };
        }
        const image = await readFileImage(target);
        return { ...image, expiresAtMs };
      }
      // 旧版本已把 base64 截断；只按原生线程/工具身份读取 Codex 已保存的 PNG，不重写会话或重跑生图。
      const threads = new Set([session?.codexThreadId, ...Object.values(session?.runtimeContexts?.codex || {}).map(value => value.runtimeId)]);
      for (const thread of threads) {
        if (!thread || !validId(thread)) continue;
        try {
          const legacy = await readFileImage(join(deps.codexHome, 'generated_images', thread, `${toolId}.png`));
          if (variant === 'thumb') return await generateWebpThumbnail(legacy.data);
          return legacy;
        } catch (error) { if (!(error instanceof FileError) || error.status !== 404) throw error; }
      }
      if (ownerMessageTimestamp && ttlMs > 0) {
        const messageMs = new Date(ownerMessageTimestamp).getTime();
        if (Number.isFinite(messageMs) && messageMs + ttlMs <= now()) {
          throw new FileError(410, '图片已超过 7 天保留期');
        }
      }
      throw new FileError(404, '生成图片文件不存在');
    },
    /** 清理超过保留期的生图原图与缩略图，并回收空会话目录。 */
    cleanupExpired(nowMs: number = now()): number {
      if (ttlMs <= 0) return 0;
      const base = rootDir();
      if (!existsSync(base)) return 0;
      let removed = 0;
      let sessionDirs: string[] = [];
      try { sessionDirs = readdirSync(base); } catch { return 0; }
      for (const sessionDir of sessionDirs) {
        const fullDir = join(base, sessionDir);
        let entries: string[] = [];
        try {
          if (!statSync(fullDir).isDirectory()) continue;
          entries = readdirSync(fullDir);
        } catch { continue; }
        const entrySet = new Set(entries);
        // 先按原图 mtime 清理过期原图并连带删除对应缩略图，避免较晚懒生成的缩略图滞留。
        for (const entry of entries) {
          if (entry.endsWith(THUMB_SUFFIX)) continue;
          const filePath = join(fullDir, entry);
          try {
            const stat = statSync(filePath);
            if (!stat.isFile()) continue;
            if (stat.mtimeMs + ttlMs <= nowMs) {
              unlinkIfExists(filePath);
              entrySet.delete(entry);
              removed++;
              const pairedThumb = `${entry}${THUMB_SUFFIX}`;
              if (entrySet.has(pairedThumb)) {
                unlinkIfExists(join(fullDir, pairedThumb));
                entrySet.delete(pairedThumb);
                removed++;
              }
            }
          } catch { /* 忽略并发删除或单个坏节点 */ }
        }
        // 清理原图已不存在（或自身已过期）的孤儿缩略图，确保空会话目录可及时回收。
        for (const entry of [...entrySet]) {
          if (!entry.endsWith(THUMB_SUFFIX)) continue;
          const originalName = entry.slice(0, -THUMB_SUFFIX.length);
          const filePath = join(fullDir, entry);
          try {
            const stat = statSync(filePath);
            if (!stat.isFile()) continue;
            if (!entrySet.has(originalName) || stat.mtimeMs + ttlMs <= nowMs) {
              unlinkIfExists(filePath);
              entrySet.delete(entry);
              removed++;
            }
          } catch { /* 忽略并发删除或单个坏节点 */ }
        }
        try {
          if (readdirSync(fullDir).length === 0) rmdirSync(fullDir);
        } catch { /* 目录非空或并发写入时保留 */ }
      }
      return removed;
    },
  };
}
