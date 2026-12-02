import { isImageAttachmentMeta } from './attachment-store';

export interface ResolvedAttachment {
  id: string;
  kind?: string;
  filename?: string;
  mime?: string;
  size?: number;
  path: string;
  [key: string]: unknown;
}

/** 按真实图片与普通文件分流附件：图片继续走原生多模态通道，普通文件走本地路径提示。 */
export function partitionAttachmentsByKind<T extends { kind?: string; mime?: string }>(
  attachments: T[] = [],
): { images: T[]; files: T[] } {
  const images: T[] = [];
  const files: T[] = [];
  for (const attachment of attachments) {
    if (isImageAttachmentMeta(attachment)) images.push(attachment);
    else files.push(attachment);
  }
  return { images, files };
}

function formatSize(bytes: number | undefined): string {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/** 将非图片附件（或无原生视觉通道 Agent 的全部附件）的本地绝对路径追加到提示词中供 Agent 自行读取。 */
export function appendAttachmentPromptContext(
  baseText: string,
  attachments: ResolvedAttachment[] = [],
): string {
  const valid = (attachments || []).filter((item) => item && typeof item.path === 'string' && item.path.trim());
  if (valid.length === 0) return baseText;
  const lines = valid.map((item) => {
    const name = String(item.filename || 'file').trim() || 'file';
    const size = formatSize(item.size);
    const mime = String(item.mime || 'application/octet-stream').trim();
    return `- ${name} (${size}, ${mime}): ${item.path}`;
  });
  const block = `[用户上传的附件文件（本地绝对路径，请按需使用工具读取）]\n${lines.join('\n')}`;
  const trimmed = String(baseText || '').trim();
  return trimmed ? `${trimmed}\n\n${block}` : block;
}
