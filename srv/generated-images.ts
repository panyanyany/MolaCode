import { mkdirSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { generatedImageUrl, isImageGenerationKind } from '../src/shared/generated-images';
import { MAX_FILE_IMAGE_BYTES } from '../src/shared/files';
import { imageMime, readFileImage } from './file-read';
import { FileError } from './file-paths';

interface ImageSession {
  codexThreadId?: string;
  runtimeContexts?: { codex?: Record<string, { runtimeId?: string }> };
  messages?: Array<{ toolCalls?: ImageTool[]; segments?: ImageTool[] }>;
}
interface ImageTool { id?: string; kind?: string; name?: string }

/** 身份必须是一个路径段；不接受 ../、编码分隔符或任意磁盘路径。 */
function validId(id: string): boolean { return /^[A-Za-z0-9_-]{1,128}$/.test(id); }

/** 图片持久层只保存二进制，聊天 JSON、事件与 checkpoint 只保存短引用。 */
export function createGeneratedImageStore(deps: {
  sessionsDir: string; codexHome: string; loadSession: (id: string) => ImageSession | null | undefined;
}) {
  const imagePath = (sessionId: string, toolId: string) => join(deps.sessionsDir, '_generated-images', sessionId, toolId);
  return {
    save(sessionId: string, toolId: string, base64: string): string {
      if (!validId(sessionId) || !validId(toolId)) throw new FileError(400, '图片身份无效');
      if (base64.length > Math.ceil(MAX_FILE_IMAGE_BYTES / 3) * 4) throw new FileError(413, '生成图片超过 10 MiB 上限');
      if (!base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) throw new FileError(415, '生成图片编码无效');
      const data = Buffer.from(base64, 'base64');
      if (data.length > MAX_FILE_IMAGE_BYTES) throw new FileError(413, '生成图片超过 10 MiB 上限');
      if (!imageMime(data)) throw new FileError(415, '生成结果不是支持的栅格图片');
      const directory = join(deps.sessionsDir, '_generated-images', sessionId);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const target = imagePath(sessionId, toolId);
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, data, { mode: 0o600, flag: 'wx' });
        renameSync(temporary, target);
      } finally {
        try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      return generatedImageUrl(sessionId, toolId);
    },
    async read(sessionId: string, toolId: string) {
      if (!validId(sessionId) || !validId(toolId)) throw new FileError(400, '图片身份无效');
      const session = deps.loadSession(sessionId);
      const tools = session?.messages?.flatMap(message => [...message.toolCalls || [], ...message.segments || []]) || [];
      if (!tools.some(tool => tool.id === toolId && isImageGenerationKind(tool.kind || tool.name))) throw new FileError(404, '会话中不存在这张生成图片');
      try { return await readFileImage(imagePath(sessionId, toolId)); }
      catch (error) { if (!(error instanceof FileError) || error.status !== 404) throw error; }
      // 旧版本已把 base64 截断；只按原生线程/工具身份读取 Codex 已保存的 PNG，不重写会话或重跑生图。
      const threads = new Set([session?.codexThreadId, ...Object.values(session?.runtimeContexts?.codex || {}).map(value => value.runtimeId)]);
      for (const thread of threads) {
        if (!thread || !validId(thread)) continue;
        try { return await readFileImage(join(deps.codexHome, 'generated_images', thread, `${toolId}.png`)); }
        catch (error) { if (!(error instanceof FileError) || error.status !== 404) throw error; }
      }
      throw new FileError(404, '生成图片文件不存在');
    },
  };
}
