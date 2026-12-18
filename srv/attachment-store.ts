// 附件元数据与存储路径的唯一读取入口。
//
// 附件 meta.path 在磁盘上存在两种格式：历史记录是以仓库根为基准的相对路径
// （如 `sessions-ts/_attachments/xxx.jpg`），新写入的是绝对路径。
// 任何消费方——可用性判定、跨 cwd 子进程的 `--file`、删除清理——都必须经这里归一，
// 不得直读 meta.path。错误示范：2026-10-04 会话 08783ddc 中 opencode 以会话 cwd 运行，
// 直读相对 meta.path 导致 `Error: File not found`，整轮失败。

import fs from 'node:fs';
import path from 'node:path';

import { resolveStoredPath } from './runtime-paths';

export function sanitizeAttachmentId(id: unknown): string {
  return String(id || '').replace(/[^a-zA-Z0-9\-]/g, '');
}

export function attachmentMetaPath(attachmentsDir: string, id: unknown): string {
  return path.join(attachmentsDir, `${sanitizeAttachmentId(id)}.json`);
}

export function attachmentThumbPath(attachmentsDir: string, id: unknown): string {
  return path.join(attachmentsDir, `${sanitizeAttachmentId(id)}.thumb.webp`);
}

export function loadAttachmentMeta(attachmentsDir: string, id: unknown, options: { strict?: boolean } = {}): any {
  try {
    return JSON.parse(fs.readFileSync(attachmentMetaPath(attachmentsDir, id), 'utf8'));
  } catch (error) {
    // 缺失元数据仍表示附件不可用；严格消费方需看见磁盘故障和损坏 JSON。
    if (error?.code === 'ENOENT') return null;
    if (options.strict) throw error;
    return null;
  }
}

/** 把 meta.path 归一为可消费的绝对路径；无路径时返回 null。 */
export function resolveAttachmentStoragePath(rootDir: string, meta: any): string | null {
  if (!meta?.path) return null;
  return resolveStoredPath(rootDir, String(meta.path));
}

/** 附件是否可消费：文件存在且在有效期内。可用性判定规则只有这一份。 */
export function isAttachmentAvailable(rootDir: string, meta: any, nowMs: number = Date.now(), options: { strict?: boolean } = {}): boolean {
  const storagePath = resolveAttachmentStoragePath(rootDir, meta);
  if (!storagePath) return false;
  if (options.strict) {
    try {
      fs.statSync(storagePath);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
      throw error;
    }
  } else if (!fs.existsSync(storagePath)) {
    return false;
  }
  if (meta?.expiresAt && new Date(meta.expiresAt).getTime() <= nowMs) return false;
  return true;
}

/** 判定附件是否为真实图片：兼容旧记录（缺 kind 时按 image/* 或空 mime 视为图片），新记录严格按 kind。 */
export function isImageAttachmentMeta(meta: any): boolean {
  if (!meta) return false;
  if (meta.kind === 'image') return true;
  if (meta.kind === 'file') return false;
  const mime = String(meta.mime || '').trim().toLowerCase();
  return !mime || mime.startsWith('image/');
}
